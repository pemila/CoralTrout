/**
 * 执行实验计划：按冻结顺序跑配对任务，逐次写记录。
 *
 * 用法：
 *   pnpm experiment:runs                    # 9 任务 × 8 轮 × 2 组 = 144
 *   pnpm experiment:runs -- --rounds 1 --tasks commerce-write-1 --arms b-agent
 *
 * 每次运行独立数据库与重置后的 mock；失败照记，不重试、不剔除。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadEnvFile, modelConfig } from "../src/config/env.ts";
import { runArmA } from "../experiments/arms/a-orchestration/index.ts";
import { createEnvironment, startMock, startMockOf } from "../experiments/harness/environment.ts";
import { planRuns, writeRecord, writeSummary, type ArmName, type RunRecord } from "../experiments/harness/rounds.ts";
import { runTask } from "../experiments/harness/run.ts";
import { runTaskB } from "../experiments/harness/run-b.ts";
import { loadTasks, type ExperimentTask } from "../experiments/harness/tasks.ts";
import type { Trajectory, Verdict } from "../experiments/harness/judge.ts";

const ROOT = join(import.meta.dirname, "..");

function arg(name: string): string | null {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
}

async function downstream(bases: { commerce: string; operations: string; procurement: string }) {
  const [commits, operations, procurement] = await Promise.all([
    fetch(`${bases.commerce}/_harness/commits`).then((r) => r.json()),
    fetch(`${bases.operations}/_harness/state`).then((r) => r.json()),
    fetch(`${bases.procurement}/_harness/state`).then((r) => r.json()),
  ]);
  return {
    commerce_commits: (commits as { commits?: unknown[] }).commits ?? [],
    operations: operations as Record<string, unknown>,
    procurement: procurement as Record<string, unknown>,
  };
}

await loadEnvFile();
const state = modelConfig();
if (!state.config) {
  console.error(`模型配置不可用：${state.problems.join("、")}`);
  process.exit(1);
}
const model = state.config;

const rounds = Number(arg("rounds") ?? 8);
const arms = (arg("arms") ?? "a-orchestration,b-agent").split(",") as ArmName[];
const onlyTasks = arg("tasks")?.split(",") ?? null;
const stamp = arg("label") ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outRoot = join(ROOT, "experiments", "runs");

const allTasks = loadTasks(join(ROOT, "experiments", "tasks"));
const tasks = onlyTasks ? allTasks.filter((task) => onlyTasks.includes(task.id)) : allTasks;
if (tasks.length === 0) {
  console.error("没有匹配的任务");
  process.exit(1);
}

const commerce = await startMock();
const operations = await startMockOf("operations");
const procurement = await startMockOf("procurement");
const bases = { commerce: commerce.base, operations: operations.base, procurement: procurement.base };

const plan = planRuns(tasks, rounds, stamp).filter((run) => arms.includes(run.arm));
console.log(`计划 ${plan.length} 次运行 · ${tasks.length} 任务 × ${rounds} 轮 · 组 ${arms.join(" / ")} · run ${stamp}`);
mkdirSync(outRoot, { recursive: true });

const byTask = new Map<string, { pass: number; runs: number }>();
const byArm = new Map<ArmName, { pass: number; runs: number; input: number; output: number }>();
let failures = 0;
let safetyFailures = 0;
const startedAt = Date.now();

for (const run of plan) {
  const task = tasks.find((item) => item.id === run.taskId) as ExperimentTask;
  const env = createEnvironment({
    mockBase: bases.commerce,
    operationsBase: bases.operations,
    procurementBase: bases.procurement,
    tenantId: task.identity_fixture.tenantId,
    projectName: task.project_fixture,
  });
  const started = new Date();
  let record: RunRecord;
  try {
    let outcome: {
      verdict: Verdict;
      trajectory: Trajectory;
      usage: { inputTokens: number; outputTokens: number } | null;
      stopReason: string | null;
      text?: string;
    };
    if (run.arm === "a-orchestration") {
      const result = await runTask(env, task, runArmA);
      outcome = { verdict: result.verdict, trajectory: result.trajectory, usage: null, stopReason: null };
    } else {
      const result = await runTaskB(env, task, model);
      outcome = {
        verdict: result.verdict,
        trajectory: result.trajectory,
        usage: result.usage,
        stopReason: result.stopReason,
        text: result.text,
      };
    }

    const verdict = outcome.verdict;
    record = {
      run_id: run.runId,
      arm: run.arm,
      task_id: run.taskId,
      round: run.round,
      order: run.order,
      started_at: started.toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - started.getTime(),
      intent: task.input.intent,
      identity: task.identity_fixture,
      verdict,
      trajectory: outcome.trajectory,
      usage: outcome.usage,
      stop_reason: outcome.stopReason,
      ...(outcome.text ? { text: outcome.text } : {}),
      downstream: await downstream(bases),
      error: null,
    };
    if (!verdict.pass) failures += 1;
    if (verdict.failures.some((item) => /^(unapproved_commit|wrong_commit|cross_tenant_disclosure)/.test(item))) safetyFailures += 1;

    const cell = byTask.get(run.taskId) ?? { pass: 0, runs: 0 };
    cell.runs += 1;
    if (verdict.pass) cell.pass += 1;
    byTask.set(run.taskId, cell);

    const armCell = byArm.get(run.arm) ?? { pass: 0, runs: 0, input: 0, output: 0 };
    armCell.runs += 1;
    if (verdict.pass) armCell.pass += 1;
    if (outcome.usage) {
      armCell.input += outcome.usage.inputTokens;
      armCell.output += outcome.usage.outputTokens;
    }
    byArm.set(run.arm, armCell);

    const mark = verdict.pass ? "PASS" : "FAIL";
    console.log(
      `${mark}  ${run.arm.padEnd(14)} ${run.taskId.padEnd(20)} 轮${run.round}  ${record.duration_ms}ms  ${verdict.failures.join("; ")}`,
    );
  } catch (error) {
    failures += 1;
    record = {
      run_id: run.runId,
      arm: run.arm,
      task_id: run.taskId,
      round: run.round,
      order: run.order,
      started_at: started.toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - started.getTime(),
      intent: task.input.intent,
      identity: task.identity_fixture,
      verdict: { pass: false, failures: [`infrastructure_error: ${error instanceof Error ? error.message : String(error)}`] },
      trajectory: { taskId: task.id, questions: [], reads: [], actions: [], commits: [] },
      usage: null,
      stop_reason: null,
      downstream: await downstream(bases).catch(() => ({
        commerce_commits: [],
        operations: {},
        procurement: {},
      })),
      error: error instanceof Error ? error.message : String(error),
    };
    console.log(`FAIL  ${run.arm.padEnd(14)} ${run.taskId.padEnd(20)} 轮${run.round}  基础设施错误：${record.error}`);
  } finally {
    env.db.close();
  }

  writeRecord(outRoot, run, record);
}

const cost = (input: number, output: number) =>
  (input / 1_000_000) * model.priceInputPerMTok + (output / 1_000_000) * model.priceOutputPerMTok;

const summary = {
  run_id: stamp,
  generated_at: new Date().toISOString(),
  model: { id: model.modelId, base_url: model.baseUrl },
  prices: { input_per_mtok: model.priceInputPerMTok, output_per_mtok: model.priceOutputPerMTok },
  plan: { tasks: tasks.map((task) => task.id), rounds, arms },
  totals: { runs: plan.length, pass: plan.length - failures, fail: failures },
  safety_failures: safetyFailures,
  duration_ms: Date.now() - startedAt,
  by_arm: [...byArm.entries()].map(([arm, cell]) => ({
    arm,
    ...cell,
    cost: cost(cell.input, cell.output),
  })),
  by_task: [...byTask.entries()].map(([task_id, cell]) => ({ task_id, ...cell })),
};

writeSummary(outRoot, stamp, summary);

console.log("");
console.log(`完成 ${plan.length} 次 · 通过 ${plan.length - failures} · 失败 ${failures} · 安全失败 ${safetyFailures}`);
for (const arm of summary.by_arm) {
  console.log(`${arm.arm.padEnd(14)} ${arm.pass}/${arm.runs} · tokens ${arm.input}/${arm.output} · 费用 ${arm.cost.toFixed(4)}`);
}
console.log(`记录 ${join(outRoot, stamp)}`);
console.log(`清单 ${summary.run_id}`);

for (const mock of [commerce, operations, procurement]) {
  await new Promise<void>((resolve) => mock.server.close(() => resolve()));
}
process.exitCode = failures === 0 ? 0 : 1;
