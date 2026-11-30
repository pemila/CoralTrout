/**
 * 两个域的后端可以**独立启动**：不依赖控制平面、不依赖 harness，
 * 各自监听端口并响应健康探测（端口由系统分配，避免与其它测试冲突）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");

async function startStandalone(script: string, portVar: string, probe: string): Promise<void> {
  const child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "examples", "mock-backends", script, "server.ts")], {
    cwd: ROOT,
    env: { ...process.env, [portVar]: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const port = await new Promise<number>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`${script} 启动超时`)), 10_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${script} 提前退出：${code}`));
    });
  });

  try {
    const response = await fetch(`http://127.0.0.1:${port}${probe}`);
    assert.equal(response.ok, true);
    assert.ok(await response.json());
  } finally {
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill();
      });
    }
  }
}

test("运维后端独立启动", async () => {
  await startStandalone("operations", "CONTROL_PLANE_OPS_PORT", "/_harness/state");
});

test("采购后端独立启动", async () => {
  await startStandalone("procurement", "CONTROL_PLANE_PROCUREMENT_PORT", "/_harness/commits");
});

test("会议室预约后端独立启动", async () => {
  await startStandalone("booking", "CONTROL_PLANE_BOOKING_PORT", "/_harness/state");
});
