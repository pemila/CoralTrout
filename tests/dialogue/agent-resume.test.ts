import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { Account } from "../../src/auth/accounts.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import { newMemory, type ExecutionScope } from "../../src/dialogue/memory.ts";
import { DialogueService } from "../../src/dialogue/service.ts";
import { createEnvironment, resetMock, startMock, type HarnessEnv } from "../../experiments/harness/environment.ts";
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

function commerceScope(env: HarnessEnv): ExecutionScope {
  const resolved = env.service.resolveRelease(env.projectId, env.environmentId);
  assert.ok(resolved);
  const binding = resolved.bindings.find((item) => env.store.getDomainPackage(item.domainPackageId)?.domainId === "commerce");
  assert.ok(binding, "样例项目使用了电商域");
  return {
    projectId: env.projectId,
    environmentId: env.environmentId,
    bindingId: binding.id,
    releaseId: resolved.release.id,
  };
}

function seedTask(env: HarnessEnv, dialogue: DialogueService, conversationId: string, scope: ExecutionScope | null) {
  const intent = "把 SO-005 改到周六配送";
  const task = dialogue.conversations.createTask({ conversationId, intent });
  dialogue.conversations.insertMemory({
    taskId: task.id,
    ...newMemory(intent, new Date().toISOString()),
    businessObject: { kind: "order", id: "SO-005" },
    scope,
  });
  return task;
}

function toolNames(request: Record<string, unknown>): string[] {
  const tools = request["tools"];
  if (!Array.isArray(tools)) return [];
  return tools.map((tool) => (tool as { function: { name: string } }).function.name);
}

function systemText(request: Record<string, unknown>): string {
  const messages = request["messages"];
  if (!Array.isArray(messages)) return "";
  return messages
    .filter((message) => (message as { role?: string }).role === "system")
    .map((message) => String((message as { content?: unknown }).content ?? ""))
    .join("\n");
}

test("续办：按任务范围收敛工具，简报带上已核实对象", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([{ message: { content: "周六有三个可约时段：10 点、14 点、18 点" } }]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const task = seedTask(env, dialogue, conversation.id, commerceScope(env));

    const resumed = attributed(await dialogue.submit(owner, conversation.id, "那周六呢？", { replyToTaskId: task.id }));
    assert.equal(resumed.task.id, task.id);

    const request = fake.requests.at(-1) as Record<string, unknown>;
    const names = toolNames(request);
    assert.ok(names.includes("get_reschedule_slots"));
    assert.ok(names.includes("ask_user"));
    assert.equal(names.includes("get_alerts"), false, "范围外的工具不能出现在续办里");

    const brief = systemText(request);
    assert.match(brief, /已核实业务对象：订单 SO-005/);
    assert.match(brief, /本轮重新查询/);
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("缺字段：ask_user 落成 clarify，下一轮直接填字段", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([
    {
      message: {
        content: null,
        tool_calls: [
          {
            id: "c1",
            function: {
              name: "ask_user",
              arguments: JSON.stringify({
                field: "delivery_day",
                question: "要改到哪一天？",
                constraints: ["周六或周日"],
                tool: "reschedule_delivery",
              }),
            },
          },
        ],
      },
    },
    { message: { content: "周六有 10 点与 14 点两个时段" } },
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const task = seedTask(env, dialogue, conversation.id, commerceScope(env));

    const askedOnce = attributed(await dialogue.submit(owner, conversation.id, "改一下配送时间", { replyToTaskId: task.id }));
    assert.equal(askedOnce.task.stage, "clarify");
    assert.equal(askedOnce.task.pendingField, "delivery_day");
    const pending = dialogue.conversations.getMemory(task.id)?.pendingField;
    assert.equal(pending?.key, "delivery_day");
    assert.deepEqual(pending?.constraints, ["周六或周日"]);
    assert.equal(pending?.toolId, "reschedule_delivery");

    const filled = attributed(await dialogue.submit(owner, conversation.id, "周六"));
    assert.equal(filled.task.stage, "completed");
    const brief = systemText(fake.requests.at(-1) as Record<string, unknown>);
    assert.match(brief, /等待补充：delivery_day/);
    assert.deepEqual(
      dialogue.conversations.getMemory(task.id)?.conditions.map((condition) => [condition.key, condition.value]),
      [["delivery_day", "周六"]],
    );
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("首个待确认提议后暂停本轮，不再生成第二个动作", async () => {
  await resetMock(mockBase);
  const quoteResponse = await fetch(`${mockBase}/refunds/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-id": "t-a" },
    body: JSON.stringify({ order_id: "SO-001", item_id: "cup-1" }),
  });
  const quoted = (await quoteResponse.json()) as { id: string; amount_minor: number; order_version: number };

  const refundArgs = JSON.stringify({
    quote_id: quoted.id,
    amount_minor: quoted.amount_minor,
    currency: "CNY",
    refund_method: "original_channel",
    expected_order_version: quoted.order_version,
  });
  const reply: FakeReply = {
    message: {
      content: null,
      tool_calls: [
        { id: "c1", function: { name: "create_refund", arguments: refundArgs } },
        { id: "c2", function: { name: "create_reship", arguments: '{"order_id":"SO-001","item_id":"cup-1","quantity":1,"mode":"exchange"}' } },
      ],
    },
  };
  const fake = await startFakeModel([reply]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const result = attributed(await dialogue.submit(owner, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));
    assert.equal(result.task.stage, "approval");
    const actions = env.actions.actions.listByProject(env.projectId);
    assert.equal(actions.length, 1, "同一轮只落一个待确认动作");
    assert.equal(actions[0]?.toolId, "create_refund");
    assert.equal(fake.requests.length, 1, "提议后不再请求模型");
  } finally {
    await fake.close();
    env.db.close();
  }
});

test("业务对象：任务文本没写订单号时，从工具参数核实并落库", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([
    {
      message: {
        content: null,
        tool_calls: [
          { id: "e1", function: { name: "quote_refund", arguments: '{"order_id":"SO-001","item_id":"cup-1"}' } },
        ],
      },
    },
    { message: { content: "这只杯子可以退 ¥129.00" } },
  ]);
  const { env, dialogue } = setup(fake.base);
  try {
    const conversation = dialogue.createConversation(owner);
    const result = attributed(await dialogue.submit(owner, conversation.id, "这单能退多少"));
    assert.deepEqual(dialogue.conversations.getMemory(result.task.id)?.businessObject, { kind: "order", id: "SO-001", label: "订单" });
  } finally {
    await fake.close();
    env.db.close();
  }
});
