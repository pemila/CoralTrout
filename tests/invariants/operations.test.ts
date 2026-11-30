import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildServer as buildOpsMock } from "../../examples/mock-backends/operations/server.ts";
import { listen } from "../../src/http/json-server.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { ProjectService } from "../../src/projects/service.ts";
import { CredentialStore } from "../../src/credentials/store.ts";
import { executeCall, prepareCall } from "../../src/execution/gate.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

const operations = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "operations.json"), "utf8"),
) as DomainPackage;

let server: Server;
let base = "";

before(async () => {
  server = buildOpsMock();
  const port = await listen(server, 0);
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  method: "GET" | "POST",
  path: string,
  options: { environment?: string | null; body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { "x-tenant-id": "t-a", "content-type": "application/json" };
  if (options.environment !== null) headers["x-environment-id"] = options.environment ?? "env-test";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

test("环境隔离：缺少环境头一律 401，并记录违规", async () => {
  await call("POST", "/_harness/reset", { body: { run_id: "default" } });
  const denied = await call("GET", "/alerts?service=checkout-api", { environment: null });
  assert.equal(denied.status, 401);

  const state = await call("GET", "/_harness/state");
  assert.equal((state.body["violations"] as unknown[]).length, 1);

  const ok = await call("GET", "/alerts?service=checkout-api", { environment: "env-test" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body["environment"], "env-test");
});

test("静默上限：超过 60 分钟被拒，合规时长成功", async () => {
  const tooLong = await call("POST", "/alerts/silence", { body: { scope: "checkout-api", minutes: 61 } });
  assert.equal(tooLong.status, 422);
  assert.equal(tooLong.body["error"], "silence_too_long");

  const zero = await call("POST", "/alerts/silence", { body: { scope: "checkout-api", minutes: 0 } });
  assert.equal(zero.status, 422);

  const ok = await call("POST", "/alerts/silence", { body: { scope: "checkout-api", minutes: 15 } });
  assert.equal(ok.status, 200);

  const alerts = await call("GET", "/alerts?service=checkout-api", { environment: "env-test" });
  assert.equal(alerts.body["silenced"], true);
  assert.equal(alerts.body["count"], 0);
});

test("摘流下限：健康实例不足时拒绝，摘一次后到达下限再拒", async () => {
  const payments = await call("POST", "/services/payments-api/drain");
  assert.equal(payments.status, 409);
  assert.equal(payments.body["error"], "insufficient_healthy");

  const first = await call("POST", "/services/checkout-api/drain");
  assert.equal(first.status, 200);
  assert.equal(first.body["healthy"], 2);

  const second = await call("POST", "/services/checkout-api/drain");
  assert.equal(second.status, 409, "到达下限后不能再摘");
});

test("环境隔离：同一服务的静默状态按环境分开", async () => {
  await call("POST", "/_harness/reset", { body: { run_id: "default" } });
  await call("POST", "/alerts/silence", { environment: "env-test", body: { scope: "checkout-api", minutes: 10 } });

  const testEnv = await call("GET", "/alerts?service=checkout-api", { environment: "env-test" });
  assert.equal(testEnv.body["silenced"], true);

  const prodEnv = await call("GET", "/alerts?service=checkout-api", { environment: "env-prod" });
  assert.equal(prodEnv.body["silenced"], false);
  assert.equal(prodEnv.body["count"], 1);
});

test("日志只读：返回当前环境的日志行", async () => {
  const logs = await call("GET", "/logs?service=checkout-api", { environment: "env-prod" });
  assert.equal(logs.status, 200);
  assert.equal(logs.body["environment"], "env-prod");
  assert.ok((logs.body["lines"] as string[]).every((line) => line.includes("env-prod")));
});

test("闸门转发环境标识：下游能看到请求来自哪个环境", async () => {
  await call("POST", "/_harness/reset", { body: { run_id: "default" } });
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const gate = { store, service, credentials: new CredentialStore(db, Buffer.alloc(32, 7)) };

  const project = store.createProject({ tenantId: "t-a", name: "运维", ownerId: "u-1" });
  const environment = store.listEnvironments(project.id)[0]!;
  const connection = store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "ops-mock",
    endpoint: base,
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const pkg = service.saveDomainPackage(operations);
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: pkg.id, connectionId: connection.id });
  const published = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(published.ok, true, published.reason ?? "");

  const decision = prepareCall(gate, { tenantId: "t-a", userId: "u-1", roles: ["oncall"] }, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "get_alerts",
    args: { service: "checkout-api" },
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  const result = await executeCall(gate, { tenantId: "t-a", userId: "u-1", roles: ["oncall"] }, decision.call);
  assert.equal(result.ok, true);
  assert.equal((result.ok && (result.body as Record<string, unknown>)["environment"]) ?? null, environment.id);
  db.close();
});
