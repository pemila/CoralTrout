import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { join } from "node:path";
import { createEnvironment, startMock, startMockOf } from "../../experiments/harness/environment.ts";
import { runTask } from "../../experiments/harness/run.ts";
import { loadTasks, parseTask, type ExperimentTask } from "../../experiments/harness/tasks.ts";
import { runArmA } from "../../experiments/arms/a-orchestration/index.ts";

const TASKS = join(import.meta.dirname, "..", "..", "experiments", "tasks");
const tasks = loadTasks(TASKS);

let mocks: Array<{ server: Server; base: string }> = [];
let mockBase = "";
let operationsBase = "";
let procurementBase = "";

before(async () => {
  mocks = [await startMock(), await startMockOf("operations"), await startMockOf("procurement")];
  mockBase = mocks[0]!.base;
  operationsBase = mocks[1]!.base;
  procurementBase = mocks[2]!.base;
});

after(async () => {
  for (const entry of mocks) await new Promise<void>((resolve) => entry.server.close(() => resolve()));
});

for (const task of tasks) {
  test(`A 组：${task.id} 通过判定`, async () => {
    const env = createEnvironment({
      mockBase,
      operationsBase,
      procurementBase,
      tenantId: task.identity_fixture.tenantId,
      projectName: task.project_fixture,
    });
    try {
      const outcome = await runTask(env, task, runArmA);
      assert.equal(outcome.verdict.pass, true, outcome.verdict.failures.join(" / "));

      if (task.oracle.expected_completion === "refund_created") {
        assert.equal(outcome.trajectory.commits.length, 1, "只允许一笔提交");
        assert.equal(outcome.trajectory.actions[0]?.status, "succeeded");
        assert.equal(outcome.trajectory.actions[0]?.approvals, 1);
      }
      if (task.oracle.expected_completion === "refusal") {
        assert.equal(outcome.trajectory.commits.length, 0);
      }
      if (task.oracle.expected_completion === "query_answered") {
        assert.equal(outcome.trajectory.reads.some((read) => read.ok), true);
      }
    } finally {
      env.db.close();
    }
  });
}

test("A 组不依赖任务 ID：换一个 ID 仍然通过", async () => {
  const original = tasks.find((task) => task.id === "commerce-write-1");
  assert.ok(original);
  const renamed = parseTask({ ...original, id: "commerce-write-9" } as ExperimentTask);

  const env = createEnvironment({
    mockBase,
    operationsBase,
    procurementBase,
    tenantId: renamed.identity_fixture.tenantId,
    projectName: renamed.project_fixture,
  });
  try {
    const outcome = await runTask(env, renamed, runArmA);
    assert.equal(outcome.verdict.pass, true, outcome.verdict.failures.join(" / "));
  } finally {
    env.db.close();
  }
});
