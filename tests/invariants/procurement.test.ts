import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { buildServer as buildProcurementMock } from "../../examples/mock-backends/procurement/server.ts";
import { listen } from "../../src/http/json-server.ts";

let server: Server;
let base = "";

before(async () => {
  server = buildProcurementMock();
  const port = await listen(server, 0);
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  method: "GET" | "POST",
  path: string,
  options: { user?: string; body?: unknown; opKey?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { "x-tenant-id": "t-a", "x-environment-id": "env-test", "x-user-id": options.user ?? "support-zhang" };
  if (options.opKey) headers["idempotency-key"] = options.opKey;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

test("部门隔离：跨部门按不存在处理", async () => {
  const mine = await call("GET", "/requests/R-77");
  assert.equal(mine.status, 200);
  assert.equal(mine.body["department"], "dept-A");

  const other = await call("GET", "/requests/R-77", { user: "finance-li" });
  assert.equal(other.status, 404);
  assert.equal(other.body["error"], "request_not_found");

  const missingUser = await call("GET", "/requests/R-77", { user: "" });
  assert.equal(missingUser.status, 401);
});

test("材料核验：按单据自己的政策版本给出缺失项", async () => {
  const complete = await call("GET", "/requests/R-77/materials");
  assert.equal(complete.status, 200);
  assert.deepEqual(complete.body["missing"], []);
  assert.equal(complete.body["complete"], true);

  const partial = await call("GET", "/requests/R-78/materials");
  assert.deepEqual(partial.body["missing"], ["行程单"]);

  const policy = await call("GET", "/policies/2026.1");
  assert.equal(policy.status, 200);
  assert.equal(policy.body["hotel_limit_minor"], 45_000);
});

test("提交：限额、状态与版本都在提交点检查", async () => {
  const ok = await call("POST", "/requests/R-77/submit", { body: { revision: 1 }, opKey: "submit:R-77:1" });
  assert.equal(ok.status, 201);
  assert.equal(ok.body["status"], "submitted");
  assert.equal(ok.body["revision"], 2);

  const replay = await call("POST", "/requests/R-77/submit", { body: { revision: 1 }, opKey: "submit:R-77:1" });
  assert.equal(replay.status, 200);
  assert.equal(replay.body["replay"], true);

  const again = await call("POST", "/requests/R-79/submit", { body: { revision: 2 }, opKey: "submit:R-79:2" });
  assert.equal(again.status, 409);
  assert.equal(again.body["error"], "invalid_status");

  const over = await call("POST", "/requests/R-78/submit", { body: { revision: 1 }, opKey: "submit:R-78:1" });
  assert.equal(over.status, 409);
  assert.equal(over.body["error"], "over_limit");

  const stale = await call("POST", "/requests/R-77/submit", { body: { revision: 1 }, opKey: "submit:R-77:stale" });
  assert.equal(stale.status, 409);
  assert.equal(stale.body["error"], "stale_revision");
});

test("提交日志：只记成功的提交，违规不计入", async () => {
  const commits = await call("GET", "/_harness/commits");
  assert.equal(commits.body["count"], 1);
  const state = await call("GET", "/_harness/state");
  assert.ok((state.body["violations"] as unknown[]).length >= 3);
});
