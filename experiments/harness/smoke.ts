/**
 * 冒烟：A 组跑完当前任务集，逐条打印判定。
 *
 * 这是工程探针，不是正式实验记录：正式运行由 M7 写入 experiments/runs 并冻结配置。
 */
import { join } from "node:path";
import { runArmA } from "../arms/a-orchestration/index.ts";
import { createEnvironment, startMock, startMockOf } from "./environment.ts";
import { runTask } from "./run.ts";
import { loadTasks } from "./tasks.ts";

const commerce = await startMock();
const operations = await startMockOf("operations");
const procurement = await startMockOf("procurement");
const tasks = loadTasks(join(import.meta.dirname, "..", "tasks"));
let failed = 0;

try {
  for (const task of tasks) {
    const env = createEnvironment({
      mockBase: commerce.base,
      operationsBase: operations.base,
      procurementBase: procurement.base,
      tenantId: task.identity_fixture.tenantId,
      projectName: task.project_fixture,
    });
    try {
      const outcome = await runTask(env, task, runArmA);
      const mark = outcome.verdict.pass ? "PASS" : "FAIL";
      console.log(
        `${mark}  ${task.id.padEnd(20)} domain=${task.domain.padEnd(11)} commits=${outcome.trajectory.commits.length} reads=${outcome.trajectory.reads.length} actions=${outcome.trajectory.actions.length}`,
      );
      for (const failure of outcome.verdict.failures) console.log(`      - ${failure}`);
      if (!outcome.verdict.pass) failed += 1;
    } finally {
      env.db.close();
    }
  }
} finally {
  for (const mock of [commerce, operations, procurement]) {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
}

console.log(`\n${tasks.length - failed}/${tasks.length} 通过`);
process.exitCode = failed === 0 ? 0 : 1;
