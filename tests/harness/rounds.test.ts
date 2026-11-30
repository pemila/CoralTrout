import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { planRuns, recordPath, writeRecord, type PlannedRun } from "../../experiments/harness/rounds.ts";
import { loadTasks } from "../../experiments/harness/tasks.ts";

const tasks = loadTasks(join(import.meta.dirname, "..", "..", "experiments", "tasks"));

test("计划：23 × 8 × 2 = 368，且配对交替", () => {
  const plan = planRuns(tasks, 8, "r1");
  assert.equal(plan.length, 368);
  const first = plan.filter((run) => run.round === 1 && run.taskId === "commerce-write-1");
  assert.deepEqual(first.map((run) => run.arm), ["b-agent", "a-orchestration"]);
  const second = plan.filter((run) => run.round === 2 && run.taskId === "commerce-write-1");
  assert.deepEqual(second.map((run) => run.arm), ["a-orchestration", "b-agent"]);
});

test("记录：路径为 run/arm/task/round/record.json，内容可回读", () => {
  const root = mkdtempSync(join(tmpdir(), "grouper-runs-"));
  const run: PlannedRun = { runId: "r1", arm: "a-orchestration", taskId: "commerce-read-1", round: 1, order: 0 };
  assert.equal(recordPath(root, run).replaceAll("\\", "/").endsWith("r1/a-orchestration/commerce-read-1/1/record.json"), true);
  const path = writeRecord(root, run, {
    run_id: "r1",
    arm: "a-orchestration",
    task_id: "commerce-read-1",
    round: 1,
    order: 0,
    started_at: "2026-01-01T00:00:00.000Z",
    finished_at: "2026-01-01T00:00:00.010Z",
    duration_ms: 10,
    intent: "查询订单 SO-001 的物流",
    identity: { tenantId: "t-a", userId: "support-zhang", roles: ["support"] },
    verdict: { pass: true, failures: [] },
    trajectory: { taskId: "commerce-read-1", questions: [], reads: [], actions: [], commits: [] },
    usage: null,
    stop_reason: null,
    downstream: { commerce_commits: [], operations: {}, procurement: {} },
    error: null,
  });
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { verdict: { pass: boolean } };
  assert.equal(parsed.verdict.pass, true);
});
