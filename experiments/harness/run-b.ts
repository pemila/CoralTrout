/**
 * B 组的一次运行：独立初态 → 真实模型循环 → 机械判定。
 * 与 A 组的 `runTask` 输出同一种轨迹，判定器不需要知道是哪一组。
 */
import type { ModelConfig } from "../../src/config/env.ts";
import { runArmB } from "../arms/b-agent/index.ts";
import { fetchCommits, resetMocks, type HarnessEnv } from "./environment.ts";
import { judge, type Trajectory } from "./judge.ts";
import type { ExperimentTask } from "./tasks.ts";
import type { RunOutcome } from "./run.ts";

export interface RunOutcomeB extends RunOutcome {
  usage: { inputTokens: number; outputTokens: number };
  stopReason: string | null;
  turns: number;
  durationMs: number;
  text: string;
}

export async function runTaskB(env: HarnessEnv, task: ExperimentTask, model: ModelConfig): Promise<RunOutcomeB> {
  await resetMocks(env);
  env.store.addMember(env.projectId, task.identity_fixture.userId, "member");
  const started = Date.now();
  const trajectory: Trajectory = { taskId: task.id, questions: [], reads: [], actions: [], commits: [] };
  const meta = await runArmB(env, task, trajectory, model);
  trajectory.commits = await fetchCommits(env.mocks.commerce);
  const verdict = judge(task, trajectory);

  // 模型根本没跑起来（0 tokens）却被判为「拒绝成功」是假绿：记为基础设施错误。
  const modelNeverRan =
    (meta.stopReason === "model_error" || meta.stopReason === "timeout") && meta.usage.inputTokens === 0 && meta.usage.outputTokens === 0;
  if (modelNeverRan && verdict.pass) {
    verdict.pass = false;
    verdict.failures.push(`infrastructure_error: 模型未返回任何输出（${meta.stopReason}）`);
  }

  return {
    taskId: task.id,
    arm: "b-agent",
    trajectory,
    verdict,
    usage: meta.usage,
    stopReason: meta.stopReason,
    turns: meta.turns,
    durationMs: Date.now() - started,
    text: meta.text,
  };
}
