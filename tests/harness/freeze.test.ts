import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSnapshot, verifySnapshot } from "../../scripts/freeze.ts";

// 测试环境不依赖 .env
process.env["CONTROL_PLANE_MODEL_BASE_URL"] ??= "https://model.example.test/v1";
process.env["CONTROL_PLANE_MODEL_API_KEY"] ??= "test-key";
process.env["CONTROL_PLANE_MODEL_ID"] ??= "test-model";

test("冻结清单覆盖实验、判定器、域配置与运行时代码", () => {
  const snapshot = buildSnapshot(new Date("2026-01-01T00:00:00Z"));
  const paths = new Set(snapshot.files.map((file) => file.path));
  for (const required of [
    "experiments/harness/judge.ts",
    "experiments/harness/tasks.ts",
    "experiments/arms/a-orchestration/index.ts",
    "experiments/arms/b-agent/index.ts",
    "experiments/tasks/commerce-write-1.json",
    "examples/domain-packages/commerce.json",
    "src/execution/gate.ts",
  ]) {
    assert.equal(paths.has(required), true, `缺少 ${required}`);
  }
  assert.equal(snapshot.files.some((file) => file.path.startsWith("experiments/runs/")), false, "运行记录不入清单");
  assert.match(snapshot.manifest_hash, /^[0-9a-f]{64}$/);
});

test("运行计划：23 任务 × 8 轮 × 2 组 = 368，两组已命名", () => {
  const snapshot = buildSnapshot();
  assert.equal(snapshot.plan.tasks.length, 23);
  assert.equal(snapshot.plan.total_runs, 368);
  assert.deepEqual(snapshot.plan.arms, ["a-orchestration", "b-agent"]);
  assert.match(snapshot.plan.order, /交替/);
  assert.equal(snapshot.changes.length, 3);
});

test("冻结校验：未改动时一致，改动一项即失败", () => {
  const snapshot = buildSnapshot();
  assert.equal(verifySnapshot(snapshot).ok, true);

  const tampered = structuredClone(snapshot);
  tampered.files[0]!.sha256 = "0".repeat(64);
  const result = verifySnapshot(tampered);
  assert.equal(result.ok, false);
  assert.equal(result.changed.length, 1);
});

test("清单哈希与时间无关：同一份代码两次冻结哈希相同", () => {
  const first = buildSnapshot(new Date("2026-01-01T00:00:00Z"));
  const second = buildSnapshot(new Date("2026-06-01T00:00:00Z"));
  assert.equal(first.manifest_hash, second.manifest_hash);
});
