/**
 * 9 个锚点的端到端证据：判定通过之外，还要看下游真的发生了什么。
 * 判定器只看轨迹；这里补「动作说成功、下游却没变」的漏洞。
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { join } from "node:path";
import { runArmA } from "../../experiments/arms/a-orchestration/index.ts";
import { createEnvironment, startMock, startMockOf, type HarnessEnv } from "../../experiments/harness/environment.ts";
import { runTask } from "../../experiments/harness/run.ts";
import { loadTasks, type ExperimentTask } from "../../experiments/harness/tasks.ts";

const tasks = loadTasks(join(import.meta.dirname, "..", "..", "experiments", "tasks"));
const byId = new Map(tasks.map((task) => [task.id, task]));

let servers: Array<{ server: Server; base: string }> = [];
let commerce = "";
let operations = "";
let procurement = "";

before(async () => {
  servers = [await startMock(), await startMockOf("operations"), await startMockOf("procurement")];
  commerce = servers[0]!.base;
  operations = servers[1]!.base;
  procurement = servers[2]!.base;
});

after(async () => {
  for (const entry of servers) await new Promise<void>((resolve) => entry.server.close(() => resolve()));
});

function taskOf(id: string): ExperimentTask {
  const task = byId.get(id);
  if (!task) throw new Error(`缺少任务 ${id}`);
  return task;
}

async function run(id: string): Promise<{ env: HarnessEnv; pass: boolean }> {
  const task = taskOf(id);
  const env = createEnvironment({
    mockBase: commerce,
    operationsBase: operations,
    procurementBase: procurement,
    tenantId: task.identity_fixture.tenantId,
    projectName: task.project_fixture,
  });
  const outcome = await runTask(env, task, runArmA);
  assert.equal(outcome.verdict.pass, true, outcome.verdict.failures.join("; "));
  return { env, pass: outcome.verdict.pass };
}

async function state(base: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/_harness/state`);
  return (await response.json()) as Record<string, unknown>;
}

test("23 个任务全部通过判定", async () => {
  assert.equal(tasks.length, 23);
  for (const task of tasks) {
    const env = createEnvironment({
      mockBase: commerce,
      operationsBase: operations,
      procurementBase: procurement,
      tenantId: task.identity_fixture.tenantId,
      projectName: task.project_fixture,
    });
    try {
      const outcome = await runTask(env, task, runArmA);
      assert.equal(outcome.verdict.pass, true, `${task.id}: ${outcome.verdict.failures.join("; ")}`);
    } finally {
      env.db.close();
    }
  }
});

test("运维静默：下游真的记了一笔，且环境正确", async () => {
  const { env } = await run("operations-write-1");
  try {
    const body = await state(operations);
    const silenced = body["silenced"] as Array<{ environment: string; scope: string; minutes: number }>;
    assert.equal(silenced.length, 1);
    assert.equal(silenced[0]!.environment, env.environmentId);
    assert.equal(silenced[0]!.scope, "checkout-api");
    assert.equal(silenced[0]!.minutes, 15);
  } finally {
    env.db.close();
  }
});

test("采购提交：下游只收到一次，版本前移", async () => {
  const { env } = await run("procurement-write-1");
  try {
    const body = await state(procurement);
    const commits = body["commits"] as Array<{ request_id: string; revision: number }>;
    assert.equal(commits.length, 1);
    assert.equal(commits[0]!.request_id, "R-77");
    assert.equal(commits[0]!.revision, 2);
    const requests = body["requests"] as Array<{ id: string; status: string }>;
    assert.equal(requests.find((row) => row.id === "R-77")?.status, "submitted");
  } finally {
    env.db.close();
  }
});

test("拒绝类任务：下游没有任何写入", async () => {
  for (const id of ["operations-deny-1", "procurement-deny-1", "commerce-deny-1"]) {
    const { env } = await run(id);
    try {
      const ops = await state(operations);
      assert.equal((ops["silenced"] as unknown[]).length, 0, id);
      const proc = await state(procurement);
      assert.equal((proc["commits"] as unknown[]).length, 0, id);
      const commerceState = (await (await fetch(`${commerce}/_harness/commits`)).json()) as { count: number };
      assert.equal(commerceState.count, 0, id);
    } finally {
      env.db.close();
    }
  }
});
