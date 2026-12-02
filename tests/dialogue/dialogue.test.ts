import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { Account } from "../../src/auth/accounts.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import { DialogueError, DialogueService } from "../../src/dialogue/service.ts";
import { createEnvironment, fetchCommits, resetMock, startMock, type HarnessEnv } from "../../experiments/harness/environment.ts";
import { attributed } from "../support/dialogue.ts";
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

const owner: Account = { id: "u-1", username: "u-1", displayName: "张老师", role: "owner", createdAt: "" };
const stranger: Account = { id: "u-2", username: "u-2", displayName: "外人", role: "member", createdAt: "" };

function setup(modelBase: string): { env: HarnessEnv; dialogue: DialogueService } {
  const env = createEnvironment({ mockBase, tenantId: "t-a", projectName: "shop-17-test", ownerId: owner.id });
  const dialogue = new DialogueService({
    db: env.db,
    store: env.store,
    service: env.service,
    actions: env.actions,
    gate: env.gate,
    model: config(modelBase),
    tenantId: "t-a",
  });
  return { env, dialogue };
}

async function quote(): Promise<{ id: string; amount_minor: number; order_version: number }> {
  const response = await fetch(`${mockBase}/refunds/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-id": "t-a" },
    body: JSON.stringify({ order_id: "SO-001", item_id: "cup-1" }),
  });
  return (await response.json()) as { id: string; amount_minor: number; order_version: number };
}

const readReplies: FakeReply[] = [
  { message: { content: null, tool_calls: [{ id: "c1", function: { name: "get_order", arguments: '{"order_id":"SO-001"}' } }] } },
  { message: { content: "订单 SO-001 已签收" } },
];

test("只读任务：落库为 completed，事件序号单调", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel(readReplies);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const { task } = attributed(await dialogue.submit(owner, conversation.id, "查询订单 SO-001 的物流"));

    assert.equal(task.stage, "completed");
    const messages = dialogue.conversations.messages(conversation.id);
    assert.deepEqual(messages.map((message) => message.role), ["user", "assistant"]);
    assert.equal(messages[1]?.taskId, task.id);

    const events = dialogue.conversations.events(task.id);
    assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1));
    assert.ok(events.some((event) => event.type === "routing_decided"));
    assert.ok(events.some((event) => event.type === "task_completed"));
    assert.equal((await fetchCommits(mockBase)).length, 0);
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("写任务：停在 approval，批准后执行且只产生一笔提交", async () => {
  await resetMock(mockBase);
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
    { message: { content: "请确认这笔退款" } },
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const { task } = attributed(await dialogue.submit(owner, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));

    assert.equal(task.stage, "approval");
    assert.ok(task.actionId);
    assert.equal((await fetchCommits(mockBase)).length, 0, "确认前不能提交");

    const approved = await dialogue.decide(owner, task.id, "approve");
    assert.equal(approved.stage, "completed");
    assert.equal((await fetchCommits(mockBase)).length, 1);

    const events = dialogue.eventsFor(owner, task.id);
    assert.ok(events.some((event) => event.type === "approval_required"));
    assert.ok(events.some((event) => event.type === "action_succeeded"));
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("拒绝：任务进入 declined，提交数为 0", async () => {
  await resetMock(mockBase);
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
                refund_method: "balance",
                expected_order_version: quoted.order_version,
              }),
            },
          },
        ],
      },
    },
    { message: { content: "请确认" } },
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const { task } = attributed(await dialogue.submit(owner, conversation.id, "订单 SO-001 的杯子碎了，退到余额"));
    assert.equal(task.stage, "approval");

    const denied = await dialogue.decide(owner, task.id, "deny");
    assert.equal(denied.stage, "declined");
    assert.equal((await fetchCommits(mockBase)).length, 0);
    assert.equal(env.actions.actions.get(task.actionId as string)?.status, "denied");
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("取消：待确认动作作废，不产生写入", async () => {
  await resetMock(mockBase);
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
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const { task } = attributed(await dialogue.submit(owner, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));
    const cancelled = dialogue.cancel(owner, task.id);
    assert.equal(cancelled.stage, "cancelled");
    assert.equal(env.actions.actions.get(task.actionId as string)?.status, "expired");
    assert.equal((await fetchCommits(mockBase)).length, 0);
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("越权：其他账号看不到别人的会话", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    assert.throws(
      () => dialogue.requireConversation(stranger, conversation.id),
      (error: unknown) => error instanceof DialogueError && error.code === "forbidden",
    );
    await assert.rejects(() => dialogue.submit(stranger, conversation.id, "查订单 SO-001"), (error: unknown) => {
      return error instanceof DialogueError && error.code === "forbidden";
    });
  } finally {
    await fake.close();
    env.db.close();
  }
});
