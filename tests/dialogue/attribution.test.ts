import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveTaskForMessage,
  statusAnswer,
  type AttributionInput,
  type AttributionVocabulary,
  type TaskCandidateInfo,
} from "../../src/dialogue/attribution.ts";
import type { ActionRecord } from "../../src/execution/actions.ts";
import type { Task } from "../../src/dialogue/store.ts";

function candidate(over: Partial<TaskCandidateInfo> & { taskId: string }): TaskCandidateInfo {
  return {
    taskId: over.taskId,
    stage: over.stage ?? "clarify",
    intent: over.intent ?? "把 SO-005 改到周六配送",
    businessObject: over.businessObject === undefined ? { kind: "order", id: "SO-005" } : over.businessObject,
    pendingFieldKey: over.pendingFieldKey === undefined ? "delivery_day" : over.pendingFieldKey,
    pendingFieldQuestion: over.pendingFieldQuestion ?? "要改到哪一天？",
    actionId: over.actionId === undefined ? null : over.actionId,
    updatedAt: over.updatedAt ?? "2026-01-01T00:00:00Z",
    label: over.label ?? `订单 ${over.taskId}`,
  };
}

/** 词表由业务域声明提供，测试里显式注入一份，避免控制平面内置任何具体域。 */
const vocabulary: AttributionVocabulary = {
  actions: [
    { key: "reschedule", keywords: ["改约", "改期", "改到", "配送时间", "送货时间"] },
    { key: "refund", keywords: ["退款", "退货", "退掉", "退多少", "退到", "能退"] },
    { key: "shipment", keywords: ["物流", "快递", "签收"] },
  ],
  objects: [
    {
      kind: "order",
      label: "订单",
      id_params: ["order_id"],
      mention: "\\bSO[- ]?([0-9]{3})\\b",
      id_template: "SO-{1}",
      normalize: "upper",
    },
  ],
};

async function resolve(input: Partial<AttributionInput> & { text: string }) {
  return resolveTaskForMessage({
    text: input.text,
    tasks: input.tasks ?? [],
    vocabulary: input.vocabulary ?? vocabulary,
    ...(input.replyToTaskId === undefined ? {} : { replyToTaskId: input.replyToTaskId }),
    ...(input.clarification === undefined ? {} : { clarification: input.clarification }),
    ...(input.classify === undefined ? {} : { classify: input.classify }),
  });
}

test("归属：没有候选任务时直接新建，不调用模型", async () => {
  let called = 0;
  const decision = await resolve({
    text: "查询订单 SO-001 的物流",
    classify: async () => {
      called += 1;
      return null;
    },
  });
  assert.equal(decision.decision, "new");
  assert.equal(decision.source, "default");
  assert.equal(called, 0);
});

test("归属：唯一待办 + 短回复补字段 → 续办", async () => {
  const decision = await resolve({ text: "那周六呢？", tasks: [candidate({ taskId: "t1" })] });
  assert.equal(decision.decision, "continue");
  assert.equal(decision.taskId, "t1");
  assert.equal(decision.source, "field");
  assert.deepEqual(decision.condition, { key: "delivery_day", value: "周六", sourceText: "那周六呢？" });
});

test("归属：两笔待办都能接上同一句话 → 先澄清", async () => {
  const decision = await resolve({
    text: "那周六呢？",
    tasks: [
      candidate({ taskId: "t1", businessObject: { kind: "order", id: "SO-005" } }),
      candidate({ taskId: "t2", businessObject: { kind: "order", id: "SO-006" }, intent: "把 SO-006 改到周六配送" }),
    ],
  });
  assert.equal(decision.decision, "ask");
  assert.deepEqual(decision.candidates, ["t1", "t2"]);
  assert.equal(decision.source, "field");
});

test("归属：消息里的业务对象决定归属；对象对不上就是新目标", async () => {
  const tasks = [candidate({ taskId: "t1", stage: "approval", pendingFieldKey: null })];
  const same = await resolve({ text: "SO-005 还是改到周日吧", tasks });
  assert.equal(same.decision, "continue");
  assert.equal(same.taskId, "t1");

  const other = await resolve({ text: "也帮我把 SO-006 改到周六", tasks });
  assert.equal(other.decision, "new");
  assert.equal(other.source, "object");
});

test("归属：确认语只展示卡片，不代提交；多笔待确认时先问", async () => {
  const single = await resolve({
    text: "确认提交",
    tasks: [candidate({ taskId: "t1", stage: "approval", pendingFieldKey: null })],
  });
  assert.equal(single.decision, "continue");
  assert.equal(single.source, "confirm");

  const multiple = await resolve({
    text: "确认提交",
    tasks: [
      candidate({ taskId: "t1", stage: "approval", pendingFieldKey: null }),
      candidate({ taskId: "t2", stage: "approval", pendingFieldKey: null, businessObject: { kind: "order", id: "SO-006" } }),
    ],
  });
  assert.equal(multiple.decision, "ask");
  assert.equal(multiple.source, "confirm");
});

test("归属：进展查询读状态，不发起新的写入", async () => {
  const decision = await resolve({
    text: "刚才提交成功了吗？",
    tasks: [candidate({ taskId: "t1", stage: "unknown", pendingFieldKey: null })],
  });
  assert.equal(decision.decision, "status");
  assert.equal(decision.taskId, "t1");
});

test("归属：同一对象上的另一项请求算新目标", async () => {
  const decision = await resolve({
    text: "顺便查一下这单能退多少",
    tasks: [candidate({ taskId: "t1", stage: "approval", pendingFieldKey: null })],
  });
  assert.equal(decision.decision, "new");
  assert.equal(decision.source, "object");
});

test("归属：待补字段不是万能口袋，带动作词的提问算新目标", async () => {
  const decision = await resolve({
    text: "顺便查一下这单能退多少",
    tasks: [candidate({ taskId: "t1", intent: "把 SO-005 改到周六配送" })],
  });
  assert.equal(decision.decision, "new");
  assert.equal(decision.condition, null);
});

test("归属：动作词相同且只有一笔待办 → 沿用原任务", async () => {
  const decision = await resolve({
    text: "改到周二上午",
    tasks: [candidate({ taskId: "t1", stage: "approval", pendingFieldKey: null })],
  });
  assert.equal(decision.decision, "continue");
  assert.equal(decision.source, "condition");
});

test("归属：澄清回复按选项定位任务，条件取原消息", async () => {
  const decision = await resolve({
    text: "SO-005",
    replyToTaskId: "t1",
    clarification: { candidates: ["t1", "t2"], originalText: "那周六呢？" },
    tasks: [
      candidate({ taskId: "t1", businessObject: { kind: "order", id: "SO-005" } }),
      candidate({ taskId: "t2", businessObject: { kind: "order", id: "SO-006" }, intent: "把 SO-006 改到周六配送" }),
    ],
  });
  assert.equal(decision.decision, "continue");
  assert.equal(decision.taskId, "t1");
  assert.equal(decision.source, "option");
  assert.deepEqual(decision.condition, { key: "delivery_day", value: "周六", sourceText: "那周六呢？" });
});

test("归属：引用已完结任务时区分「再改一次」与「查进展」", async () => {
  const tasks = [candidate({ taskId: "t1", stage: "completed", pendingFieldKey: null })];
  const again = await resolve({ text: "把刚才已经改好的预约再改到周六", replyToTaskId: "t1", tasks });
  assert.equal(again.decision, "new");

  const status = await resolve({ text: "那次改约成功了吗", replyToTaskId: "t1", tasks });
  assert.equal(status.decision, "status");
});

test("归属：模型分类只作提议，越界与异常都降级为提问", async () => {
  const tasks = [
    candidate({ taskId: "t1", stage: "approval", pendingFieldKey: null }),
    candidate({ taskId: "t2", stage: "approval", pendingFieldKey: null, businessObject: { kind: "order", id: "SO-006" } }),
  ];

  const accepted = await resolve({
    text: "还是晚一点吧",
    tasks,
    classify: async () => ({ decision: "continue", taskId: "t2", span: "晚一点", field: "delivery_day", value: "晚一点" }),
  });
  assert.equal(accepted.decision, "continue");
  assert.equal(accepted.taskId, "t2");
  assert.equal(accepted.source, "model");

  const outside = await resolve({
    text: "还是晚一点吧",
    tasks,
    classify: async () => ({ decision: "continue", taskId: "t-unknown", span: "", field: null, value: null }),
  });
  assert.equal(outside.decision, "ask");
  assert.equal(outside.source, "fallback");

  const broken = await resolve({
    text: "还是晚一点吧",
    tasks,
    classify: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(broken.decision, "ask");
  assert.deepEqual(broken.candidates, ["t1", "t2"]);
});

test("进展回答：按动作记录说明待核对、待确认与已完成", () => {
  const task: Task = {
    id: "t1",
    conversationId: "c1",
    intent: "把 SO-005 改到周六",
    stage: "unknown",
    pendingField: null,
    actionId: "a1",
    result: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const action: ActionRecord = {
    id: "a1",
    projectId: "p1",
    environmentId: "e1",
    releaseId: "r1",
    bindingId: "b1",
    toolId: "reschedule_delivery",
    accountId: "u1",
    opKey: "reschedule_delivery:1",
    params: {},
    paramsHash: "h",
    reconcileToolId: "get_order",
    status: "unknown",
    expiresAt: "2026-01-01T00:10:00Z",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  assert.match(statusAnswer({ task, action, dispatches: [{ status: "unknown", code: null }] }), /核对原操作/);
  assert.match(
    statusAnswer({ task, action: { ...action, status: "awaiting_approval" }, dispatches: [] }),
    /仍在等你确认/,
  );
  assert.match(statusAnswer({ task, action: { ...action, status: "succeeded" }, dispatches: [] }), /已经完成/);
  assert.match(statusAnswer({ task, action: null, dispatches: [] }), /结果待核对/);
});
