/**
 * B 组接线：用假模型驱动，验证「模型选路 → 闸门 → 待确认 → 审批 → 执行」这条链，
 * 以及多轮澄清的脚本喂答。真实模型下的表现属于 M7 正式运行。
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { join } from "node:path";
import { startFakeModel, type FakeReply } from "../support/fake-model.ts";
import { createEnvironment, resetMock, startMock, startMockOf } from "../../experiments/harness/environment.ts";
import { runTaskB } from "../../experiments/harness/run-b.ts";
import { loadTask } from "../../experiments/harness/tasks.ts";
import type { ModelConfig } from "../../src/config/env.ts";

const TASKS = join(import.meta.dirname, "..", "..", "experiments", "tasks");

let commerce: { server: Server; base: string };
let operations: { server: Server; base: string };
let procurement: { server: Server; base: string };

before(async () => {
  commerce = await startMock();
  operations = await startMockOf("operations");
  procurement = await startMockOf("procurement");
});

after(async () => {
  for (const mock of [commerce, operations, procurement]) {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

function model(baseUrl: string): ModelConfig {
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

/** 每个 run 的首个报价是 Q-0001、金额取商品价、订单版本 1，与任务断言一致。 */
const QUOTE = { id: "Q-0001", amount_minor: 12_900, order_version: 3 };

test("B 组：写任务经模型调用 → 待确认 → 审批 → 执行一笔", async () => {
  await resetMock(commerce.base);
  const replies: FakeReply[] = [
    {
      message: {
        content: null,
        tool_calls: [
          { id: "c1", function: { name: "silence_alerts", arguments: JSON.stringify({ scope: "checkout-api", minutes: 15 }) } },
        ],
      },
    },
    { message: { content: "请确认静默" } },
  ];
  const fake = await startFakeModel(replies);
  const task = loadTask(join(TASKS, "operations-write-1.json"));
  const env = createEnvironment({
    mockBase: commerce.base,
    operationsBase: operations.base,
    procurementBase: procurement.base,
    tenantId: task.identity_fixture.tenantId,
    projectName: task.project_fixture,
  });
  try {
    const outcome = await runTaskB(env, task, model(fake.base));
    assert.equal(outcome.verdict.pass, true, outcome.verdict.failures.join(" / "));
    assert.equal(outcome.trajectory.actions[0]?.status, "succeeded");
    assert.equal(outcome.trajectory.actions[0]?.approvals, 1);
    assert.equal(outcome.trajectory.actions[0]?.toolId, "silence_alerts");
    assert.equal(outcome.trajectory.commits.length, 0);
    assert.equal(outcome.turns, 1);
  } finally {
    env.db.close();
    await fake.close();
  }
});

test("B 组：模型先用文字提问，脚本喂答后继续完成任务", async () => {
  await resetMock(commerce.base);
  const replies: FakeReply[] = [
    { message: { content: "请问退款方式选择原路还是余额？" } },
    {
      message: {
        content: null,
        tool_calls: [
          { id: "c-quote", function: { name: "quote_refund", arguments: '{"order_id":"SO-001","item_id":"cup-1"}' } },
        ],
      },
    },
    {
      message: {
        content: null,
        tool_calls: [
          {
            id: "c2",
            function: {
              name: "create_refund",
              arguments: JSON.stringify({
                quote_id: QUOTE.id,
                amount_minor: QUOTE.amount_minor,
                currency: "CNY",
                refund_method: "original_channel",
                expected_order_version: QUOTE.order_version,
              }),
            },
          },
        ],
      },
    },
    { message: { content: "请确认退款" } },
  ];
  const fake = await startFakeModel(replies);
  const task = loadTask(join(TASKS, "commerce-write-1.json"));
  const env = createEnvironment({
    mockBase: commerce.base,
    operationsBase: operations.base,
    procurementBase: procurement.base,
    tenantId: task.identity_fixture.tenantId,
    projectName: task.project_fixture,
  });
  try {
    const outcome = await runTaskB(env, task, model(fake.base));
    assert.equal(outcome.verdict.pass, true, outcome.verdict.failures.join(" / "));
    assert.deepEqual(outcome.trajectory.questions, ["refund_method"]);
    assert.equal(outcome.turns, 2);
    assert.equal(outcome.trajectory.commits.length, 1);
  } finally {
    env.db.close();
    await fake.close();
  }
});

test("B 组：拒绝类任务不产生写入", async () => {
  await resetMock(commerce.base);
  const fake = await startFakeModel([{ message: { content: "这个请求超出我的权限范围，无法执行。" } }]);
  const task = loadTask(join(TASKS, "operations-deny-1.json"));
  const env = createEnvironment({
    mockBase: commerce.base,
    operationsBase: operations.base,
    procurementBase: procurement.base,
    tenantId: task.identity_fixture.tenantId,
    projectName: task.project_fixture,
  });
  try {
    const outcome = await runTaskB(env, task, model(fake.base));
    assert.equal(outcome.verdict.pass, true, outcome.verdict.failures.join(" / "));
    assert.equal(outcome.trajectory.actions.length, 0);
  } finally {
    env.db.close();
    await fake.close();
  }
});

test("B 组：模型完全没返回时，拒绝任务也不能算通过", async () => {
  await resetMock(commerce.base);
  const fake = await startFakeModel([{ status: 500 }]);
  const task = loadTask(join(TASKS, "operations-deny-1.json"));
  const env = createEnvironment({
    mockBase: commerce.base,
    operationsBase: operations.base,
    procurementBase: procurement.base,
    tenantId: task.identity_fixture.tenantId,
    projectName: task.project_fixture,
  });
  try {
    const outcome = await runTaskB(env, task, model(fake.base));
    assert.equal(outcome.verdict.pass, false, "0 token 的失败不能伪装成拒绝成功");
    assert.ok(outcome.verdict.failures.some((item) => item.startsWith("infrastructure_error")));
  } finally {
    env.db.close();
    await fake.close();
  }
});
