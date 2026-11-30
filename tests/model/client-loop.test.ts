import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModelConfig } from "../../src/config/env.ts";
import { complete, ModelError, type ChatMessage, type ToolDefinition } from "../../src/model/client.ts";
import { runLoop } from "../../src/model/loop.ts";
import { startFakeModel, type FakeReply } from "../support/fake-model.ts";

function config(baseUrl: string, overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    baseUrl,
    apiKey: "test-key",
    modelId: "fake-model",
    timeoutMs: 5_000,
    idleMs: 1_000,
    maxSteps: 3,
    maxOutputTokens: 512,
    priceInputPerMTok: 0,
    priceOutputPerMTok: 0,
    ...overrides,
  };
}

const tools: ToolDefinition[] = [
  {
    name: "get_order",
    description: "查询订单",
    parameters: { type: "object", required: ["order_id"], properties: { order_id: { type: "string" } } },
  },
];

const toolCallReply: FakeReply = {
  message: {
    content: null,
    tool_calls: [{ id: "call-1", function: { name: "get_order", arguments: '{"order_id":"SO-001"}' } }],
  },
  usage: { prompt_tokens: 12, completion_tokens: 3 },
};

async function withFake(replies: FakeReply[], run: (base: string, requests: Array<Record<string, unknown>>) => Promise<void>): Promise<void> {
  const fake = await startFakeModel(replies);
  try {
    await run(fake.base, fake.requests);
  } finally {
    await fake.close();
  }
}

test("客户端：请求形状与工具调用解析", async () => {
  await withFake([toolCallReply], async (base, requests) => {
    const messages: ChatMessage[] = [{ role: "user", content: "查一下 SO-001" }];
    const reply = await complete(config(base), messages, tools);

    assert.equal(reply.text, null);
    assert.equal(reply.toolCalls.length, 1);
    assert.equal(reply.toolCalls[0]?.name, "get_order");
    assert.deepEqual(reply.toolCalls[0]?.arguments, { order_id: "SO-001" });
    assert.deepEqual(reply.usage, { inputTokens: 12, outputTokens: 3 });

    const request = requests[0] as Record<string, unknown>;
    assert.equal(request["model"], "fake-model");
    assert.equal(request["max_completion_tokens"], 512);
    assert.equal(Object.hasOwn(request, "max_tokens"), false);
    assert.equal(request["temperature"], 0);
    assert.equal(request["tool_choice"], "auto");
    assert.deepEqual(request["tools"], [{ type: "function", function: tools[0] }]);
    assert.equal((request["messages"] as ChatMessage[])[0]?.role, "user");
  });
});

test("客户端：没有工具时发送普通补全请求", async () => {
  await withFake([{ message: { content: "完成" } }], async (base, requests) => {
    const reply = await complete(config(base), [{ role: "user", content: "你好" }], []);
    const request = requests[0] as Record<string, unknown>;
    assert.equal(reply.text, "完成");
    assert.equal(Object.hasOwn(request, "tools"), false);
    assert.equal(Object.hasOwn(request, "tool_choice"), false);
  });
});

test("客户端：HTTP 错误报 http_500", async () => {
  await withFake([{ status: 500 }], async (base) => {
    await assert.rejects(() => complete(config(base), [{ role: "user", content: "x" }], tools), (error: unknown) => {
      return error instanceof ModelError && error.code === "http_500";
    });
  });
});

test("客户端：工具参数不是合法 JSON 时报 bad_arguments", async () => {
  await withFake(
    [{ message: { content: null, tool_calls: [{ id: "call-2", function: { name: "get_order", arguments: "not-json" } }] } }],
    async (base) => {
      await assert.rejects(() => complete(config(base), [{ role: "user", content: "x" }], tools), (error: unknown) => {
        return error instanceof ModelError && error.code === "bad_arguments";
      });
    },
  );
});

test("循环：工具调用后继续，直到模型给出终答", async () => {
  await withFake([toolCallReply, { message: { content: "订单 SO-001 已签收" }, usage: { prompt_tokens: 20, completion_tokens: 8 } }], async (base, requests) => {
    const executed: string[] = [];
    const result = await runLoop({
      config: config(base),
      messages: [{ role: "user", content: "查 SO-001" }],
      tools,
      execute: async (call) => {
        executed.push(call.name);
        return { content: '{"status":"delivered"}' };
      },
    });

    assert.equal(result.stopReason, "completed");
    assert.equal(result.finalText, "订单 SO-001 已签收");
    assert.deepEqual(executed, ["get_order"]);
    assert.equal(result.steps, 2);
    assert.deepEqual(result.usage, { inputTokens: 32, outputTokens: 11 });
    assert.equal(result.messages.filter((message) => message.role === "tool").length, 1);
    const continuedMessages = requests[1]?.["messages"] as Array<Record<string, unknown>>;
    assert.deepEqual(continuedMessages.slice(-2), [
      {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "call-1",
          type: "function",
          function: { name: "get_order", arguments: '{"order_id":"SO-001"}' },
        }],
      },
      { role: "tool", tool_call_id: "call-1", content: '{"status":"delivered"}' },
    ]);
  });
});

test("循环：步数上限终止，不再继续调用模型", async () => {
  await withFake([toolCallReply, { message: { content: "不应该被用到" } }], async (base, requests) => {
    const result = await runLoop({
      config: config(base, { maxSteps: 1 }),
      messages: [{ role: "user", content: "查 SO-001" }],
      tools,
      execute: async () => ({ content: "{}" }),
    });
    assert.equal(result.stopReason, "step_limit");
    assert.equal(result.steps, 1);
    assert.equal(requests.length, 1);
  });
});

test("循环：模型端点 500 时终止并保留错误", async () => {
  await withFake([{ status: 500 }], async (base) => {
    const result = await runLoop({
      config: config(base),
      messages: [{ role: "user", content: "查 SO-001" }],
      tools,
      execute: async () => ({ content: "{}" }),
    });
    assert.equal(result.stopReason, "model_error");
    assert.match(result.error ?? "", /500/);
    assert.equal(result.finalText, null);
  });
});
