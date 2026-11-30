/**
 * 模型客户端：只负责一次补全请求。重试、预算与循环在 loop.ts。
 *
 * - 端点按 OpenAI 兼容协议：POST {base}/chat/completions；
 * - 超时由配置给定，不自动重试（重试会放大费用且掩盖故障）；
 * - 工具调用的参数必须是合法 JSON 对象，否则报错而不是猜。
 */
import type { ModelConfig } from "../config/env.ts";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelReply {
  text: string | null;
  toolCalls: ToolCall[];
  usage: Usage | null;
  finishReason: string | null;
}

export class ModelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ModelError";
    this.code = code;
  }
}

type WireMessage = Record<string, unknown>;

function toWire(message: ChatMessage): WireMessage {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.role === "assistant") {
    const wire: WireMessage = { role: "assistant", content: message.content };
    if (message.toolCalls && message.toolCalls.length > 0) {
      wire["tool_calls"] = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }));
    }
    return wire;
  }
  return { role: message.role, content: message.content };
}

interface RawToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}

export async function complete(config: ModelConfig, messages: ChatMessage[], tools: ToolDefinition[]): Promise<ModelReply> {
  const url = `${config.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const toolOptions = tools.length > 0 ? {
    tools: tools.map((definition) => ({ type: "function", function: definition })),
    tool_choice: "auto",
  } : {};
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(config.timeoutMs),
      body: JSON.stringify({
        model: config.modelId,
        messages: messages.map(toWire),
        ...toolOptions,
        temperature: 0,
        max_completion_tokens: config.maxOutputTokens,
      }),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") throw new ModelError("timeout", `模型请求超时（${config.timeoutMs} ms）`);
    throw new ModelError("network", error instanceof Error ? error.message : String(error));
  }

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200);
    throw new ModelError(`http_${response.status}`, `模型端点返回 ${response.status}：${detail}`);
  }

  const body = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | null; tool_calls?: RawToolCall[] }; finish_reason?: string }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };

  const choice = body.choices?.[0];
  if (!choice?.message) throw new ModelError("bad_response", "模型响应缺少 choices[0].message");

  const toolCalls: ToolCall[] = [];
  for (const raw of choice.message.tool_calls ?? []) {
    const name = raw.function?.name;
    if (!name) throw new ModelError("bad_response", "工具调用缺少函数名");
    let args: unknown = {};
    try {
      args = raw.function?.arguments ? JSON.parse(raw.function.arguments) : {};
    } catch {
      throw new ModelError("bad_arguments", `工具 ${name} 的参数不是合法 JSON`);
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new ModelError("bad_arguments", `工具 ${name} 的参数不是 JSON 对象`);
    }
    toolCalls.push({ id: raw.id ?? `call_${toolCalls.length}`, name, arguments: args as Record<string, unknown> });
  }

  const usage = body.usage
    ? { inputTokens: Number(body.usage.prompt_tokens ?? 0), outputTokens: Number(body.usage.completion_tokens ?? 0) }
    : null;

  return {
    text: choice.message.content ?? null,
    toolCalls,
    usage,
    finishReason: choice.finish_reason ?? null,
  };
}
