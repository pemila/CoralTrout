/**
 * 事件采集与脱敏。
 *
 * 事件是审计与实验断言的材料，不是调试转储：凭据、token、密码类字段一律不进事件，
 * 长文本截断。模型与用户可见的事件共用同一套脱敏规则，避免「界面上没有、日志里有」。
 */

const SENSITIVE = /token|secret|password|passwd|authorization|credential|api[-_]?key|cookie/i;
const MAX_STRING = 200;
const MAX_DEPTH = 6;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[truncated]";
  if (typeof value === "string") return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE.test(key) ? "[redacted]" : redact(item, depth + 1);
  }
  return out;
}

export type GateEventType = "proposal" | "gate_decision" | "dispatch" | "result";

export interface GateEvent {
  type: GateEventType;
  at: string;
  projectId: string | null;
  bindingId: string | null;
  toolId: string;
  stage: string | null;
  outcome: "allowed" | "denied" | "succeeded" | "failed";
  code: string | null;
  durationMs: number | null;
  detail: Record<string, unknown> | null;
}

export class EventLog {
  private readonly events: GateEvent[] = [];

  emit(event: Omit<GateEvent, "at" | "detail"> & { detail?: Record<string, unknown> | null }): void {
    this.events.push({
      ...event,
      at: new Date().toISOString(),
      detail: event.detail ? (redact(event.detail) as Record<string, unknown>) : null,
    });
  }

  list(): GateEvent[] {
    return [...this.events];
  }

  clear(): void {
    this.events.length = 0;
  }
}
