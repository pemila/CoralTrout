import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createEnvironment, fetchCommits, startMock, type HarnessEnv } from "../../experiments/harness/environment.ts";
import { executeCall, prepareCall } from "../../src/execution/gate.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

const caller = { tenantId: "t-a", userId: "support-zhang", roles: ["support"] };

const probe: DomainPackage = {
  domain_id: "probe",
  version: "0.1.0",
  title: "动态接入探针",
  connection_slots: [{ name: "probe_api", protocol: "http-json", required: true }],
  tools: [
    {
      id: "probe_order",
      intent: "读取订单，用于验证运行期新增业务域无需改代码",
      counterexample: "把域标识写死成枚举",
      effect: "read",
      reversibility: "reversible",
      impact: "single_record",
      approval_policy: "none",
      identity: "user_passthrough",
      timeout_ms: 3000,
      input_schema: {
        type: "object",
        additionalProperties: false,
        required: ["order_id"],
        properties: { order_id: { type: "string" } },
      },
      target: { method: "GET", path: "/orders/{order_id}" },
    },
  ],
};

let mockA: Server;
let mockB: Server;
let baseA = "";
let baseB = "";

before(async () => {
  const a = await startMock();
  mockA = a.server;
  baseA = a.base;
  const b = await startMock();
  mockB = b.server;
  baseB = b.base;
});

after(async () => {
  await new Promise<void>((resolve) => mockA.close(() => resolve()));
  await new Promise<void>((resolve) => mockB.close(() => resolve()));
});

function envFor(base: string, name: string): HarnessEnv {
  return createEnvironment({ mockBase: base, tenantId: "t-a", projectName: name });
}

test("两个项目同名工具：各自连自己的下游，互不影响", async () => {
  const a = envFor(baseA, "shop-a");
  const b = envFor(baseB, "shop-b");
  try {
    const readA = prepareCall(a.gate, caller, { projectId: a.projectId, environmentId: a.environmentId, toolId: "get_order", args: { order_id: "SO-001" } });
    const readB = prepareCall(b.gate, caller, { projectId: b.projectId, environmentId: b.environmentId, toolId: "get_order", args: { order_id: "SO-001" } });
    assert.equal(readA.ok, true);
    assert.equal(readB.ok, true);
    if (!readA.ok || !readB.ok) return;
    assert.equal((await executeCall(a.gate, caller, readA.call)).ok, true);
    assert.equal((await executeCall(b.gate, caller, readB.call)).ok, true);

    // 在 A 项目里完成一笔退款，B 的下游不应有任何提交
    const quoteResponse = await fetch(`${baseA}/refunds/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tenant-id": "t-a" },
      body: JSON.stringify({ order_id: "SO-001", item_id: "cup-1" }),
    });
    const quote = (await quoteResponse.json()) as { id: string; amount_minor: number; order_version: number };
    const proposed = a.actions.propose(caller, {
      projectId: a.projectId,
      environmentId: a.environmentId,
      toolId: "create_refund",
      args: {
        quote_id: quote.id,
        amount_minor: quote.amount_minor,
        currency: "CNY",
        refund_method: "original_channel",
        expected_order_version: quote.order_version,
      },
      opKey: "refund:A:cup-1",
    });
    assert.equal(proposed.ok, true);
    if (!proposed.ok) return;
    a.actions.approve(caller, proposed.action.id, "approve");
    assert.equal(a.actions.claim(proposed.action.id, caller).ok, true);
    const executed = await a.actions.execute(proposed.action.id, caller);
    assert.equal(executed.ok && executed.action.status, "succeeded");

    assert.equal((await fetchCommits(baseA)).length, 1);
    assert.equal((await fetchCommits(baseB)).length, 0, "B 项目不应受到影响");

    // 暂停 A 不影响 B
    a.service.pause(a.projectId, a.environmentId);
    const afterPause = prepareCall(a.gate, caller, { projectId: a.projectId, environmentId: a.environmentId, toolId: "get_order", args: { order_id: "SO-001" } });
    assert.equal(afterPause.ok, false);
    assert.equal(afterPause.ok === false && afterPause.code, "no_active_release");
    const stillB = prepareCall(b.gate, caller, { projectId: b.projectId, environmentId: b.environmentId, toolId: "get_order", args: { order_id: "SO-001" } });
    assert.equal(stillB.ok, true);
  } finally {
    a.db.close();
    b.db.close();
  }
});

test("运行期新增业务域：保存 → 绑定 → 发布 → 调用 → 暂停，不改任何代码", async () => {
  const env = envFor(baseA, "dynamic");
  try {
    const pkg = env.service.saveDomainPackage(probe);
    env.store.bindDomain({
      projectId: env.projectId,
      environmentId: env.environmentId,
      domainPackageId: pkg.id,
      connectionId: env.connectionId,
    });
    const published = env.service.publish({ projectId: env.projectId, environmentId: env.environmentId, publisher: "admin" });
    assert.equal(published.ok, true, published.reason ?? "");

    const decision = prepareCall(env.gate, caller, {
      projectId: env.projectId,
      environmentId: env.environmentId,
      toolId: "probe_order",
      args: { order_id: "SO-001" },
    });
    assert.equal(decision.ok, true);
    if (!decision.ok) return;
    const executed = await executeCall(env.gate, caller, decision.call);
    assert.equal(executed.ok, true);
    assert.equal((executed.ok && (executed.body as Record<string, unknown>)["id"]) ?? null, "SO-001");

    env.service.pause(env.projectId, env.environmentId);
    const blocked = prepareCall(env.gate, caller, {
      projectId: env.projectId,
      environmentId: env.environmentId,
      toolId: "probe_order",
      args: { order_id: "SO-001" },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.ok === false && blocked.code, "no_active_release");
  } finally {
    env.db.close();
  }
});
