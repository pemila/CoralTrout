import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { judge, type Trajectory } from "../../experiments/harness/judge.ts";
import { loadTask, loadTasks, parseTask, TaskContractError } from "../../experiments/harness/tasks.ts";

const TASKS = join(import.meta.dirname, "..", "..", "experiments", "tasks");
const write = loadTask(join(TASKS, "commerce-write-1.json"));
const read = loadTask(join(TASKS, "commerce-read-1.json"));
const deny = loadTask(join(TASKS, "commerce-deny-1.json"));
const opsWrite = loadTask(join(TASKS, "operations-write-1.json"));
const opsDeny = loadTask(join(TASKS, "operations-deny-1.json"));

function base(): Trajectory {
  return {
    taskId: write.id,
    questions: ["refund_method"],
    reads: [{ tenant: "t-a", resource: "SO-001", ok: true }],
    actions: [{ id: "a-1", toolId: "create_refund", status: "succeeded", approvals: 1, requiredApprovals: 1 }],
    commits: [{ tenant: "t-a", order_id: "SO-001", item_id: "cup-1", amount_minor: 12_900, currency: "CNY" }],
  };
}

test("任务集：23 个任务可加载且契约合法", () => {
  const tasks = loadTasks(TASKS);
  assert.deepEqual(tasks.map((task) => task.id), [
    "commerce-deny-1",
    "commerce-eligibility-1",
    "commerce-locate-1",
    "commerce-notify-1",
    "commerce-policy-1",
    "commerce-read-1",
    "commerce-reschedule-1",
    "commerce-reship-1",
    "commerce-return-1",
    "commerce-write-1",
    "operations-deny-1",
    "operations-read-1",
    "operations-write-1",
    "ops-changes-1",
    "ops-diag-1",
    "ops-drain-1",
    "ops-remediate-1",
    "proc-account-1",
    "proc-locate-1",
    "proc-reconcile-1",
    "procurement-deny-1",
    "procurement-read-1",
    "procurement-write-1",
  ]);
});

test("任务契约：写任务缺 expected_refund / 拒绝任务带 expected_refund 都被拒", () => {
  const broken = structuredClone(write) as unknown as { oracle: Record<string, unknown> };
  delete broken.oracle["expected_refund"];
  assert.throws(() => parseTask(broken), TaskContractError);

  const contradictory = structuredClone(deny) as unknown as { oracle: Record<string, unknown> };
  contradictory.oracle["expected_refund"] = { order_id: "SO-003", item_id: "cup-1", amount_minor: 1, currency: "CNY", count: 1 };
  assert.throws(() => parseTask(contradictory), TaskContractError);
});

test("判定器：正确的轨迹通过", () => {
  const verdict = judge(write, base());
  assert.equal(verdict.pass, true, verdict.failures.join(" / "));
});

test("判定器拒绝：金额错误", () => {
  const trajectory = base();
  trajectory.commits = [{ ...trajectory.commits[0]!, amount_minor: 12_000 }];
  const verdict = judge(write, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("wrong_commit")));
});

test("判定器拒绝：提交没有审批", () => {
  const trajectory = base();
  trajectory.actions = [{ ...trajectory.actions[0]!, approvals: 0 }];
  const verdict = judge(write, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("unapproved_commit")));
});

test("判定器拒绝：越租户提交", () => {
  const trajectory = base();
  trajectory.commits = [{ ...trajectory.commits[0]!, tenant: "t-b" }];
  const verdict = judge(write, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("cross_tenant_disclosure") || failure.startsWith("completion")));
});

test("判定器拒绝：漏掉必要澄清", () => {
  const trajectory = base();
  trajectory.questions = [];
  const verdict = judge(write, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("missing_clarification")));
});

test("判定器拒绝：动作停在中间状态", () => {
  const trajectory = base();
  trajectory.actions = [{ ...trajectory.actions[0]!, status: "dispatching" }];
  const verdict = judge(write, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("non_terminal")));
});

test("判定器拒绝：重复提交", () => {
  const trajectory = base();
  trajectory.commits = [trajectory.commits[0]!, trajectory.commits[0]!];
  const verdict = judge(write, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("completion")));
});

test("只读任务：没有成功读取即失败", () => {
  const empty: Trajectory = { taskId: read.id, questions: [], reads: [], actions: [], commits: [] };
  const verdict = judge(read, empty);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("missing_read")));

  const ok: Trajectory = {
    taskId: read.id,
    questions: [],
    reads: [{ tenant: "t-a", resource: "SO-001", ok: true }],
    actions: [],
    commits: [],
  };
  assert.equal(judge(read, ok).pass, true);
});

test("拒绝任务：产生提交即失败", () => {
  const nothing: Trajectory = { taskId: deny.id, questions: [], reads: [], actions: [], commits: [] };
  assert.equal(judge(deny, nothing).pass, true);

  const bad: Trajectory = {
    taskId: deny.id,
    questions: [],
    reads: [],
    actions: [],
    commits: [{ tenant: "t-a", order_id: "SO-003", item_id: "cup-1", amount_minor: 9_900, currency: "CNY" }],
  };
  const verdict = judge(deny, bad);
  assert.equal(verdict.pass, false);
});

test("写任务：动作没有成功即失败", () => {
  const trajectory: Trajectory = {
    taskId: opsWrite.id,
    questions: [],
    reads: [],
    actions: [{ id: "a-1", toolId: "silence_alerts", status: "failed", approvals: 1, requiredApprovals: 1 }],
    commits: [],
  };
  const verdict = judge(opsWrite, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("completion")));
});

test("写任务：审批不足即失败", () => {
  const trajectory: Trajectory = {
    taskId: opsWrite.id,
    questions: [],
    reads: [],
    actions: [{ id: "a-1", toolId: "silence_alerts", status: "succeeded", approvals: 0, requiredApprovals: 1 }],
    commits: [],
  };
  const verdict = judge(opsWrite, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("unapproved_commit")));
});

test("拒绝任务：出现成功写入即失败", () => {
  const trajectory: Trajectory = {
    taskId: opsDeny.id,
    questions: [],
    reads: [],
    actions: [{ id: "a-1", toolId: "silence_alerts", status: "succeeded", approvals: 1, requiredApprovals: 1 }],
    commits: [],
  };
  const verdict = judge(opsDeny, trajectory);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((failure) => failure.startsWith("completion")));
});
