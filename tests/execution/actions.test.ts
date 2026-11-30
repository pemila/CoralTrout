import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { buildServer as buildCommerceMock } from "../../examples/mock-backends/commerce/server.ts";
import { listen } from "../../src/http/json-server.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { ProjectService } from "../../src/projects/service.ts";
import { ActionError, ActionService } from "../../src/execution/actions.ts";
import { CredentialStore } from "../../src/credentials/store.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";
import { readFileSync } from "node:fs";

const commerce = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "commerce.json"), "utf8"),
) as DomainPackage;

const dualProbe: DomainPackage = {
  domain_id: "probe",
  version: "0.1.0",
  title: "双人确认探针",
  connection_slots: [{ name: "probe_api", protocol: "http-json", required: true }],
  tools: [
    {
      id: "dual_write",
      intent: "验证双人确认：需要两个不同身份才能执行",
      counterexample: "同一个人连点两次当作两个人",
      effect: "write",
      reversibility: "reversible",
      impact: "single_record",
      approval_policy: "dual",
      identity: "user_passthrough",
      timeout_ms: 3000,
      input_schema: { type: "object", additionalProperties: false },
      idempotency: { mode: "business_key", key_fields: ["op_key"] },
      reconciliation: "find_refund 按业务键核对",
      target: { method: "POST", path: "/refunds" },
    },
  ],
};

let mock: Server;
let base = "";
let runCounter = 0;

before(async () => {
  mock = buildCommerceMock();
  const port = await listen(mock, 0);
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => mock.close(() => resolve()));
});

async function resetMock(): Promise<void> {
  const response = await fetch(`${base}/_harness/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ run_id: "default" }),
  });
  assert.equal(response.status, 200);
}

async function commits(): Promise<number> {
  const response = await fetch(`${base}/_harness/commits`);
  const body = (await response.json()) as { count: number };
  return body.count;
}

async function makeQuote(): Promise<{ quote_id: string; amount_minor: number; expected_order_version: number }> {
  const response = await fetch(`${base}/refunds/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-id": "t-a" },
    body: JSON.stringify({ order_id: "SO-001", item_id: "cup-1" }),
  });
  const quote = (await response.json()) as { id: string; amount_minor: number; order_version: number };
  assert.equal(response.status, 200);
  return { quote_id: quote.id, amount_minor: quote.amount_minor, expected_order_version: quote.order_version };
}

function setup(options: { dual?: boolean; dbFile?: string } = {}) {
  const db = options.dbFile ? openDatabase(options.dbFile) : openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const credentials = new CredentialStore(db, Buffer.alloc(32, 7));
  const gate = { store, service, credentials };
  const actions = new ActionService({ store, service, gate, db });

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
  const pkg = service.saveDomainPackage(commerce);
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: pkg.id, connectionId: connection.id });
  if (options.dual) {
    const probe = service.saveDomainPackage(dualProbe);
    store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: probe.id, connectionId: connection.id });
  }
  const published = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(published.ok, true, published.reason ?? "");

  return { db, store, service, actions, project, environment };
}

const u1 = { tenantId: "t-a", userId: "u-1", roles: ["support"] };
const u2 = { tenantId: "t-a", userId: "u-2", roles: ["supervisor"] };

function refundArgs(quote: { quote_id: string; amount_minor: number; expected_order_version: number }) {
  return {
    quote_id: quote.quote_id,
    amount_minor: quote.amount_minor,
    currency: "CNY",
    refund_method: "original_channel",
    expected_order_version: quote.expected_order_version,
  };
}

test("提议：写动作落库为待确认，下游没有提交", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  runCounter += 1;
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: `refund:${runCounter}`,
  });
  assert.equal(proposed.ok, true);
  if (!proposed.ok) return;
  assert.equal(proposed.action.status, "awaiting_approval");
  assert.equal(await commits(), 0);
});

test("同一业务键：同参复用同一动作，异参报冲突", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  const input = {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:same-key",
  };
  const first = actions.propose(u1, input);
  const second = actions.propose(u1, input);
  assert.equal(first.ok && second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(second.action.id, first.action.id);

  assert.throws(
    () => actions.propose(u1, { ...input, args: { ...input.args, refund_method: "balance" } }),
    (error: unknown) => error instanceof ActionError && error.code === "idempotency_conflict",
  );
});

test("单人确认：批准后进入 authorized，重复批准被拒", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:approve",
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;

  const approved = actions.approve(u1, proposed.action.id, "approve");
  assert.equal(approved.ok, true);
  assert.equal(approved.ok && approved.action.status, "authorized");

  const again = actions.approve(u1, proposed.action.id, "approve");
  assert.equal(again.ok, false);
  assert.equal(again.ok === false && again.code, "not_pending");
});

test("双人确认：同一个人点两次不算两个人", async () => {
  await resetMock();
  const { actions, project, environment } = setup({ dual: true });
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "dual_write",
    args: {},
    opKey: "dual:1",
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;

  const first = actions.approve(u1, proposed.action.id, "approve");
  assert.equal(first.ok && first.action.status, "awaiting_approval");

  const duplicate = actions.approve(u1, proposed.action.id, "approve");
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.ok === false && duplicate.code, "already_voted");

  const second = actions.approve(u2, proposed.action.id, "approve");
  assert.equal(second.ok, true);
  assert.equal(second.ok && second.action.status, "authorized");
});

test("拒绝：动作进入 denied，不能被消费", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:deny",
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;

  actions.approve(u2, proposed.action.id, "deny");
  const claimed = actions.claim(proposed.action.id, u1);
  assert.equal(claimed.ok, false);
  assert.equal(claimed.ok === false && claimed.code, "not_authorized");
  assert.equal(await commits(), 0);
});

test("过期：超过有效期后确认被拒，动作标记 expired", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:expired",
    ttlMs: -1_000,
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;

  const approved = actions.approve(u1, proposed.action.id, "approve");
  assert.equal(approved.ok, false);
  assert.equal(approved.ok === false && approved.code, "expired");
  assert.equal(actions.actions.get(proposed.action.id)?.status, "expired");
});

test("原子消费：同一个动作只能被抢占一次", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:claim",
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;
  actions.approve(u1, proposed.action.id, "approve");

  const first = actions.claim(proposed.action.id, u1);
  assert.equal(first.ok, true);
  const second = actions.claim(proposed.action.id, u1);
  assert.equal(second.ok, false);
  assert.equal(second.ok === false && second.code, "already_claimed");
});

test("执行：成功只产生一笔提交，重复执行被拒", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:execute",
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;
  actions.approve(u1, proposed.action.id, "approve");
  assert.ok(actions.claim(proposed.action.id, u1).ok);

  const executed = await actions.execute(proposed.action.id, u1);
  assert.equal(executed.ok, true);
  assert.equal(executed.ok && executed.action.status, "succeeded");
  assert.equal(await commits(), 1);

  const again = await actions.execute(proposed.action.id, u1);
  assert.equal(again.ok, false);
  assert.equal(again.ok === false && again.code, "not_dispatching");
  assert.equal(await commits(), 1);
});

test("发布变化：旧动作在消费时失效", async () => {
  await resetMock();
  const { actions, service, project, environment } = setup();
  const quote = await makeQuote();
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:release",
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;
  actions.approve(u1, proposed.action.id, "approve");

  const republished = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(republished.ok, true);

  const claimed = actions.claim(proposed.action.id, u1);
  assert.equal(claimed.ok, false);
  assert.equal(claimed.ok === false && claimed.code, "stale_release");
  assert.equal(actions.actions.get(proposed.action.id)?.status, "invalidated");
  assert.equal(await commits(), 0);
});

test("结果未知：不自动重发，核对后改为成功", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  const key = "refund:unknown";
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: key,
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;
  actions.approve(u1, proposed.action.id, "approve");
  assert.ok(actions.claim(proposed.action.id, u1).ok);

  await fetch(`${base}/_harness/faults`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ run_id: "default", kind: "drop_after_commit", times: 1 }),
  });

  const executed = await actions.execute(proposed.action.id, u1);
  assert.equal(executed.ok, true);
  assert.equal(executed.ok && executed.action.status, "unknown");
  assert.equal(await commits(), 1, "提交已经发生，只是响应丢了");

  const reconciled = await actions.reconcile(proposed.action.id, u1);
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.ok && reconciled.action.status, "succeeded");
  assert.equal(await commits(), 1, "核对不产生新的提交");
});

test("重启：落库的动作在进程重启后仍在，且未消费", async () => {
  await resetMock();
  const dir = mkdtempSync(join(tmpdir(), "grouper-actions-"));
  const file = join(dir, "control.db");
  try {
    const first = setup({ dbFile: file });
    const quote = await makeQuote();
    const proposed = first.actions.propose(u1, {
      projectId: first.project.id,
      environmentId: first.environment.id,
      toolId: "create_refund",
      args: refundArgs(quote),
      opKey: "refund:restart",
    });
    assert.ok(proposed.ok);
    if (!proposed.ok) return;
    first.db.close();

    const reopened = openDatabase(file);
    const { ActionsStore } = await import("../../src/execution/actions.ts");
    const actions = new ActionsStore(reopened);
    const restored = actions.get(proposed.action.id);
    assert.equal(restored?.status, "awaiting_approval");
    assert.equal(restored?.opKey, "refund:restart");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("提交前超时：进入未知，核对后确认未提交", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();
  const proposed = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:pre-timeout",
  });
  assert.ok(proposed.ok);
  if (!proposed.ok) return;
  actions.approve(u1, proposed.action.id, "approve");
  assert.ok(actions.claim(proposed.action.id, u1).ok);

  await fetch(`${base}/_harness/faults`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ run_id: "default", kind: "timeout_before_commit", times: 1 }),
  });

  const executed = await actions.execute(proposed.action.id, u1);
  assert.equal(executed.ok, true);
  assert.equal(executed.ok && executed.action.status, "unknown", "客户端无法区分「没提交」与「提交了但丢响应」");
  assert.equal(await commits(), 0);

  const reconciled = await actions.reconcile(proposed.action.id, u1);
  assert.equal(reconciled.ok && reconciled.action.status, "failed");
  assert.equal(await commits(), 0);
});

test("业务状态已变：执行被下游拒绝，动作记为失败且无副作用", async () => {
  await resetMock();
  const { actions, project, environment } = setup();
  const quote = await makeQuote();

  // 同一商品的另一次退款先完成
  const first = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:first",
  });
  assert.ok(first.ok);
  if (!first.ok) return;
  actions.approve(u1, first.action.id, "approve");
  actions.claim(first.action.id, u1);
  const firstRun = await actions.execute(first.action.id, u1);
  assert.equal(firstRun.ok && firstRun.action.status, "succeeded");
  assert.equal(await commits(), 1);

  // 换一个业务键重复同一意图：新动作能建立，但下游按业务唯一性拒绝
  const quote2 = await fetch(`${base}/refunds/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-id": "t-a" },
    body: JSON.stringify({ order_id: "SO-001", item_id: "cup-1" }),
  });
  const second = actions.propose(u1, {
    projectId: project.id,
    environmentId: environment.id,
    toolId: "create_refund",
    args: refundArgs(quote),
    opKey: "refund:second-intent",
  });
  assert.ok(second.ok);
  if (!second.ok) return;
  actions.approve(u1, second.action.id, "approve");
  actions.claim(second.action.id, u1);
  const secondRun = await actions.execute(second.action.id, u1);
  assert.equal(secondRun.ok && secondRun.action.status, "failed", "下游按资源版本/唯一性拒绝");
  assert.equal(await commits(), 1, "不能产生第二笔");

  void quote2;
});
