import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { Account } from "../../src/auth/accounts.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import { DialogueError, DialogueService } from "../../src/dialogue/service.ts";
import { newMemory } from "../../src/dialogue/memory.ts";
import { createEnvironment, resetMock, startMock, type HarnessEnv } from "../../experiments/harness/environment.ts";
import { attributed, asked } from "../support/dialogue.ts";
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

const readReplies: FakeReply[] = [
  { message: { content: null, tool_calls: [{ id: "c1", function: { name: "get_order", arguments: '{"order_id":"SO-001"}' } }] } },
  { message: { content: "订单 SO-001 已签收" } },
];

function seedPending(env: HarnessEnv, dialogue: DialogueService, conversationId: string, objectId: string) {
  const intent = `把 ${objectId} 改到周六配送`;
  const task = dialogue.conversations.createTask({ conversationId, intent });
  dialogue.conversations.insertMemory({
    taskId: task.id,
    ...newMemory(intent, new Date().toISOString()),
    businessObject: { kind: "order", id: objectId },
    pendingField: {
      key: "delivery_day",
      toolId: "reschedule_delivery",
      property: "slot_id",
      schema: {},
      question: "要改到哪一天？",
      constraints: ["只能选承运商返回的时段"],
    },
  });
  env.db.prepare("update conversation_tasks set stage = 'clarify' where id = ?").run(task.id);
  return task;
}

test("轮次幂等：同一 clientMessageId 同内容回放，不重复分派", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([...readReplies]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const first = attributed(await dialogue.submit(owner, conversation.id, "查询订单 SO-001 的物流", { clientMessageId: "m-1" }));
    const replay = attributed(await dialogue.submit(owner, conversation.id, "查询订单 SO-001 的物流", { clientMessageId: "m-1" }));

    assert.equal(replay.task.id, first.task.id);
    assert.equal(replay.turnId, first.turnId);
    assert.equal(fake.requests.length, 2, "回放不能再次调用模型");
    assert.deepEqual(
      dialogue.conversations.messages(conversation.id).map((message) => message.role),
      ["user", "assistant"],
      "回放不能重复落库消息",
    );
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("轮次幂等：同一 ID 不同内容返回冲突", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([...readReplies]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    await dialogue.submit(owner, conversation.id, "查询订单 SO-001 的物流", { clientMessageId: "m-2" });
    await assert.rejects(
      () => dialogue.submit(owner, conversation.id, "查询订单 SO-001 的物流到哪了", { clientMessageId: "m-2" }),
      (error: unknown) => error instanceof DialogueError && error.code === "idempotency_conflict",
    );
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("轮次幂等：处理中的同一轮再次发送被拒绝，只分派一次", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([...readReplies], { hold: true });
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const inflight = dialogue.submit(owner, conversation.id, "查询订单 SO-001 的物流", { clientMessageId: "m-3" });
    await fake.parked();
    await assert.rejects(
      () => dialogue.submit(owner, conversation.id, "查询订单 SO-001 的物流", { clientMessageId: "m-3" }),
      (error: unknown) => error instanceof DialogueError && error.code === "turn_in_progress",
    );
    fake.release();
    const done = attributed(await inflight);
    assert.equal(done.task.stage, "completed");
    assert.equal(fake.requests.length, 2, "一轮只调用一次模型");
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("澄清后继续：选择一笔任务，按原消息补条件", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([{ message: { content: "周六有 3 个时段，已重新查询" } }]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const first = seedPending(env, dialogue, conversation.id, "SO-005");
    const second = seedPending(env, dialogue, conversation.id, "SO-006");

    const ambiguity = asked(await dialogue.submit(owner, conversation.id, "那周六呢？", { clientMessageId: "m-4" }));
    assert.equal(ambiguity.candidates.length, 2);
    assert.deepEqual(ambiguity.candidates.map((candidate) => candidate.taskId).sort(), [first.id, second.id].sort());

    const resumed = attributed(
      await dialogue.submit(owner, conversation.id, "SO-005", {
        clarificationTurnId: ambiguity.turnId,
        replyToTaskId: first.id,
        clientMessageId: "m-5",
      }),
    );
    assert.equal(resumed.task.id, first.id);
    const memory = dialogue.conversations.getMemory(first.id);
    assert.deepEqual(memory?.conditions.map((condition) => [condition.key, condition.value]), [["delivery_day", "周六"]]);
    assert.equal(dialogue.conversations.getMemory(second.id)?.conditions.length, 0, "另一笔待办保持原状态");

    const bound = dialogue.conversations.messages(conversation.id).filter((message) => message.taskId === first.id);
    assert.equal(bound.length, 3, "原消息、选择回复与答复都归属同一任务");
    assert.equal(dialogue.conversations.getTurn(ambiguity.turnId)?.state, "completed");
  } finally {
    await fake.close();
    env.db.close();
  }
});
