/**
 * 任务记忆：一个业务目标的已核实状态。
 *
 * 三条约定：
 * - 记忆跟着任务走，不跟着会话走；同一会话里的两笔任务互不覆盖；
 * - 只保存「目标、已核实对象、用户条件、待补字段、关键结果、执行范围」，
 *   易变数据（业务状态、报价、可选时段）不落缓存，需要时重查；
 * - 修订号由存储层维护，这里是纯数据与纯函数，不发请求、不写库。
 */
import type { ActionRecord } from "../execution/actions.ts";
import type { BusinessObjectRef, DomainObjectSpec } from "../contracts/domain-package.ts";
import { extractObjectReference } from "../routing/catalog.ts";
import type { Task } from "./store.ts";

/** 业务对象由业务域声明（kind / label / ID 形态），控制平面只透传。 */
export type BusinessObject = BusinessObjectRef;

export interface TaskCondition {
  key: string;
  value: unknown;
  /** 用户原话片段，用于回显与争议排查 */
  sourceText: string;
  origin: "user" | "parsed";
  at: string;
}

export interface PendingField {
  /** 记忆里的字段名，例如 slot_id */
  key: string;
  /** 该字段由哪个工具承接；未知时为空 */
  toolId: string | null;
  /** 工具入参里的属性名 */
  property: string;
  schema: Record<string, unknown>;
  question: string;
  constraints: string[];
}

export interface TaskEvidence {
  toolId: string;
  summary: string;
  source: "tool" | "user";
  at: string;
}

export interface ExecutionScope {
  projectId: string;
  environmentId: string;
  bindingId: string;
  releaseId: string;
}

export interface TaskMemoryState {
  goal: string;
  businessObject: BusinessObject | null;
  conditions: TaskCondition[];
  pendingField: PendingField | null;
  evidence: TaskEvidence[];
  scope: ExecutionScope | null;
  revision: number;
  /** 1 = 从没有记忆的老任务回填而来 */
  derived: boolean;
  /** 回填时缺对象或条件，续办前要先向用户确认 */
  needsConfirmation: boolean;
}

export interface TaskMemoryRecord extends TaskMemoryState {
  taskId: string;
  updatedAt: string;
}

export interface ConditionUpdate {
  key: string;
  value: unknown;
  sourceText: string;
  origin: "user" | "parsed";
}

const MAX_CONDITIONS = 12;
const MAX_EVIDENCE = 8;
const MAX_EVIDENCE_CHARS = 240;
const BRIEF_LIMIT = 2_600;

export function newMemory(goal: string, at: string): TaskMemoryState {
  return {
    goal,
    businessObject: null,
    conditions: [],
    pendingField: null,
    evidence: [],
    scope: null,
    revision: 1,
    derived: false,
    needsConfirmation: false,
  };
}

/** 同名字段后写覆盖；用户改口不会留下两个互相矛盾的日期。 */
export function mergeConditions(existing: TaskCondition[], updates: ConditionUpdate[], at: string): TaskCondition[] {
  const merged = existing.map((condition) => ({ ...condition }));
  for (const update of updates) {
    const next: TaskCondition = {
      key: update.key,
      value: update.value,
      sourceText: update.sourceText.slice(0, 200),
      origin: update.origin,
      at,
    };
    const index = merged.findIndex((condition) => condition.key === update.key);
    if (index >= 0) merged[index] = next;
    else merged.push(next);
  }
  return merged.slice(-MAX_CONDITIONS);
}

export function appendEvidence(existing: TaskEvidence[], next: TaskEvidence[], limit = MAX_EVIDENCE): TaskEvidence[] {
  const merged = [...existing, ...next.map((item) => ({ ...item, summary: item.summary.slice(0, MAX_EVIDENCE_CHARS) }))];
  return merged.slice(-limit);
}

/**
 * 任务简报：只装当前任务需要的字段与证据，总长度受控。
 * `labels` 是业务域声明的对象名称（按 kind），老任务没有 label 时用它补齐。
 */
export function buildTaskBrief(memory: TaskMemoryState, labels: Map<string, string> = new Map(), limit = BRIEF_LIMIT): string {
  const lines: string[] = [`当前任务：${memory.goal}`];
  if (memory.businessObject) {
    const label = memory.businessObject.label ?? labels.get(memory.businessObject.kind);
    lines.push(`已核实业务对象：${label ? `${label} ${memory.businessObject.id}` : objectLabel(memory.businessObject)}`);
  } else if (memory.needsConfirmation) {
    lines.push("业务对象尚未核实：续办前必须先向用户确认对象的标识");
  }
  if (memory.conditions.length > 0) {
    const text = memory.conditions
      .map((condition) => `${condition.key}=${formatValue(condition.value)}（用户原话「${condition.sourceText}」）`)
      .join("；");
    lines.push(`已知条件：${text}`);
  }
  if (memory.pendingField) {
    const constraint = memory.pendingField.constraints.join("；");
    lines.push(
      `等待补充：${memory.pendingField.key}${constraint ? `（${constraint}）` : ""}；上轮问题：${memory.pendingField.question}`,
    );
  }
  if (memory.evidence.length > 0) {
    lines.push("最近查询结果：");
    for (const item of memory.evidence) lines.push(`- ${item.toolId}：${item.summary.slice(0, MAX_EVIDENCE_CHARS)}`);
  }
  lines.push("下游业务数据需要本轮重新查询，不要沿用简报里的旧结果。");
  const brief = lines.join("\n");
  return brief.length > limit ? `${brief.slice(0, limit)}…` : brief;
}

export function objectLabel(object: BusinessObject): string {
  return `${object.label ?? object.kind} ${object.id}`;
}

/** 一个域可以声明多个业务对象：按声明顺序找出入参里真实存在的那个。 */
export function businessObjectOfParamsAny(params: Record<string, unknown>, specs: DomainObjectSpec[]): BusinessObject | null {
  for (const spec of specs) {
    const found = businessObjectOfParams(params, spec);
    if (found) return found;
  }
  return null;
}

/** 按业务域声明从工具入参核实业务对象；没有声明就返回 null，不猜字段名。 */
export function businessObjectOfParams(params: Record<string, unknown>, spec: DomainObjectSpec | null): BusinessObject | null {
  if (!spec) return null;
  for (const param of spec.id_params) {
    const value = params[param];
    if (typeof value !== "string" || !value) continue;
    const id = spec.normalize === "lower" ? value.toLowerCase() : spec.normalize === "none" ? value : value.toUpperCase();
    return { kind: spec.kind, id, label: spec.label };
  }
  return null;
}

export function scopeOfAction(action: ActionRecord): ExecutionScope {
  return {
    projectId: action.projectId,
    environmentId: action.environmentId,
    bindingId: action.bindingId,
    releaseId: action.releaseId,
  };
}

/**
 * 老任务回填：没有记忆行时，用任务文本与动作记录重建最小状态。
 * 推不出的业务对象保留为空并标记待确认，绝不猜测。
 */
export function deriveMemoryFromTask(input: {
  task: Task;
  action: ActionRecord | null;
  at: string;
  objectSpecs?: DomainObjectSpec[];
}): TaskMemoryState {
  const memory = newMemory(input.task.intent, input.at);
  const specs = input.objectSpecs ?? [];
  const fromAction = input.action ? businessObjectOfParamsAny(input.action.params, specs) : null;
  memory.businessObject = fromAction ?? (specs.length > 0 ? extractObjectReference(input.task.intent, specs) : null);
  memory.scope = input.action ? scopeOfAction(input.action) : null;
  memory.derived = true;
  memory.needsConfirmation = memory.businessObject === null;
  return memory;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value) ?? String(value);
}
