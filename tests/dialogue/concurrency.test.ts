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

function refundReply(quoted: { id: string; amount_minor: number; order_version: number }, method: "original_channel" | "balance"): FakeReply {
  return {
    message: {
      content: null,
      tool_calls: [
        {
          id: `c-${method}`,
          function: {
            name: "create_refund",
            arguments: JSON.stringify({
              quote_id: quoted.id,
              amount_minor: quoted.amount_minor,
              currency: "CNY",
              refund_method: method,
              expected_order_version: quoted.order_version,
            }),
          },
        },
      ],
    },
  };
}

test("条件变更：新提议替换旧提议，旧卡片确认零写入", async () => {
  await resetMock(mockBase);
  const quoted = await quote();
  const fake = await startFakeModel([refundReply(quoted, "original_channel"), refundReply(quoted, "balance")]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const first = attributed(await dialogue.submit(owner, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));
    assert.equal(first.task.stage, "approval");
    const oldActionId = first.task.actionId as string;

    const changed = attributed(await dialogue.submit(owner, conversation.id, "改成退到余额"));
    assert.equal(changed.task.id, first.task.id, "改口沿用同一任务");
    assert.equal(changed.task.stage, "approval");
    const newActionId = changed.task.actionId as string;
    assert.notEqual(newActionId, oldActionId);
    assert.equal(env.actions.actions.get(oldActionId)?.status, "invalidated");
    assert.ok(
      dialogue.eventsFor(owner, first.task.id).some((event) => event.type === "action_replaced"),
      "替换动作要留事件",
    );

    await assert.rejects(
      () => dialogue.decide(owner, first.task.id, "approve", oldActionId),
      (error: unknown) => error instanceof DialogueError && error.code === "stale_action",
    );
    assert.equal((await fetchCommits(mockBase)).length, 0, "旧卡片不能产生写入");

    const approved = await dialogue.decide(owner, first.task.id, "approve", newActionId);
    assert.equal(approved.stage, "completed");
    const commits = await fetchCommits(mockBase);
    assert.equal(commits.length, 1);
    assert.equal(env.actions.actions.get(newActionId)?.params["refund_method"], "balance");
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("并发确认与改口：过时的模型回复被丢弃，只提交实际获批的动作", async () => {
  await resetMock(mockBase);
  const quoted = await quote();
  const fake = await startFakeModel([refundReply(quoted, "original_channel"), refundReply(quoted, "balance")]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const first = attributed(await dialogue.submit(owner, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));
    const oldActionId = first.task.actionId as string;

    fake.holdNext();
    const inflight = dialogue.submit(owner, conversation.id, "改成退到余额");
    await fake.parked();

    const approved = await dialogue.decide(owner, first.task.id, "approve", oldActionId);
    assert.equal(approved.stage, "completed");
    fake.release();

    await assert.rejects(inflight, (error: unknown) => error instanceof DialogueError && error.code === "stale_task");

    const commits = await fetchCommits(mockBase);
    assert.equal(commits.length, 1, "只提交获批的那一笔");
    assert.equal(env.actions.actions.get(oldActionId)?.status, "succeeded");
    const pending = env.actions.actions.listByProject(env.projectId).filter((action) => action.status === "awaiting_approval");
    assert.equal(pending.length, 0, "过时回复提议的动作被作废，不会挂在待确认");
    assert.ok(
      dialogue.eventsFor(owner, first.task.id).some((event) => event.type === "stale_result_discarded"),
      "丢弃过时结果要留事件",
    );
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("结果未知：进展查询指向原操作，核对后不重复提交", async () => {
  await resetMock(mockBase);
  const quoted = await quote();
  const fake = await startFakeModel([refundReply(quoted, "original_channel")]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const first = attributed(await dialogue.submit(owner, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));
    const actionId = first.task.actionId as string;

    // 提交已经发生但响应丢失：动作停在 unknown，不能直接重试
    await fetch(`${mockBase}/_harness/faults`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run_id: "default", kind: "drop_after_commit", times: 1 }),
    });
    const executed = await dialogue.decide(owner, first.task.id, "approve", actionId);
    assert.equal(executed.stage, "unknown");
    assert.equal((await fetchCommits(mockBase)).length, 1);

    const status = attributed(await dialogue.submit(owner, conversation.id, "刚才提交成功了吗？"));
    assert.equal(status.decision, "status");
    assert.match(status.result.text, /核对原操作/);

    const reconciled = await dialogue.reconcile(owner, first.task.id);
    assert.equal(reconciled.stage, "completed");
    assert.equal((await fetchCommits(mockBase)).length, 1, "核对不产生新的提交");
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("文字确认：只展示卡片，不重跑模型、不代提交", async () => {
  await resetMock(mockBase);
  const quoted = await quote();
  const fake = await startFakeModel([refundReply(quoted, "original_channel")]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const first = attributed(await dialogue.submit(owner, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));
    const actionId = first.task.actionId as string;
    const callsBefore = fake.requests.length;

    const confirmed = attributed(await dialogue.submit(owner, conversation.id, "确认提交"));
    assert.equal(confirmed.task.id, first.task.id);
    assert.equal(confirmed.task.stage, "approval", "文字确认不能直接提交");
    assert.equal(confirmed.task.actionId, actionId, "待确认动作保持不变");
    assert.equal(fake.requests.length, callsBefore, "文字确认不再调用模型");
    assert.equal((await fetchCommits(mockBase)).length, 0);
    assert.ok(dialogue.eventsFor(owner, first.task.id).some((event) => event.type === "confirm_intent"));

    const approved = await dialogue.decide(owner, first.task.id, "approve", actionId);
    assert.equal(approved.stage, "completed");
    assert.equal((await fetchCommits(mockBase)).length, 1);
  } finally {
    await fake.close();
    env.db.close();
  }
});
