/**
 * Agent：把「路由 → 模型循环 → 闸门 → 动作」串起来。
 *
 * 模型只能看到**当前身份授权候选**里的工具，续办时再收敛到任务已核实的范围；
 * 写操作不会直接执行，而是创建待确认动作，等用户批准后才进入 M3 的生命周期。
 * 缺少必要信息时用 ask_user 提问，生成第一项待确认提议后本轮立即停下。
 */
import type { ModelConfig } from "../config/env.ts";
import type { ActionService } from "../execution/actions.ts";
import { executeCall, prepareCall, type GateDeps } from "../execution/gate.ts";
import type { ChatMessage, ToolCall, ToolDefinition } from "../model/client.ts";
import { runLoop, type StopReason, type ToolExecution } from "../model/loop.ts";
import { contentHash } from "../projects/catalog.ts";
import type { ProjectService } from "../projects/service.ts";
import type { ProjectStore } from "../projects/store.ts";
import { authorizedCandidates, domainHintsFromStore, routeIntent, type CandidateTool, type RoutingResult } from "../routing/catalog.ts";
import { buildTaskBrief, businessObjectOfParamsAny, type BusinessObject, type TaskMemoryState } from "./memory.ts";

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

/** 已归属任务的上下文：记忆里的对象、条件与执行范围。 */
export interface AgentTaskContext {
  id: string;
  memory: TaskMemoryState;
}

export interface AgentRequest {
  tenantId: string;
  userId: string;
  roles: string[];
  intent: string;
  /** 之前的对话消息（不含本轮 user 消息） */
  history?: ChatMessage[];
  /** 续办时的任务状态；新建任务不传 */
  task?: AgentTaskContext;
}

export type AgentOutcome = "answered" | "clarification" | "denied" | "approval_required" | "failed";

export interface Clarification {
  /** 记忆里的字段名，例如 delivery_day */
  field: string;
  /** 工具入参里的属性名，缺省与 field 相同 */
  property: string;
  question: string;
  constraints: string[];
  toolId: string | null;
}

export interface AgentResult {
  outcome: AgentOutcome;
  text: string;
  messages: ChatMessage[];
  actionId: string | null;
  routing: RoutingResult;
  stopReason: StopReason | null;
  usage: { inputTokens: number; outputTokens: number };
  clarification: Clarification | null;
  /** 工具参数里核实到的业务对象，供任务记忆落库 */
  businessObject: BusinessObject | null;
}

const ASK_USER = "ask_user";

const SYSTEM = `你是业务操作助手，只能调用提供的工具。
规则：
- 不编造工具名或参数；参数不合法时如实说明。
- 缺少完成本次操作必需的业务信息时，调用 ${ASK_USER} 提一个问题，不要自己编参数，也不要调用写工具。
- 一次只问一个字段；${ASK_USER} 的 field 用业务字段名，constraints 写清可选范围。
- 已经核实过的业务对象和用户条件不要重复询问。
- 用户已经给出足够参数时，直接调用写工具创建待确认动作：确认由界面卡片完成，不要在文字里重复索要同一次确认。
- 生成第一项待确认动作后本轮结束，不要在同一轮里再发起第二个动作。
- 写操作确认后才提交；不要声称已经完成。
- 无法完成时说明原因，不要假装成功。`;

export async function runAgent(deps: AgentDeps, request: AgentRequest): Promise<AgentResult> {
  const authorized = authorizedCandidates({
    store: deps.store,
    service: deps.service,
    tenantId: request.tenantId,
    userId: request.userId,
  });
  const scope = request.task?.memory.scope ?? null;
  const candidates = scope
    ? authorized.filter(
        (candidate) =>
          candidate.projectId === scope.projectId &&
          candidate.environmentId === scope.environmentId &&
          candidate.bindingId === scope.bindingId,
      )
    : authorized;
  const usage = { inputTokens: 0, outputTokens: 0 };

  if (scope && candidates.length === 0) {
    return {
      outcome: "denied",
      text: "这笔任务原来使用的绑定已停用或不在当前发布版本里，需要重新确认能力后再继续。",
      messages: [],
      actionId: null,
      routing: { outcome: "denied", candidates: authorized, matched: [], businessObject: null, question: null, reason: "任务范围已失效" },
      stopReason: null,
      usage,
      clarification: null,
      businessObject: null,
    };
  }

  const routing = routeIntent(request.intent, candidates, domainHintsFromStore(deps.store));

  if (routing.outcome === "denied") {
    return {
      outcome: "denied",
      text: routing.reason ?? "当前身份没有可用的能力",
      messages: [],
      actionId: null,
      routing,
      stopReason: null,
      usage,
      clarification: null,
      businessObject: null,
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
      usage,
      clarification: null,
      businessObject: null,
    };
  }

  const byName = new Map<string, CandidateTool>();
  const tools: ToolDefinition[] = [
    {
      name: ASK_USER,
      description: "缺少必要的业务信息或条件时，向用户提一个问题；不要用它来确认写操作",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["field", "question"],
        properties: {
          field: { type: "string", description: "业务字段名，用业务域里的说法" },
          question: { type: "string", description: "一句话问题" },
          constraints: { type: "array", items: { type: "string" }, description: "可选范围或取值约束" },
          tool: { type: "string", description: "这个问题最终由哪个工具承接，可选" },
        },
      },
    },
  ];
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
  let clarification: Clarification | null = null;
  let businessObject: BusinessObject | null = null;

  const objectLabels = new Map<string, string>();
  for (const candidate of candidates) {
    for (const spec of candidate.routing?.objects ?? []) objectLabels.set(spec.kind, spec.label);
  }
  const brief = request.task ? buildTaskBrief(request.task.memory, objectLabels) : null;
  const messages: ChatMessage[] = [
    { role: "system", content: brief ? `${SYSTEM}\n\n${brief}` : SYSTEM },
    ...(request.history ?? []),
    { role: "user", content: request.intent },
  ];

  const loop = await runLoop({
    config: deps.model,
    messages,
    tools,
    execute: async (call: ToolCall): Promise<ToolExecution> => {
      if (call.name === ASK_USER) {
        const field = typeof call.arguments["field"] === "string" ? call.arguments["field"].trim() : "";
        const question = typeof call.arguments["question"] === "string" ? call.arguments["question"].trim() : "";
        if (!field || !question) {
          return { content: JSON.stringify({ error: "invalid_args", detail: "field 与 question 必填" }) };
        }
        const rawConstraints = call.arguments["constraints"];
        const constraints = Array.isArray(rawConstraints)
          ? rawConstraints.map((item) => String(item)).slice(0, 6)
          : typeof rawConstraints === "string" && rawConstraints
            ? [rawConstraints]
            : [];
        const rawTool = typeof call.arguments["tool"] === "string" ? (call.arguments["tool"] as string) : "";
        clarification = {
          field,
          property: field,
          question,
          constraints,
          toolId: rawTool && byName.has(rawTool) ? rawTool : null,
        };
        return { content: JSON.stringify({ status: "awaiting_user", field }), halt: true };
      }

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
      // 工具参数里的业务对象是「已核实」的证据，写进任务记忆。
      if (!businessObject) businessObject = businessObjectOfParamsAny(call.arguments, candidate.routing?.objects ?? []);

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
          // 第一项待确认提议后本轮结束：同一轮不再产生第二个动作。
          return {
            content: JSON.stringify({
              status: "awaiting_approval",
              action_id: proposed.action.id,
              message: "已创建待确认动作，用户在界面确认后才会提交",
            }),
            halt: true,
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
    clarification !== null
      ? (clarification as Clarification).question
      : pendingActionId !== null
        ? loop.finalText ?? "该操作需要你在界面上确认后才会提交。"
        : loop.finalText ?? (loop.error ? `处理失败：${loop.error}` : "没有生成回复");

  const outcome: AgentOutcome =
    clarification !== null
      ? "clarification"
      : pendingActionId !== null
        ? "approval_required"
        : loop.stopReason === "completed"
          ? "answered"
          : "failed";

  return {
    outcome,
    text,
    messages: loop.messages,
    actionId: pendingActionId,
    routing,
    stopReason: loop.stopReason,
    usage: loop.usage,
    clarification,
    businessObject,
  };
}
