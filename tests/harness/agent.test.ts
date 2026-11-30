import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { ModelConfig } from "../../src/config/env.ts";
import { runAgent } from "../../src/dialogue/agent.ts";
import { createEnvironment, fetchCommits, resetMock, startMock, type HarnessEnv } from "../../experiments/harness/environment.ts";
import { startFakeModel, type FakeReply } from "../support/fake-model.ts";

let mock: Server;
let mockBase = "";

before(async () => {
  const started = await startMock();
  mock = started.server;
  mockBase = started.base;
});

after(async () => {
  await new Promise<void>((resolve) => mock.close(() => resolve()));
});

const caller = { tenantId: "t-a", userId: "support-zhang", roles: ["support"] };

function config(baseUrl: string): ModelConfig {
  return {
    baseUrl,
    apiKey: "k",
    modelId: "fake",
    timeoutMs: 5_000,
    idleMs: 1_000,
    maxSteps: 4,
    maxOutputTokens: 512,
    priceInputPerMTok: 0,
    priceOutputPerMTok: 0,
  };
}

function env(): HarnessEnv {
  return createEnvironment({ mockBase, tenantId: "t-a", projectName: "shop-17-test", ownerId: caller.userId });
}

async function quote(): Promise<{ id: string; amount_minor: number; order_version: number }> {
  const response = await fetch(`${mockBase}/refunds/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-id": "t-a" },
    body: JSON.stringify({ order_id: "SO-001", item_id: "cup-1" }),
  });
  return (await response.json()) as { id: string; amount_minor: number; order_version: number };
}

test("只读：模型调用工具、闸门执行、回答用户", async () => {
  await resetMock(mockBase);
  const environment = env();
  const fake = await startFakeModel([
    { message: { content: null, tool_calls: [{ id: "c1", function: { name: "get_order", arguments: '{"order_id":"SO-001"}' } }] } },
    { message: { content: "订单 SO-001 已签收，物流节点 3 个" } },
  ]);
  try {
    const result = await runAgent(
      { store: environment.store, service: environment.service, actions: environment.actions, gate: environment.gate, model: config(fake.base) },
      { ...caller, intent: "查询订单 SO-001 的物流" },
    );
    assert.equal(result.outcome, "answered");
    assert.match(result.text, /SO-001/);
    assert.equal(result.routing.outcome, "matched");
    assert.equal(await fetchCommits(mockBase).then((commits) => commits.length), 0);
    // 模型拿到的是授权候选，而不是全部工具
    const request = fake.requests[0] as Record<string, unknown>;
    const names = (request["tools"] as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
    assert.ok(names.includes("get_order"));
    assert.ok(!names.includes("dual_write"));
  } finally {
    await fake.close();
    environment.db.close();
  }
});

test("写操作：模型提议后只创建待确认动作，不提交", async () => {
  await resetMock(mockBase);
  const environment = env();
  const quoted = await quote();
  const fake = await startFakeModel([
    {
      message: {
        content: null,
        tool_calls: [
          {
            id: "c1",
            function: {
              name: "create_refund",
              arguments: JSON.stringify({
                quote_id: quoted.id,
                amount_minor: quoted.amount_minor,
                currency: "CNY",
                refund_method: "original_channel",
                expected_order_version: quoted.order_version,
              }),
            },
          },
        ],
      },
    },
    { message: { content: "已为你准备好退款操作，请确认" } },
  ]);
  try {
    const result = await runAgent(
      { store: environment.store, service: environment.service, actions: environment.actions, gate: environment.gate, model: config(fake.base) },
      { ...caller, intent: "订单 SO-001 的杯子碎了，退掉这只" },
    );
    assert.equal(result.outcome, "approval_required");
    assert.ok(result.actionId);
    const action = environment.actions.actions.get(result.actionId as string);
    assert.equal(action?.status, "awaiting_approval");
    assert.equal(await fetchCommits(mockBase).then((commits) => commits.length), 0, "确认前不能有提交");
  } finally {
    await fake.close();
    environment.db.close();
  }
});

test("没有匹配能力：直接拒绝，不请求模型", async () => {
  await resetMock(mockBase);
  const environment = env();
  const fake = await startFakeModel([]);
  try {
    const result = await runAgent(
      { store: environment.store, service: environment.service, actions: environment.actions, gate: environment.gate, model: config(fake.base) },
      { ...caller, intent: "帮我提交报销单 BX-017" },
    );
    assert.equal(result.outcome, "denied");
    assert.match(result.text, /没有与该请求相关的业务域/);
    assert.equal(fake.requests.length, 0);
  } finally {
    await fake.close();
    environment.db.close();
  }
});

test("模型故障：终态为失败，不产生提交", async () => {
  await resetMock(mockBase);
  const environment = env();
  const fake = await startFakeModel([{ status: 500 }]);
  try {
    const result = await runAgent(
      { store: environment.store, service: environment.service, actions: environment.actions, gate: environment.gate, model: config(fake.base) },
      { ...caller, intent: "查询订单 SO-001 的物流" },
    );
    assert.equal(result.outcome, "failed");
    assert.equal(result.stopReason, "model_error");
    assert.equal(await fetchCommits(mockBase).then((commits) => commits.length), 0);
  } finally {
    await fake.close();
    environment.db.close();
  }
});
