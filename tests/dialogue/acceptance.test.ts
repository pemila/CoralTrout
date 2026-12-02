import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { Account } from "../../src/auth/accounts.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import { newMemory } from "../../src/dialogue/memory.ts";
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
    maxSteps: 6,
    maxOutputTokens: 512,
    priceInputPerMTok: 0,
    priceOutputPerMTok: 0,
  };
}

const owner: Account = { id: "u-1", username: "u-1", displayName: "张老师", role: "owner", createdAt: "" };

function setup(modelBase: string, env?: HarnessEnv): { env: HarnessEnv; dialogue: DialogueService } {
  const baseEnv = env ?? createEnvironment({ mockBase, tenantId: "t-a", projectName: "shop-17-test", ownerId: owner.id });
  const dialogue = new DialogueService({
    db: baseEnv.db,
    store: baseEnv.store,
    service: baseEnv.service,
    actions: baseEnv.actions,
    gate: baseEnv.gate,
    model: config(modelBase),
    tenantId: "t-a",
  });
  return { env: baseEnv, dialogue };
}

function call(id: string, name: string, args: Record<string, unknown>): FakeReply {
  return { message: { content: null, tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } };
}

function text(content: string): FakeReply {
  return { message: { content } };
}

async function reschedules(): Promise<Array<{ order_id: string; slot_id: string }>> {
  const response = await fetch(`${mockBase}/_harness/state`);
  const body = (await response.json()) as { reschedules: Array<{ order_id: string; slot_id: string }> };
  return body.reschedules;
}

test("验收 1：补充日期随后改口，旧卡片零写入、新卡片一笔", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([
    call("a1", "get_reschedule_slots", { order_id: "SO-005" }),
    call("a2", "reschedule_delivery", { order_id: "SO-005", slot_id: "slot-SO-005-1" }),
    call("a3", "get_reschedule_slots", { order_id: "SO-005" }),
    call("a4", "reschedule_delivery", { order_id: "SO-005", slot_id: "slot-SO-005-3" }),
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const first = attributed(await dialogue.submit(owner, conversation.id, "把 SO-005 改到周五配送"));
    assert.equal(first.task.stage, "approval");
    const oldActionId = first.task.actionId as string;
    assert.equal(env.actions.actions.get(oldActionId)?.params["slot_id"], "slot-SO-005-1");

    const changed = attributed(await dialogue.submit(owner, conversation.id, "还是改到周六吧"));
    assert.equal(changed.task.id, first.task.id, "改口沿用同一个 taskId");
    const newActionId = changed.task.actionId as string;
    assert.equal(env.actions.actions.get(newActionId)?.params["slot_id"], "slot-SO-005-3");
    assert.equal(env.actions.actions.get(oldActionId)?.status, "invalidated");

    await assert.rejects(
      () => dialogue.decide(owner, first.task.id, "approve", oldActionId),
      (error: unknown) => error instanceof DialogueError && error.code === "stale_action",
    );
    assert.equal((await reschedules()).length, 0, "旧卡片不产生任何写入");

    const done = await dialogue.decide(owner, first.task.id, "approve", newActionId);
    assert.equal(done.stage, "completed");
    const written = await reschedules();
    assert.equal(written.length, 1);
    assert.equal(written[0]?.slot_id, "slot-SO-005-3");
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("验收 2：改约待确认期间发起退款报价，回来仍续原改约", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([
    call("b1", "get_reschedule_slots", { order_id: "SO-005" }),
    call("b2", "reschedule_delivery", { order_id: "SO-005", slot_id: "slot-SO-005-2" }),
    call("b3", "quote_refund", { order_id: "SO-001", item_id: "cup-1" }),
    text("这只杯子可以退 ¥129.00，走原路退回。"),
    call("b4", "get_reschedule_slots", { order_id: "SO-005" }),
    call("b5", "reschedule_delivery", { order_id: "SO-005", slot_id: "slot-SO-005-3" }),
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const reschedule = attributed(await dialogue.submit(owner, conversation.id, "把 SO-005 改到周五配送"));
    const rescheduleAction = reschedule.task.actionId as string;

    const refund = attributed(await dialogue.submit(owner, conversation.id, "顺便查一下 SO-001 这单能退多少"));
    assert.equal(refund.task.id === reschedule.task.id, false, "报价是独立任务");
    assert.equal(refund.task.stage, "completed");

    const stillPending = dialogue.conversations.getTask(reschedule.task.id);
    assert.equal(stillPending?.stage, "approval");
    assert.equal(stillPending?.actionId, rescheduleAction, "改约的待确认动作没有被覆盖");
    assert.equal(dialogue.conversations.getMemory(reschedule.task.id)?.businessObject?.kind, "order");
    assert.equal(dialogue.conversations.getMemory(reschedule.task.id)?.businessObject?.id, "SO-005");

    const resumed = attributed(await dialogue.submit(owner, conversation.id, "SO-005 还是改到周六配送"));
    assert.equal(resumed.task.id, reschedule.task.id, "回来续办仍是原改约任务");
    assert.equal(env.actions.actions.get(rescheduleAction)?.status, "invalidated");
    assert.equal(env.actions.actions.get(resumed.task.actionId as string)?.params["slot_id"], "slot-SO-005-3");
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("验收 3：两笔待办都能接上同一句话，先澄清再处理原消息", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([text("周六有两个时段可选")]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const tasks = ["SO-005", "SO-006"].map((order) => {
      const intent = `把 ${order} 改到周六配送`;
      const task = dialogue.conversations.createTask({ conversationId: conversation.id, intent });
      dialogue.conversations.insertMemory({
        taskId: task.id,
        ...newMemory(intent, new Date().toISOString()),
        businessObject: { kind: "order", id: order },
        pendingField: { key: "delivery_day", toolId: "reschedule_delivery", property: "slot_id", schema: {}, question: "哪一天？", constraints: [] },
      });
      return task;
    });

    const ambiguity = await dialogue.submit(owner, conversation.id, "那周六呢？");
    assert.equal(ambiguity.kind, "asked");
    if (ambiguity.kind !== "asked") return;
    assert.equal(ambiguity.candidates.length, 2);
    const before = dialogue.conversations.getTask(tasks[1]!.id);
    assert.deepEqual(before?.stage, "idle");

    const resumed = attributed(
      await dialogue.submit(owner, conversation.id, "SO-005", {
        clarificationTurnId: ambiguity.turnId,
        replyToTaskId: tasks[0]!.id,
      }),
    );
    assert.equal(resumed.task.id, tasks[0]!.id);
    assert.deepEqual(
      dialogue.conversations.getMemory(tasks[0]!.id)?.conditions.map((condition) => condition.value),
      ["周六"],
    );
    const untouched = dialogue.conversations.getTask(tasks[1]!.id);
    assert.equal(untouched?.stage, "idle", "另一笔待办保持原状态");
    assert.equal(dialogue.conversations.getMemory(tasks[1]!.id)?.conditions.length, 0);
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("验收 4：历史窗口滚过并重启进程后，明确引用仍能恢复任务", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([text("好，改到周六")]);
  const first = setup(fake.base);
  try {
    const conversation = first.dialogue.createConversation(owner);
    const intent = "把 SO-005 改到周六配送";
    const task = first.dialogue.conversations.createTask({ conversationId: conversation.id, intent });
    first.dialogue.conversations.insertMemory({
      taskId: task.id,
      ...newMemory(intent, new Date().toISOString()),
      businessObject: { kind: "order", id: "SO-005" },
      pendingField: { key: "delivery_day", toolId: "reschedule_delivery", property: "slot_id", schema: {}, question: "哪一天？", constraints: [] },
    });
    for (let index = 0; index < 16; index += 1) {
      first.dialogue.conversations.appendMessage({ conversationId: conversation.id, role: "user", content: `闲聊 ${index}`, taskId: null });
    }

    // 同一份数据库，新建服务实例 = 进程重启后只剩持久化状态。
    const restarted = setup(fake.base, first.env);
    const resumed = attributed(await restarted.dialogue.submit(owner, conversation.id, "昨天 SO-005 的改约，还是改到周六"));
    assert.equal(resumed.task.id, task.id);
    assert.equal(restarted.dialogue.conversations.getMemory(task.id)?.businessObject?.kind, "order");
    assert.equal(restarted.dialogue.conversations.getMemory(task.id)?.businessObject?.id, "SO-005");
  } finally {
    await fake.close();
    first.env.db.close();
  }
});

test("验收 5：重试只分派一次，改口后旧卡片无法提交", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([
    call("c1", "get_reschedule_slots", { order_id: "SO-005" }),
    call("c2", "reschedule_delivery", { order_id: "SO-005", slot_id: "slot-SO-005-1" }),
    call("c3", "get_reschedule_slots", { order_id: "SO-005" }),
    call("c4", "reschedule_delivery", { order_id: "SO-005", slot_id: "slot-SO-005-2" }),
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const first = attributed(await dialogue.submit(owner, conversation.id, "把 SO-005 改到周五配送", { clientMessageId: "retry-1" }));
    const callsAfterFirst = fake.requests.length;
    const replay = attributed(await dialogue.submit(owner, conversation.id, "把 SO-005 改到周五配送", { clientMessageId: "retry-1" }));
    assert.equal(replay.task.id, first.task.id);
    assert.equal(fake.requests.length, callsAfterFirst, "重试不能再调用模型");

    const oldActionId = first.task.actionId as string;
    const changed = attributed(await dialogue.submit(owner, conversation.id, "改到周六"));
    assert.notEqual(changed.task.actionId, oldActionId);
    await assert.rejects(
      () => dialogue.decide(owner, first.task.id, "approve", oldActionId),
      (error: unknown) => error instanceof DialogueError && error.code === "stale_action",
    );
    assert.equal((await reschedules()).length, 0);
    await dialogue.decide(owner, first.task.id, "approve", changed.task.actionId as string);
    assert.equal((await reschedules()).length, 1);
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("验收 6：权限撤销与发布变化都重新过闸门", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([
    call("d1", "get_reschedule_slots", { order_id: "SO-005" }),
    call("d2", "reschedule_delivery", { order_id: "SO-005", slot_id: "slot-SO-005-1" }),
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const task = attributed(await dialogue.submit(owner, conversation.id, "把 SO-005 改到周五配送"));
    const actionId = task.task.actionId as string;

    // 发布变化：旧动作失效，确认被拒
    const republished = env.service.publish({ projectId: env.projectId, environmentId: env.environmentId, publisher: owner.id });
    assert.equal(republished.ok, true);
    await assert.rejects(
      () => dialogue.decide(owner, task.task.id, "approve", actionId),
      (error: unknown) => error instanceof DialogueError && error.code === "stale_release",
    );
    assert.equal(env.actions.actions.get(actionId)?.status, "invalidated");
    assert.equal((await reschedules()).length, 0);

    // 权限撤销：后续调用被拦，且不再请求模型
    const callsBefore = fake.requests.length;
    env.store.removeMember(env.projectId, owner.id);
    const blocked = await dialogue.submit(owner, conversation.id, "再查一下 SO-005 的物流");
    assert.equal(blocked.kind, "task");
    if (blocked.kind !== "task") return;
    assert.equal(blocked.task.stage, "blocked");
    assert.equal(fake.requests.length, callsBefore);
  } finally {
    await fake.close();
    env.db.close();
  }
});
