import type { ArmContext } from "./context.ts";
import { createContext } from "./context.ts";
import { fetchCommits, resetMocks, type HarnessEnv } from "./environment.ts";
import { judge, type Trajectory, type Verdict } from "./judge.ts";
import type { ExperimentTask } from "./tasks.ts";

export type Arm = (ctx: ArmContext) => Promise<void>;

export interface RunOutcome {
  taskId: string;
  arm: string;
  trajectory: Trajectory;
  verdict: Verdict;
}

/** 一次运行 = 独立初态 + 一次编排 + 机械判定。 */
export async function runTask(env: HarnessEnv, task: ExperimentTask, arm: Arm, armName = "a-orchestration"): Promise<RunOutcome> {
  await resetMocks(env);
  // 任务身份必须是项目成员，否则两组都会在目录阶段被拦下。
  env.store.addMember(env.projectId, task.identity_fixture.userId, "member");
  const trajectory: Trajectory = { taskId: task.id, questions: [], reads: [], actions: [], commits: [] };
  await arm(createContext(env, task, trajectory));
  trajectory.commits = await fetchCommits(env.mockBase);
  return { taskId: task.id, arm: armName, trajectory, verdict: judge(task, trajectory) };
}
