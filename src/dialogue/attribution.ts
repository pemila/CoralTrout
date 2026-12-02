/**
 * 消息归属：一条消息属于哪笔业务任务。
 *
 * 三层判定，前一层有结论就不再往下走：
 *   1. 结构判定：回复目标、澄清选项；
 *   2. 确定性规则：业务对象、待补字段、确认语、进展查询、动作词；
 *   3. 模型分类：只给当前消息与候选的任务摘要，结果是**提议**，由这里复核。
 *
 * 分类结果没有执行权限；候选越界、阶段不符、输出坏掉，一律降级为提问。
 */
import type { ModelConfig } from "../config/env.ts";
import type { DomainActionSpec, DomainObjectSpec } from "../contracts/domain-package.ts";
import type { ActionRecord } from "../execution/actions.ts";
import { complete } from "../model/client.ts";
import { extractObjectReference } from "../routing/catalog.ts";
import { objectLabel, type BusinessObject, type TaskMemoryRecord } from "./memory.ts";
import type { Task, TaskStage } from "./store.ts";

export type AttributionDecisionType = "continue" | "new" | "status" | "ask";

export type AttributionSource =
  | "explicit"
  | "option"
  | "field"
  | "condition"
  | "confirm"
  | "status"
  | "object"
  | "default"
  | "model"
  | "fallback";

export interface TaskCandidateInfo {
  taskId: string;
  stage: TaskStage;
  intent: string;
  businessObject: BusinessObject | null;
  pendingFieldKey: string | null;
  pendingFieldQuestion: string | null;
  actionId: string | null;
  updatedAt: string;
  label: string;
}

export interface ConditionChange {
  key: string;
  value: string;
  sourceText: string;
}

export interface AttributionDecision {
  decision: AttributionDecisionType;
  taskId: string | null;
  source: AttributionSource;
  reason: string;
  condition: ConditionChange | null;
  /** ask 时的候选任务，按最近更新排序 */
  candidates: string[];
}

export interface AttributionInput {
  text: string;
  /** 来自任务卡片或界面的显式回复目标 */
  replyToTaskId?: string | null;
  /** 正在回答的澄清轮次及其候选 */
  clarification?: { candidates: string[]; originalText?: string } | null;
  tasks: TaskCandidateInfo[];
  /** 当前身份可用业务域声明的词表；缺省时不按动作词/对象识别，交给模型或提问 */
  vocabulary?: AttributionVocabulary;
  model?: ModelConfig | null;
  /** 便于测试替换分类调用 */
  classify?: (input: { text: string; tasks: TaskCandidateInfo[] }) => Promise<ModelAttribution | null>;
}

export interface ModelAttribution {
  decision: AttributionDecisionType;
  taskId: string | null;
  span: string;
  field: string | null;
  value: string | null;
}

/** 测试与模型替身用这个标记识别「这是一次归属分类」。 */
export const ATTRIBUTION_MARKER = "任务归属判定器";

const CONTINUATION_STAGES: TaskStage[] = ["idle", "clarify", "approval"];

const CONFIRM = /确认提交|确认|同意|可以|行吧|就它|就这个|好的|没问题/;
const STATUS = /成功了吗|提交成功|刚才|已经提交|结果呢|进展|进度|到哪了|处理完了吗|好了吗/;
/** 明确要求「再做一次」的措辞：命中时优先于进展查询。 */
const REQUEST = /把|再改|改成|改到|退掉|重新|换成/;

/**
 * 归属判定用到的词表全部来自业务域声明，控制平面不内置任何具体域的说法。
 * - actions：判断「这句话说的是哪一类动作」，用来看是不是另一项独立请求；
 * - objects：从用户话里识别业务对象引用。
 */
export interface AttributionVocabulary {
  actions: DomainActionSpec[];
  objects: DomainObjectSpec[];
}

const EMPTY_VOCABULARY: AttributionVocabulary = { actions: [], objects: [] };

export function isContinuable(stage: TaskStage): boolean {
  return CONTINUATION_STAGES.includes(stage);
}

export function candidateInfoOf(task: Task, memory: TaskMemoryRecord | null): TaskCandidateInfo {
  const businessObject = memory?.businessObject ?? null;
  const label = businessObject ? objectLabel(businessObject) : task.intent.slice(0, 24);
  return {
    taskId: task.id,
    stage: task.stage,
    intent: task.intent,
    businessObject,
    pendingFieldKey: memory?.pendingField?.key ?? null,
    pendingFieldQuestion: memory?.pendingField?.question ?? null,
    actionId: task.actionId,
    updatedAt: task.updatedAt,
    label: `${label}（${stageLabel(task.stage)}）`,
  };
}

function stageLabel(stage: TaskStage): string {
  const labels: Record<TaskStage, string> = {
    idle: "准备中",
    clarify: "等你补充",
    approval: "等你确认",
    executing: "正在执行",
    unknown: "结果待核对",
    completed: "已完成",
    declined: "已拒绝",
    cancelled: "已取消",
    blocked: "已阻止",
    failed: "未完成",
    expired: "已过期",
  };
  return labels[stage];
}

function keywordsOf(text: string, vocabulary: AttributionVocabulary): Set<string> {
  const found = new Set<string>();
  for (const action of vocabulary.actions) {
    if (action.keywords.some((keyword) => keyword.length > 0 && text.includes(keyword))) found.add(action.key);
  }
  return found;
}

function overlap(left: Set<string>, right: Set<string>): boolean {
  for (const item of left) if (right.has(item)) return true;
  return false;
}

/** 短回复里的取值：「那周六呢？」→「周六」。 */
function replyValue(text: string): string {
  return text
    .replace(/[?？!！。.,，~～\s]+$/u, "")
    .replace(/(呢|吗|吧|啊|呀|哦)$/u, "")
    .replace(/^(那就|那)/u, "")
    .trim();
}

export async function resolveTaskForMessage(input: AttributionInput): Promise<AttributionDecision> {
  const text = input.text.trim();
  const vocabulary = input.vocabulary ?? EMPTY_VOCABULARY;
  const tasks = [...input.tasks];
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  const ask = (reason: string, candidates: string[], source: AttributionSource = "fallback"): AttributionDecision => ({
    decision: "ask",
    taskId: null,
    source,
    reason,
    condition: null,
    candidates,
  });

  // ── 第一层：结构判定 ───────────────────────────────────────
  if (input.clarification) {
    const candidates = input.clarification.candidates.filter((id) => byId.has(id));
    const selected = input.replyToTaskId ?? (candidates.length === 1 ? (candidates[0] as string) : null);
    if (!selected) return ask("有多笔任务都能接上这条消息，请先选择要处理哪一笔", candidates, "option");
    if (!candidates.includes(selected)) return ask("选择的任务不在这次澄清的候选里，请重新选择", candidates, "fallback");
    // 选择回复只是任务标识，条件仍从引起歧义的那句话里取。
    return decideForExplicit(byId.get(selected) as TaskCandidateInfo, input.clarification.originalText ?? text, "option", vocabulary);
  }

  if (input.replyToTaskId) {
    const task = byId.get(input.replyToTaskId);
    if (!task) return ask("找不到这条消息指向的任务，请重新选择", tasks.map((item) => item.taskId), "fallback");
    return decideForExplicit(task, text, "explicit", vocabulary);
  }

  // ── 第二层：确定性规则 ─────────────────────────────────────
  if (tasks.length === 0) {
    return { decision: "new", taskId: null, source: "default", reason: "会话里没有可以续办的任务", condition: null, candidates: [] };
  }

  const mentioned = extractObjectReference(text, vocabulary.objects);
  if (mentioned) {
    const objectId = normalizeObject(mentioned.id);
    const matched = tasks.filter((task) => task.businessObject && normalizeObject(task.businessObject.id) === objectId);
    if (matched.length === 1) {
      const task = matched[0] as TaskCandidateInfo;
      if (isContinuable(task.stage)) return decideContinue(task, text, "object", vocabulary);
      return decideForExplicit(task, text, "explicit", vocabulary);
    }
    if (matched.length > 1) return ask("这段消息符合多笔任务，请说明要处理哪一笔", matched.map((task) => task.taskId), "object");
    return { decision: "new", taskId: null, source: "object", reason: "消息里的业务对象不属于已有任务", condition: null, candidates: [] };
  }

  const continuable = tasks.filter((task) => isContinuable(task.stage));
  const messageKeywords = keywordsOf(text, vocabulary);

  if (CONFIRM.test(text)) {
    const pending = continuable.filter((task) => task.stage === "approval");
    if (pending.length === 1) {
      const task = pending[0] as TaskCandidateInfo;
      return { decision: "continue", taskId: task.taskId, source: "confirm", reason: "用户在确认待确认的动作", condition: null, candidates: [task.taskId] };
    }
    if (pending.length > 1) return ask("有多笔待确认的动作，请说明要确认哪一笔", pending.map((task) => task.taskId), "confirm");
  }

  if (STATUS.test(text)) {
    if (tasks.length === 1) {
      const task = tasks[0] as TaskCandidateInfo;
      return { decision: "status", taskId: task.taskId, source: "status", reason: "用户在查询这笔任务的进展", condition: null, candidates: [task.taskId] };
    }
    return ask("有多笔任务，请说明要查哪一笔的进展", tasks.map((task) => task.taskId), "status");
  }

  const awaiting = continuable.filter((task) => task.pendingFieldKey !== null);
  if (awaiting.length === 1 && looksLikeFieldValue(text, vocabulary)) {
    const task = awaiting[0] as TaskCandidateInfo;
    return {
      decision: "continue",
      taskId: task.taskId,
      source: "field",
      reason: `用户在补充字段 ${task.pendingFieldKey ?? ""}`,
      condition: { key: task.pendingFieldKey as string, value: replyValue(text), sourceText: text },
      candidates: [task.taskId],
    };
  }
  if (awaiting.length > 1 && looksLikeFieldValue(text, vocabulary)) {
    return ask("有多笔任务都在等这个信息，请说明是哪一笔", awaiting.map((task) => task.taskId), "field");
  }

  if (messageKeywords.size > 0) {
    const related = continuable.filter((task) => overlap(keywordsOf(task.intent, vocabulary), messageKeywords));
    if (related.length === 1) return decideContinue(related[0] as TaskCandidateInfo, text, "condition", vocabulary);
    if (related.length > 1) return ask("有多笔任务都和这段消息有关，请说明要处理哪一笔", related.map((task) => task.taskId), "condition");
    if (continuable.length > 0) {
      return { decision: "new", taskId: null, source: "object", reason: "这是同一会话里的另一项独立请求", condition: null, candidates: [] };
    }
  }

  if (continuable.length === 1) {
    const task = continuable[0] as TaskCandidateInfo;
    return decideContinue(task, text, "condition", vocabulary);
  }

  // ── 第三层：模型分类 ───────────────────────────────────────
  const classify = input.classify ?? (input.model ? (payload: { text: string; tasks: TaskCandidateInfo[] }) => classifyWithModel(input.model as ModelConfig, payload) : null);
  if (classify) {
    let proposed: ModelAttribution | null = null;
    try {
      proposed = await classify({ text, tasks });
    } catch {
      proposed = null;
    }
    if (proposed) {
      const checked = checkModelDecision(proposed, byId, text);
      if (checked) return checked;
    }
  }

  return ask("不能确定这条消息属于哪一笔任务，请选择或补充一句说明", tasks.map((task) => task.taskId), "fallback");
}

function decideForExplicit(
  task: TaskCandidateInfo,
  text: string,
  source: AttributionSource,
  vocabulary: AttributionVocabulary,
): AttributionDecision {
  if (isContinuable(task.stage)) return decideContinue(task, text, source, vocabulary);
  // 已完结的任务上再提一次变更：先看是不是明确要求再做一次。
  if (REQUEST.test(text)) {
    return { decision: "new", taskId: null, source: "object", reason: "在已完结的任务上发起一次新的变更", condition: null, candidates: [] };
  }
  if (STATUS.test(text)) {
    return { decision: "status", taskId: task.taskId, source: "status", reason: "用户在查询这笔任务的进展", condition: null, candidates: [task.taskId] };
  }
  if (keywordsOf(text, vocabulary).size > 0) {
    return { decision: "new", taskId: null, source: "object", reason: "在已完结的任务上发起一次新的变更", condition: null, candidates: [] };
  }
  return { decision: "status", taskId: task.taskId, source: "status", reason: "用户引用了这笔任务，按进展回答", condition: null, candidates: [task.taskId] };
}

/**
 * 只有「像一个取值」的短回复才按待补字段处理；
 * 「顺便查一下这单能退多少」虽然不长，但它带着动作词和询问，不是字段值。
 */
function looksLikeFieldValue(text: string, vocabulary: AttributionVocabulary): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 20) return false;
  if (keywordsOf(trimmed, vocabulary).size > 0) return false;
  if (/查|多少|问|帮|麻烦|请|能不能|可不可以|怎么|为什么/u.test(trimmed)) return false;
  return true;
}

function decideContinue(
  task: TaskCandidateInfo,
  text: string,
  source: AttributionSource,
  vocabulary: AttributionVocabulary,
): AttributionDecision {
  // 已有待确认动作且状态允许修改时，把用户原话记为条件变更，由 Agent 重新查询后出新提议。
  const condition =
    task.pendingFieldKey !== null && looksLikeFieldValue(text, vocabulary)
      ? { key: task.pendingFieldKey, value: replyValue(text), sourceText: text }
      : null;
  return {
    decision: "continue",
    taskId: task.taskId,
    source,
    reason: task.pendingFieldKey ? `延续任务并补充 ${task.pendingFieldKey}` : "延续原任务",
    condition,
    candidates: [task.taskId],
  };
}

function checkModelDecision(proposed: ModelAttribution, byId: Map<string, TaskCandidateInfo>, text: string): AttributionDecision | null {
  if (!["continue", "new", "status", "ask"].includes(proposed.decision)) return null;
  if (proposed.decision === "new") {
    return { decision: "new", taskId: null, source: "model", reason: "模型判定为新目标", condition: null, candidates: [] };
  }
  if (proposed.decision === "ask") {
    return { decision: "ask", taskId: null, source: "model", reason: "模型判定需要用户澄清", condition: null, candidates: [...byId.keys()] };
  }
  if (!proposed.taskId) return null;
  const task = byId.get(proposed.taskId);
  if (!task) return null;
  if (proposed.decision === "status") {
    return { decision: "status", taskId: task.taskId, source: "model", reason: "模型判定为进展查询", condition: null, candidates: [task.taskId] };
  }
  if (!isContinuable(task.stage)) return null;
  const field = typeof proposed.field === "string" && proposed.field ? proposed.field : task.pendingFieldKey;
  const value = typeof proposed.value === "string" && proposed.value ? proposed.value : null;
  return {
    decision: "continue",
    taskId: task.taskId,
    source: "model",
    reason: "模型判定为同一目标的补充或调整",
    condition: field && value ? { key: field, value: replyValue(value), sourceText: text.slice(0, 200) } : null,
    candidates: [task.taskId],
  };
}

export async function classifyWithModel(model: ModelConfig, input: { text: string; tasks: TaskCandidateInfo[] }): Promise<ModelAttribution | null> {
  const payload = {
    message: input.text,
    candidates: input.tasks.map((task) => ({
      taskId: task.taskId,
      stage: task.stage,
      intent: task.intent,
      businessObject: task.businessObject,
      pendingField: task.pendingFieldKey,
    })),
  };
  const reply = await complete(
    model,
    [
      {
        role: "system",
        content: `${ATTRIBUTION_MARKER}。判断用户这条消息属于哪一笔候选任务，只输出一个 JSON 对象，不要解释。
字段：
- decision: "continue" | "new" | "status" | "ask"
- task_id: 候选列表里的 taskId；decision 为 new 或 ask 时填 null
- span: 消息里支持判断的原文片段，没有就填空字符串
- field: 用户在补充字段时的字段名，否则 null
- value: 该字段的取值，否则 null
规则：
- 补充或修改已有任务的条件、字段时用 continue；
- 询问已有任务的进展时用 status；
- 同一业务对象上的另一项独立请求，或另一个业务对象上的完整指令，用 new；
- 无法确定时用 ask，不要猜；
- task_id 必须是候选列表里的值。`,
      },
      { role: "user", content: JSON.stringify(payload) },
    ],
    [],
  );
  const parsed = parseJson(reply.text ?? "");
  if (!parsed) return null;
  const decision = typeof parsed["decision"] === "string" ? parsed["decision"] : "";
  if (!["continue", "new", "status", "ask"].includes(decision)) return null;
  return {
    decision: decision as AttributionDecisionType,
    taskId: typeof parsed["task_id"] === "string" ? (parsed["task_id"] as string) : null,
    span: typeof parsed["span"] === "string" ? (parsed["span"] as string) : "",
    field: typeof parsed["field"] === "string" ? (parsed["field"] as string) : null,
    value: typeof parsed["value"] === "string" ? (parsed["value"] as string) : null,
  };
}

function parseJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeObject(id: string): string {
  return id.trim().toUpperCase();
}

/** 进展回答：直接读任务与动作记录，不重发写入。 */
export function statusAnswer(input: {
  task: Task;
  action: ActionRecord | null;
  dispatches: Array<{ status: string; code: string | null }>;
}): string {
  const action = input.action;
  const lastRun = input.dispatches.at(-1);
  const tool = action?.toolId ?? "动作";
  if (!action) {
    const text = typeof input.task.result?.["text"] === "string" ? input.task.result["text"] : null;
    return `这笔任务当前状态：${stageLabel(input.task.stage)}。${text ?? ""}`.trim();
  }
  if (action.status === "unknown") {
    return `${tool} 的结果还未确认（最近一次提交${lastRun ? `：${lastRun.status}` : "未知"}）。请先点「核对原操作」，确认后再决定是否重试，不要重复提交。`;
  }
  if (action.status === "dispatching") {
    return `${tool} 已经发出，结果还没回来。请稍后刷新，或点「核对原操作」。`;
  }
  if (action.status === "succeeded") {
    return `${tool} 已经完成，提交结果已确认。`;
  }
  if (action.status === "failed") {
    return `${tool} 上一次提交失败${lastRun?.code ? `（${lastRun.code}）` : ""}，没有产生新的写入。`;
  }
  if (action.status === "awaiting_approval" || action.status === "authorized" || action.status === "proposed") {
    return `还没有提交：${tool} 的动作仍在等你确认。确认后才会提交。`;
  }
  if (action.status === "expired" || action.status === "invalidated" || action.status === "denied" || action.status === "rejected") {
    return `原动作已经失效（${action.status}），需要重新发起一次变更。`;
  }
  return `这笔任务当前状态：${stageLabel(input.task.stage)}。`;
}
