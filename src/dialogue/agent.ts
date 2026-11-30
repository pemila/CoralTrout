/**
 * Agent：把「路由 → 模型循环 → 闸门 → 动作」串起来。
 *
 * 模型只能看到**当前身份授权候选**里的工具；写操作不会直接执行，
 * 而是创建待确认动作，等用户批准后才进入 M3 的生命周期。
 */
import type { ModelConfig } from "../config/env.ts";
import type { ActionService } from "../execution/actions.ts";
import { executeCall, prepareCall, type GateDeps } from "../execution/gate.ts";
import type { ChatMessage, ToolDefinition } from "../model/client.ts";
import { runLoop, type StopReason } from "../model/loop.ts";
import { contentHash } from "../projects/catalog.ts";
import type { ProjectService } from "../projects/service.ts";
import type { ProjectStore } from "../projects/store.ts";
import { authorizedCandidates, routeIntent, type CandidateTool, type RoutingResult } from "../routing/catalog.ts";

/** 实验观测口：只读地记录每次工具执行与动作创建，不改变执行结果。 */
export interface AgentObserver {
  onRead(input: { toolId: string; args: Record<string, unknown>; ok: boolean; code?: string }): void;
  onAction(input: { actionId: string; toolId: string; status: string }): void;
}

export interface AgentDeps {
  store: ProjectStore;
  service: ProjectService;
  actions: ActionService;
  gate: GateDeps;
  model: ModelConfig;
  observer?: AgentObserver;
}

export interface AgentRequest {
  tenantId: string;
  userId: string;
  roles: string[];
  intent: string;
  /** 之前的对话消息（不含本轮 user 消息） */
  history?: ChatMessage[];
}

export type AgentOutcome = "answered" | "clarification" | "denied" | "approval_required" | "failed";

export interface AgentResult {
  outcome: AgentOutcome;
  text: string;
  messages: ChatMessage[];
  actionId: string | null;
  routing: RoutingResult;
  stopReason: StopReason | null;
  usage: { inputTokens: number; outputTokens: number };
}

const SYSTEM = `你是业务操作助手，只能调用提供的工具。
规则：
- 不编造工具名或参数；参数不合法时如实说明。
- 缺少关键业务信息（订单号、商品、退款方式等）时，用一句话提问，不要调用工具。
- 用户已经给出足够参数时，直接调用写工具创建待确认动作：确认由界面卡片完成，不要在文字里重复索要同一次确认。
- 写操作确认后才提交；不要声称已经完成。
- 无法完成时说明原因，不要假装成功。`;

export async function runAgent(deps: AgentDeps, request: AgentRequest): Promise<AgentResult> {
  const candidates = authorizedCandidates({
    store: deps.store,
    service: deps.service,
    tenantId: request.tenantId,
    userId: request.userId,
  });
  const routing = routeIntent(request.intent, candidates);

  if (routing.outcome === "denied") {
    return {
      outcome: "denied",
      text: routing.reason ?? "当前身份没有可用的能力",
      messages: [],
      actionId: null,
      routing,
      stopReason: null,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
  if (routing.outcome === "ambiguous") {
    return {
      outcome: "clarification",
      text: routing.question ?? "请说明是哪个项目或店铺的业务",
      messages: [],
      actionId: null,
      routing,
      stopReason: null,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const byName = new Map<string, CandidateTool>();
  const tools: ToolDefinition[] = [];
  for (const candidate of routing.matched) {
    if (byName.has(candidate.toolId)) continue;
    byName.set(candidate.toolId, candidate);
    tools.push({
      name: candidate.toolId,
      description: `${candidate.intent}。反例：${candidate.counterexample}`,
      parameters: candidate.parameters,
    });
  }

  const caller = { tenantId: request.tenantId, userId: request.userId, roles: request.roles };
  let pendingActionId: string | null = null;
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM },
    ...(request.history ?? []),
    { role: "user", content: request.intent },
  ];

  const loop = await runLoop({
    config: deps.model,
    messages,
    tools,
    execute: async (call) => {
      const candidate = byName.get(call.name);
      if (!candidate) return { content: JSON.stringify({ error: "unknown_tool", name: call.name }) };

      const opKey =
        candidate.effect === "write" ? `${candidate.toolId}:${contentHash(call.arguments).slice(0, 16)}` : undefined;

      const decision = prepareCall(
        deps.gate,
        caller,
        {
          projectId: candidate.projectId,
          environmentId: candidate.environmentId,
          bindingId: candidate.bindingId,
          toolId: candidate.toolId,
          args: call.arguments,
          ...(opKey ? { opKey } : {}),
        },
        { requireApproval: false },
      );
      if (!decision.ok) {
        deps.observer?.onRead({ toolId: candidate.toolId, args: call.arguments, ok: false, code: decision.code });
        return { content: JSON.stringify({ blocked: true, stage: decision.stage, code: decision.code, detail: decision.detail }) };
      }

      if (candidate.effect === "write") {
        if (!opKey) return { content: JSON.stringify({ blocked: true, code: "op_key_required" }) };
        try {
          const proposed = deps.actions.propose(caller, {
            projectId: candidate.projectId,
            environmentId: candidate.environmentId,
            toolId: candidate.toolId,
            args: call.arguments,
            opKey,
          });
          if (!proposed.ok) {
            deps.observer?.onAction({ actionId: "-", toolId: candidate.toolId, status: "rejected" });
            return { content: JSON.stringify({ blocked: true, stage: proposed.decision.stage, code: proposed.decision.code }) };
          }
          pendingActionId = proposed.action.id;
          deps.observer?.onAction({ actionId: proposed.action.id, toolId: candidate.toolId, status: "awaiting_approval" });
          return {
            content: JSON.stringify({
              status: "awaiting_approval",
              action_id: proposed.action.id,
              message: "已创建待确认动作，用户在界面确认后才会提交",
            }),
          };
        } catch (failure) {
          return { content: JSON.stringify({ blocked: true, code: "action_conflict", detail: failure instanceof Error ? failure.message : String(failure) }) };
        }
      }

      const result = await executeCall(deps.gate, caller, decision.call);
      deps.observer?.onRead({ toolId: candidate.toolId, args: call.arguments, ok: result.ok, ...(result.ok ? {} : { code: result.code }) });
      if (!result.ok) return { content: JSON.stringify({ error: result.code, detail: result.detail }) };
      const body = JSON.stringify(result.body);
      return { content: body.length > 4_000 ? `${body.slice(0, 4_000)}…` : body };
    },
  });

  const text =
    pendingActionId !== null
      ? loop.finalText ?? "该操作需要你在界面上确认后才会提交。"
      : loop.finalText ?? (loop.error ? `处理失败：${loop.error}` : "没有生成回复");

  const outcome: AgentOutcome =
    pendingActionId !== null ? "approval_required" : loop.stopReason === "completed" ? "answered" : "failed";

  return {
    outcome,
    text,
    messages: loop.messages,
    actionId: pendingActionId,
    routing,
    stopReason: loop.stopReason,
    usage: loop.usage,
  };
}
