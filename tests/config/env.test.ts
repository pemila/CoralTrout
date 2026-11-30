import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configSummary, loadEnvFile, modelConfig } from "../../src/config/env.ts";

const KEYS = [
  "CONTROL_PLANE_MODEL_BASE_URL",
  "CONTROL_PLANE_MODEL_API_KEY",
  "CONTROL_PLANE_MODEL_ID",
  "CONTROL_PLANE_MODEL_TIMEOUT_MS",
  "CONTROL_PLANE_MODEL_MAX_STEPS",
  "CONTROL_PLANE_PRICE_INPUT_PER_MTOK",
];

function clear(): void {
  for (const key of KEYS) delete process.env[key];
}

test("缺模型配置时给出准确提示", () => {
  clear();
  const state = modelConfig();
  assert.equal(state.config, null);
  assert.deepEqual(state.problems, [
    "缺少 CONTROL_PLANE_MODEL_BASE_URL",
    "缺少 CONTROL_PLANE_MODEL_API_KEY",
    "缺少 CONTROL_PLANE_MODEL_ID",
  ]);
});

test("完整配置：可选参数走默认值", () => {
  clear();
  process.env["CONTROL_PLANE_MODEL_BASE_URL"] = "https://model.example.test/v1";
  process.env["CONTROL_PLANE_MODEL_API_KEY"] = "abc";
  process.env["CONTROL_PLANE_MODEL_ID"] = "model-x";
  const state = modelConfig();
  assert.ok(state.config);
  assert.equal(state.config?.timeoutMs, 60_000);
  assert.equal(state.config?.maxSteps, 12);
  assert.equal(state.config?.maxOutputTokens, 2_048);
  clear();
});

test("非 http(s) 端点被拒", () => {
  clear();
  process.env["CONTROL_PLANE_MODEL_BASE_URL"] = "ftp://model";
  process.env["CONTROL_PLANE_MODEL_API_KEY"] = "abc";
  process.env["CONTROL_PLANE_MODEL_ID"] = "model-x";
  const state = modelConfig();
  assert.equal(state.config, null);
  assert.ok(state.problems.some((problem) => problem.includes("http(s)")));
  clear();
});

test(".env 文件加载：已存在的进程变量优先", () => {
  const dir = mkdtempSync(join(tmpdir(), "grouper-env-"));
  const file = join(dir, ".env");
  try {
    writeFileSync(
      file,
      "CONTROL_PLANE_MODEL_BASE_URL=https://from-file.test/v1\nCONTROL_PLANE_MODEL_API_KEY=file-key\nCONTROL_PLANE_MODEL_ID=file-model\n",
    );
    process.env["CONTROL_PLANE_MODEL_ID"] = "process-model";
    assert.equal(loadEnvFile(file), true);
    // process.loadEnvFile 不覆盖已存在的变量
    assert.equal(process.env["CONTROL_PLANE_MODEL_BASE_URL"], "https://from-file.test/v1");
    assert.equal(process.env["CONTROL_PLANE_MODEL_ID"], "process-model");
  } finally {
    clear();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(loadEnvFile(join(tmpdir(), "definitely-missing", ".env")), false);
});

test("配置摘要不打印密钥内容", () => {
  clear();
  process.env["CONTROL_PLANE_MODEL_API_KEY"] = "very-secret-value-123";
  const summary = configSummary();
  const apiKey = summary.find((row) => row.name === "CONTROL_PLANE_MODEL_API_KEY");
  assert.equal(apiKey?.state.includes("very-secret-value-123"), false);
  assert.match(apiKey?.state ?? "", /已设置（21 字符）/);
  clear();
});
