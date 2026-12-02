/**
 * 受限的模型循环：步数上限、总时限、用量累计。
 *
 * 不自动重试、不并发执行工具（同一轮的工具调用按顺序执行），
 * 任何一步失败都终止循环并把原因写进 stopReason。
 */
import { complete, ModelError, type ChatMessage, type ModelReply, type ToolCall, type ToolDefinition, type Usage } from "./client.ts";
import type { ModelConfig } from "../config/env.ts";

export type StopReason = "completed" | "step_limit" | "model_error" | "timeout" | "halted";

export interface LoopEvent {
  type: "assistant" | "tool_call" | "tool_result" | "stop";
  step: number;
  name?: string;
  detail?: string | undefined;
}

export interface ToolExecution {
  content: string;
  /** 工具要求立即结束本轮：澄清与首个待确认提议都用它 */
  halt?: boolean;
}

export interface LoopOptions {
  config: ModelConfig;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  execute: (call: ToolCall) => Promise<ToolExecution>;
  maxSteps?: number;
  onEvent?: (event: LoopEvent) => void;
  /** 便于测试替换；默认走真实端点 */
  complete?: (config: ModelConfig, messages: ChatMessage[], tools: ToolDefinition[]) => Promise<ModelReply>;
}

export interface LoopResult {
  messages: ChatMessage[];
  finalText: string | null;
  steps: number;
  usage: Usage;
  stopReason: StopReason;
  error: string | null;
}

export async function runLoop(options: LoopOptions): Promise<LoopResult> {
  const call = options.complete ?? complete;
  const maxSteps = options.maxSteps ?? options.config.maxSteps;
  const messages = [...options.messages];
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let steps = 0;
  let finalText: string | null = null;
  let stopReason: StopReason = "step_limit";
  let error: string | null = null;

  while (steps < maxSteps) {
    steps += 1;
    let reply: ModelReply;
    try {
      reply = await call(options.config, messages, options.tools);
    } catch (failure) {
      stopReason = failure instanceof ModelError && failure.code === "timeout" ? "timeout" : "model_error";
      error = failure instanceof Error ? failure.message : String(failure);
      break;
    }

    if (reply.usage) {
      usage.inputTokens += reply.usage.inputTokens;
      usage.outputTokens += reply.usage.outputTokens;
    }
    messages.push({ role: "assistant", content: reply.text, toolCalls: reply.toolCalls });
    options.onEvent?.({ type: "assistant", step: steps, detail: reply.text ?? undefined });

    if (reply.toolCalls.length === 0) {
      finalText = reply.text;
      stopReason = "completed";
      break;
    }

    let halted = false;
    for (const toolCall of reply.toolCalls) {
      options.onEvent?.({ type: "tool_call", step: steps, name: toolCall.name });
      let content: string;
      let halt = false;
      try {
        const execution = await options.execute(toolCall);
        content = execution.content;
        halt = execution.halt === true;
      } catch (failure) {
        content = JSON.stringify({ error: failure instanceof Error ? failure.message : String(failure) });
      }
      options.onEvent?.({ type: "tool_result", step: steps, name: toolCall.name, detail: content.slice(0, 200) });
      messages.push({ role: "tool", toolCallId: toolCall.id, name: toolCall.name, content });
      if (halt) {
        halted = true;
        break;
      }
    }

    if (reply.toolCalls.length > 0) finalText = reply.text;
    if (halted) {
      stopReason = "halted";
      break;
    }
  }

  options.onEvent?.({ type: "stop", step: steps, detail: stopReason });
  return { messages, finalText, steps, usage, stopReason, error };
}
