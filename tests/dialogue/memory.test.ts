import { test } from "node:test";
import assert from "node:assert/strict";
import type { ActionRecord } from "../../src/execution/actions.ts";
import {
  appendEvidence,
  buildTaskBrief,
  businessObjectOfParamsAny,
  deriveMemoryFromTask,
  mergeConditions,
  newMemory,
} from "../../src/dialogue/memory.ts";
import { ConversationStore, type Task } from "../../src/dialogue/store.ts";
import { openDatabase } from "../../src/projects/store.ts";

function newStore() {
  const db = openDatabase(":memory:");
  return { db, store: new ConversationStore(db) };
}

function seedTask(store: ConversationStore): Task {
  const conversation = store.createConversation({ tenantId: "t-a", accountId: "u-1", title: "新对话" });
  return store.createTask({ conversationId: conversation.id, intent: "把 SO-005 改到周六" });
}

function actionOf(params: Record<string, unknown>): ActionRecord {
  return {
    id: "a-1",
    projectId: "p-1",
    environmentId: "e-1",
    releaseId: "r-1",
    bindingId: "b-1",
    toolId: "reschedule_delivery",
    accountId: "u-1",
    opKey: "reschedule_delivery:1",
    params,
    paramsHash: "hash",
    reconcileToolId: null,
    status: "awaiting_approval",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

test("任务记忆：修订号做乐观并发，过时写入被拒绝", () => {
  const { db, store } = newStore();
  try {
    const task = seedTask(store);
    const inserted = store.insertMemory({ taskId: task.id, ...newMemory(task.intent, new Date().toISOString()) });
    assert.equal(inserted.revision, 1);

    const first = store.updateMemory(task.id, 1, {
      ...newMemory(task.intent, new Date().toISOString()),
      pendingField: { key: "slot_id", toolId: "reschedule_delivery", property: "slot_id", schema: {}, question: "改到哪个时段？", constraints: [] },
    });
    assert.ok(first);
    assert.equal(first.revision, 2);

    // 同一修订号的第二次写入必须失败，调用方据此丢弃过时结果
    const stale = store.updateMemory(task.id, 1, newMemory("过时的目标", new Date().toISOString()));
    assert.equal(stale, null);
    assert.equal(store.getMemory(task.id)?.revision, 2);
    assert.equal(store.getMemory(task.id)?.goal, task.intent);
  } finally {
    db.close();
  }
});

test("老任务回填：动作参数优先，推不出对象时标记待确认", () => {
  const at = new Date().toISOString();
  const withAction = deriveMemoryFromTask({
    task: { id: "t-1", conversationId: "c-1", intent: "把 SO-005 改到周六", stage: "approval", pendingField: null, actionId: "a-1", result: null, createdAt: at, updatedAt: at },
    action: actionOf({ order_id: "SO-006", slot_id: "slot-SO-006-2" }),
    at,
    objectSpecs: [{
      kind: "order",
      label: "订单",
      id_params: ["order_id"],
      mention: "\\bSO[- ]?([0-9]{3})\\b",
      id_template: "SO-{1}",
      normalize: "upper",
    }],
  });
  assert.deepEqual(withAction.businessObject, { kind: "order", id: "SO-006", label: "订单" });
  assert.equal(withAction.scope?.bindingId, "b-1");
  assert.equal(withAction.derived, true);
  assert.equal(withAction.needsConfirmation, false);

  const textOnly = deriveMemoryFromTask({
    task: { id: "t-2", conversationId: "c-1", intent: "订单 SO-005 改配送时间", stage: "clarify", pendingField: "date", actionId: null, result: null, createdAt: at, updatedAt: at },
    action: null,
    at,
    objectSpecs: [{
      kind: "order",
      label: "订单",
      id_params: ["order_id"],
      mention: "\\bSO[- ]?([0-9]{3})\\b",
      id_template: "SO-{1}",
      normalize: "upper",
    }],
  });
  assert.deepEqual(textOnly.businessObject, { kind: "order", id: "SO-005", label: "订单" });
  assert.equal(textOnly.scope, null);

  const unknown = deriveMemoryFromTask({
    task: { id: "t-3", conversationId: "c-1", intent: "查一下进展", stage: "idle", pendingField: null, actionId: null, result: null, createdAt: at, updatedAt: at },
    action: null,
    at,
  });
  assert.equal(unknown.businessObject, null);
  assert.equal(unknown.needsConfirmation, true);
});

test("条件与证据：同名字段覆盖，证据按上限裁剪", () => {
  const at = new Date().toISOString();
  const conditions = mergeConditions(
    [],
    [
      { key: "delivery_day", value: "周五", sourceText: "周五", origin: "user" },
      { key: "delivery_day", value: "周六", sourceText: "周六", origin: "user" },
    ],
    at,
  );
  assert.equal(conditions.length, 1);
  assert.equal(conditions[0]?.value, "周六");

  let evidence = appendEvidence([], []);
  for (let index = 0; index < 12; index += 1) {
    evidence = appendEvidence(evidence, [{ toolId: "get_reschedule_slots", summary: `结果 ${index}`, source: "tool", at }]);
  }
  assert.equal(evidence.length, 8);
  assert.equal(evidence.at(-1)?.summary, "结果 11");
});

test("任务简报：只装当前任务字段，超长被截断", () => {
  const at = new Date().toISOString();
  const memory = {
    ...newMemory("把 SO-005 改到周六", at),
    businessObject: { kind: "order" as const, id: "SO-005" },
    conditions: [{ key: "delivery_day", value: "周六", sourceText: "周六", origin: "user" as const, at }],
    pendingField: {
      key: "slot_id",
      toolId: "reschedule_delivery",
      property: "slot_id",
      schema: {},
      question: "改到哪个时段？",
      constraints: ["只能选承运商返回的时段"],
    },
    evidence: [{ toolId: "get_reschedule_slots", summary: "x".repeat(500), source: "tool" as const, at }],
  };
  const brief = buildTaskBrief(memory);
  assert.match(brief, /SO-005/);
  assert.match(brief, /delivery_day=周六/);
  assert.match(brief, /slot_id/);
  assert.ok(brief.length <= 2_600);
  assert.ok(!brief.includes("x".repeat(300)), "证据单条被裁剪");

  const long = buildTaskBrief({ ...memory, goal: "长".repeat(4_000) });
  assert.ok(long.length <= 2_601);
});

test("消息与轮次：最新窗口按序号取，归属后可绑定任务", () => {
  const { db, store } = newStore();
  try {
    const task = seedTask(store);
    const conversationId = task.conversationId;
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push(store.appendMessage({ conversationId, role: "user", content: `第 ${index} 条`, taskId: null }).id);
    }

    const latest = store.recentMessages(conversationId, 2);
    assert.deepEqual(latest.map((message) => message.content), ["第 3 条", "第 4 条"]);

    store.bindMessagesToTask([ids[0] as string, ids[1] as string], task.id);
    const bound = store.messages(conversationId).filter((message) => message.taskId === task.id);
    assert.equal(bound.length, 2);

    const turn = store.createTurn({ conversationId, userMessageId: ids[4] as string, clientMessageId: "cm-1", contentHash: "h" });
    assert.equal(turn.state, "running");
    assert.equal(store.turnByClientId(conversationId, "cm-1")?.id, turn.id);
    const updated = store.updateTurn(turn.id, { state: "awaiting_clarification", decision: "ask", candidates: [task.id] });
    assert.deepEqual(store.turnsAwaitingClarification(conversationId).map((item) => item.id), [updated.id]);

    // 级联：删除会话时任务、记忆、轮次一起消失
    store.insertMemory({ taskId: task.id, ...newMemory(task.intent, new Date().toISOString()) });
    db.prepare("delete from conversations where id = ?").run(conversationId);
    assert.equal(store.getTask(task.id), null);
    assert.equal(store.getMemory(task.id), null);
    assert.equal(store.getTurn(turn.id), null);
  } finally {
    db.close();
  }
});

test("多对象域：按入参里真实存在的字段选对象", () => {
  const specs = [
    { kind: "request", label: "申请单", id_params: ["request_id"], normalize: "upper" as const },
    { kind: "invoice", label: "发票", id_params: ["invoice_id"], normalize: "upper" as const },
  ];
  assert.deepEqual(businessObjectOfParamsAny({ request_id: "r-1" }, specs), { kind: "request", id: "R-1", label: "申请单" });
  assert.deepEqual(businessObjectOfParamsAny({ invoice_id: "fp-1" }, specs), { kind: "invoice", id: "FP-1", label: "发票" });
  assert.equal(businessObjectOfParamsAny({ op_key: "k" }, specs), null);
  assert.equal(businessObjectOfParamsAny({}, specs), null);
  assert.equal(businessObjectOfParamsAny({ request_id: "r-1" }, []), null);
});
