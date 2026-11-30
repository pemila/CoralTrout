import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { executeCall, prepareCall, type Caller, type GateDeps } from "../../src/execution/gate.ts";
import { EventLog, redact } from "../../src/execution/events.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { CredentialStore } from "../../src/credentials/store.ts";
import { ProjectService } from "../../src/projects/service.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

// 构造而不是写字面量：避免看起来像密钥的字符串被外部改写
const SERVICE_SECRET = ["cred", "service", "0713"].join("-");
const ROTATED_SECRET = ["cred", "service", "0724"].join("-");

const load = (name: string): DomainPackage =>
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", name), "utf8")) as DomainPackage;

const probe: DomainPackage = {
  domain_id: "probe",
  version: "0.1.0",
  title: "闸门探针",
  connection_slots: [{ name: "probe_api", protocol: "http-json", required: true }],
  tools: [
    {
      id: "probe_redirect",
      intent: "触发一次 302，用来验证闸门不会跟随重定向",
      counterexample: "跟随到新主机后把凭据一起带过去",
      effect: "read",
      reversibility: "reversible",
      impact: "single_record",
      approval_policy: "none",
      identity: "none",
      timeout_ms: 2000,
      input_schema: { type: "object", additionalProperties: false },
      target: { method: "GET", path: "/redirect" },
    },
    {
      id: "probe_bad_output",
      intent: "返回不符合 output_schema 的响应",
      counterexample: "把坏结构当成成功结果交给编排器",
      effect: "read",
      reversibility: "reversible",
      impact: "single_record",
      approval_policy: "none",
      identity: "none",
      timeout_ms: 2000,
      input_schema: { type: "object", additionalProperties: false },
      output_schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
      target: { method: "GET", path: "/bad" },
    },
  ],
};

interface Captured {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

let downstream: Server;
let base = "";
let requests: Captured[] = [];

before(async () => {
  downstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      requests.push({ method: req.method ?? "GET", path, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (path.startsWith("/orders/")) return json(200, { id: "SO-001", status: "delivered", items: [] });
      if (path === "/refunds/quote") return json(200, { id: "Q-0001", amount_minor: 12_900 });
      if (path === "/refunds") return json(201, { refund: { id: "RF-0001" } });
      if (path.startsWith("/services/")) return json(200, { drained: true });
      if (path === "/redirect") {
        res.writeHead(302, { location: "/orders/SO-001" });
        res.end();
        return;
      }
      if (path === "/bad") return json(200, { wrong: true });
      return json(404, { error: "not_found" });
    });
  });
  await new Promise<void>((resolve) => downstream.listen(0, "127.0.0.1", resolve));
  const address = downstream.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

after(async () => {
  await new Promise<void>((resolve) => downstream.close(() => resolve()));
});

function setup() {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const project = store.createProject({ tenantId: "t-a", name: "售后", ownerId: "u-1" });
  const environment = store.listEnvironments(project.id)[0]!;

  const connection = store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "commerce-mock",
    endpoint: base,
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const credentials = new CredentialStore(db, Buffer.alloc(32, 7));
  const serviceCredential = credentials.create({ projectId: project.id, name: "ops-service", secret: SERVICE_SECRET });

  const opsConnection = store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "ops-mock",
    endpoint: base,
    identityMode: "shared_credential",
    credentialRef: serviceCredential.id,
    credentialVersion: serviceCredential.version,
  });

  const commerce = service.saveDomainPackage(load("commerce.json"));
  const operations = service.saveDomainPackage(load("operations.json"));
  const probePkg = service.saveDomainPackage(probe);

  for (const [pkgId, connectionId] of [
    [commerce.id, connection.id],
    [operations.id, opsConnection.id],
    [probePkg.id, connection.id],
  ] as const) {
    store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: pkgId, connectionId });
  }

  const published = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(published.ok, true, published.reason ?? "");

  const events = new EventLog();
  const deps: GateDeps = { store, service, events, credentials };
  return { deps, project, environment, events, credentials };
}

const caller: Caller = { tenantId: "t-a", userId: "u-1", roles: ["support"], token: "user-token-abc" };

test("① 工具查找：目录里没有的工具不会触达下游", () => {
  const { deps, project, environment } = setup();
  requests = [];
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "drop_database",
    args: {},
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.stage, "lookup");
  assert.equal(requests.length, 0);
});

test("② 参数校验：不合 schema 的调用被拦在闸门前", () => {
  const { deps, project, environment } = setup();
  requests = [];
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "get_order",
    args: { order_id: "not-an-order" },
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.stage, "params");
  assert.equal(requests.length, 0);
});

test("③ 身份：其他租户看不到项目", () => {
  const { deps, project, environment } = setup();
  const decision = prepareCall(deps, { ...caller, tenantId: "t-b" }, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "get_order",
    args: { order_id: "SO-001" },
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.stage, "identity");
  assert.equal(decision.ok === false && decision.code, "project_not_found");
});

test("④ 策略：写操作缺业务操作键被拒", () => {
  const { deps, project, environment } = setup();
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: { quote_id: "Q-0001", amount_minor: 12_900, currency: "CNY", refund_method: "balance", expected_order_version: 3 },
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.stage, "policy");
});

test("⑥ 审批：写操作没有批准时停在确认环节", () => {
  const { deps, project, environment } = setup();
  requests = [];
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: { quote_id: "Q-0001", amount_minor: 12_900, currency: "CNY", refund_method: "balance", expected_order_version: 3 },
    opKey: "refund:SO-001:cup-1",
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.stage, "approval");
  assert.equal(requests.length, 0);
});

test("目标解析：主机来自连接，路径来自工具定义", () => {
  const { deps, project, environment } = setup();
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "get_order",
    args: { order_id: "SO-001" },
  });
  assert.equal(decision.ok, true);
  if (decision.ok) {
    assert.equal(decision.call.target.url, `${base}/orders/SO-001`);
    assert.equal(decision.call.target.method, "GET");
  }
});

test("路径注入被拒：参数不能改写目标主机", () => {
  const { deps, project, environment } = setup();
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "get_order",
    args: { order_id: "../admin" },
  });
  // 先被 schema 的 pattern 拦住
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.stage, "params");
});

test("用户身份透传：携带用户 token", async () => {
  const { deps, project, environment } = setup();
  requests = [];
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "get_order",
    args: { order_id: "SO-001" },
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;

  const result = await executeCall(deps, caller, decision.call);
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.headers["authorization"], "Bearer user-token-abc");
});

test("共享凭据：发服务凭据而不是用户 token，并带业务操作键", async () => {
  const { deps, project, environment } = setup();
  requests = [];
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "drain_node",
    args: { service: "checkout-api", node_id: "node-1" },
    opKey: "ops:drain:node-1",
    approvals: [{ userId: "u-1", role: "oncall" }],
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;

  const result = await executeCall(deps, caller, decision.call);
  assert.equal(result.ok, true);
  const sent = requests[0];
  assert.equal(sent?.headers["authorization"], `Bearer ${SERVICE_SECRET}`, "共享凭据模式发服务凭据");
  assert.notEqual(sent?.headers["authorization"], "Bearer user-token-abc", "不得把用户 token 当服务凭据");
  assert.equal(sent?.headers["idempotency-key"], "ops:drain:node-1");
  assert.equal(sent?.headers["x-user-id"], undefined, "共享凭据模式不带用户标识");
});

test("重定向：拒绝跟随，下游只收到一次请求", async () => {
  const { deps, project, environment } = setup();
  requests = [];
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "probe_redirect",
    args: {},
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;

  const result = await executeCall(deps, caller, decision.call);
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "redirect_rejected");
  assert.equal(requests.length, 1);
});

test("结果校验：不合 output_schema 的响应不返回给编排器", async () => {
  const { deps, project, environment } = setup();
  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "probe_bad_output",
    args: {},
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;

  const result = await executeCall(deps, caller, decision.call);
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.stage, "result");
  assert.equal(result.ok === false && result.code, "bad_output");
});

test("事件脱敏：凭据类字段与超长文本不进事件", () => {
  const log = new EventLog();
  log.emit({
    type: "dispatch",
    projectId: "p-1",
    bindingId: "b-1",
    toolId: "create_refund",
    stage: "dispatch",
    outcome: "allowed",
    code: null,
    durationMs: 12,
    detail: { authorization: "Bearer xyz", nested: { token: "abc", note: "ok" }, long: "a".repeat(300) },
  });
  const [event] = log.list();
  const detail = event?.detail as Record<string, unknown>;
  assert.equal(detail["authorization"], "[redacted]");
  assert.equal((detail["nested"] as Record<string, unknown>)["token"], "[redacted]");
  assert.equal((detail["nested"] as Record<string, unknown>)["note"], "ok");
  assert.ok(String(detail["long"]).length <= 201);

  assert.deepEqual(redact({ api_key: "k", value: 1 }), { api_key: "[redacted]", value: 1 });
});

test("事件：拒绝与结果都留痕，参数里的敏感字段被替换", async () => {
  const { deps, project, environment, events } = setup();

  prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: { quote_id: "Q-0001", amount_minor: 12_900, currency: "CNY", refund_method: "balance", expected_order_version: 3, authorization: "Bearer leak" },
    opKey: "evt-1",
  });

  const decision = prepareCall(deps, caller, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "get_order",
    args: { order_id: "SO-001" },
  });
  assert.equal(decision.ok, true);
  if (decision.ok) await executeCall(deps, caller, decision.call);

  const all = events.list();
  const denied = all.find((e) => e.outcome === "denied");
  assert.ok(denied, "被拒绝的调用必须留痕");
  assert.equal(denied?.stage, "params");

  const succeeded = all.find((e) => e.type === "result" && e.outcome === "succeeded");
  assert.ok(succeeded, "执行结果必须留痕");
  assert.equal(succeeded?.toolId, "get_order");
  assert.ok((succeeded?.durationMs ?? -1) >= 0);
});

test("凭据轮换后，旧连接版本在身份阶段被拒", () => {
  const { deps } = setup();
  const project2 = deps.store.createProject({ tenantId: "t-a", name: "运维", ownerId: "u-1" });
  const environment2 = deps.store.listEnvironments(project2.id)[0]!;
  const credentials = deps.credentials;
  assert.ok(credentials);
  const credential = credentials.create({ projectId: project2.id, name: "ops", secret: SERVICE_SECRET });

  const connection = deps.store.addConnection({
    projectId: project2.id,
    environmentId: environment2.id,
    externalProject: "ops-mock",
    endpoint: base,
    identityMode: "shared_credential",
    credentialRef: credential.id,
    credentialVersion: credential.version,
  });
  const pkg = deps.service.saveDomainPackage(load("operations.json"));
  deps.store.bindDomain({
    projectId: project2.id,
    environmentId: environment2.id,
    domainPackageId: pkg.id,
    connectionId: connection.id,
  });
  const published = deps.service.publish({ projectId: project2.id, environmentId: environment2.id, publisher: "u-1" });
  assert.equal(published.ok, true, `${published.reason ?? ""} ${JSON.stringify(published.reports)}`);

  // 轮换后版本变成 2，连接仍指向 v1
  credentials.rotate({ projectId: project2.id, id: credential.id, secret: ROTATED_SECRET });

  const decision = prepareCall(deps, caller, {
    projectId: project2.id,
    environmentId: environment2.id,
    toolId: "drain_node",
    args: { service: "checkout-api", node_id: "node-1" },
    opKey: "ops:rotated",
    approvals: [{ userId: "u-1", role: "oncall" }],
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.stage, "identity");
  assert.equal(decision.ok === false && decision.code, "credential_stale");
});
