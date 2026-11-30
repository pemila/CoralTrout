/**
 * 运行计划与记录。
 *
 * 顺序在冻结时写死：偶数轮 A→B，奇数轮 B→A，任务之间固定字母序。
 * 记录一次运行的全部可核对证据：判定、轨迹、下游状态、usage、耗时。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Trajectory } from "./judge.ts";
import type { Verdict } from "./judge.ts";
import type { ExperimentTask } from "./tasks.ts";

export type ArmName = "a-orchestration" | "b-agent";

export interface PlannedRun {
  runId: string;
  arm: ArmName;
  taskId: string;
  round: number;
  order: number;
}

/** 配对交替：同一轮的同一任务，顺序在两个方向之间切换，抵消顺序效应。 */
export function planRuns(tasks: ExperimentTask[], rounds = 8, stamp = "run"): PlannedRun[] {
  const sorted = [...tasks].sort((a, b) => a.id.localeCompare(b.id));
  const plan: PlannedRun[] = [];
  for (let round = 1; round <= rounds; round += 1) {
    const arms: ArmName[] = round % 2 === 0 ? ["a-orchestration", "b-agent"] : ["b-agent", "a-orchestration"];
    for (const task of sorted) {
      for (const arm of arms) {
        plan.push({ runId: stamp, arm, taskId: task.id, round, order: plan.length });
      }
    }
  }
  return plan;
}

export interface DownstreamState {
  commerce_commits: unknown[];
  operations: Record<string, unknown>;
  procurement: Record<string, unknown>;
}

export interface RunRecord {
  run_id: string;
  arm: ArmName;
  task_id: string;
  round: number;
  order: number;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  intent: string;
  identity: ExperimentTask["identity_fixture"];
  verdict: Verdict;
  trajectory: Trajectory;
  usage: { inputTokens: number; outputTokens: number } | null;
  stop_reason: string | null;
  text?: string;
  downstream: DownstreamState;
  error: string | null;
}

export function recordPath(root: string, run: PlannedRun): string {
  return join(root, run.runId, run.arm, run.taskId, String(run.round), "record.json");
}

export function writeRecord(root: string, run: PlannedRun, record: RunRecord): string {
  const path = recordPath(root, run);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return path;
}

export function writeSummary(root: string, runId: string, summary: unknown): string {
  mkdirSync(join(root, runId), { recursive: true });
  const path = join(root, runId, "summary.json");
  writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return path;
}
