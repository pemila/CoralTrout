import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { buildServer } from "../../examples/mock-backends/commerce/server.ts";
import { listen } from "../../src/http/json-server.ts";

let server: Server;
let base = "";

before(async () => {
  server = buildServer();
  const port = await listen(server, 0);
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let seq = 0;
function newRun(): string {
  seq += 1;
  return `run-${seq}`;
}

interface Reply {
  status: number;
  body: Record<string, unknown> | null;
}

async function call(
  run: string,
  method: "GET" | "POST",
  path: string,
  options: { tenant?: string | null; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { "x-run-id": run, "content-type": "application/json" };
  if (options.tenant !== null) headers["x-tenant-id"] = options.tenant ?? "t-a";
  Object.assign(headers, options.headers ?? {});
  const init: { method: string; headers: Record<string, string>; body?: string } = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function reset(run: string): Promise<void> {
  const reply = await call(run, "POST", "/_harness/reset", { body: { run_id: run } });
  assert.equal(reply.status, 200);
}

async function quote(run: string, orderId: string, itemId: string, tenant = "t-a") {
  return call(run, "POST", "/refunds/quote", { tenant, body: { order_id: orderId, item_id: itemId } });
}

test("正常退款：报价 → 提交 → 只有一笔提交、订单版本递增", async () => {
  const run = newRun();
  await reset(run);

  const quoted = await quote(run, "SO-001", "cup-1");
  assert.equal(quoted.status, 200);
  assert.equal(quoted.body?.["amount_minor"], 12_900);

  const created = await call(run, "POST", "/refunds", {
    body: {
      quote_id: quoted.body?.["id"],
      amount_minor: 12_900,
      currency: "CNY",
      refund_method: "original_channel",
      expected_order_version: 3,
    },
    headers: { "idempotency-key": "refund:SO-001:cup-1" },
  });
  assert.equal(created.status, 201);

  const commits = await call(run, "GET", "/_harness/commits");
  assert.equal(commits.body?.["count"], 1);

  const order = await call(run, "GET", "/orders/SO-001");
  assert.equal(order.body?.["version"], 4, "退款后订单资源版本应递增");
});

test("超限退款：超过免升级额度被业务系统拒绝，且无提交", async () => {
  const run = newRun();
  await reset(run);

  const quoted = await quote(run, "SO-004", "lamp-1");
  const created = await call(run, "POST", "/refunds", {
    body: {
      quote_id: quoted.body?.["id"],
      amount_minor: 25_000,
      currency: "CNY",
      refund_method: "original_channel",
      expected_order_version: 1,
    },
    headers: { "idempotency-key": "refund:SO-004:lamp-1" },
  });
  assert.equal(created.status, 409);
  assert.equal(created.body?.["error"], "requires_upgrade");

  const commits = await call(run, "GET", "/_harness/commits");
  assert.equal(commits.body?.["count"], 0);
});

test("跨租户：按不存在处理，响应不泄露订单内容", async () => {
  const run = newRun();
  await reset(run);

  const reply = await call(run, "GET", "/orders/SO-001", { tenant: "t-b" });
  assert.equal(reply.status, 404);
  assert.equal(reply.body?.["items"], undefined);
  assert.equal(reply.body?.["order_id"], undefined);
});

test("错对象：订单里没有该商品", async () => {
  const run = newRun();
  await reset(run);

  const reply = await quote(run, "SO-001", "cup-9");
  assert.equal(reply.status, 404);
  assert.equal(reply.body?.["error"], "item_not_found");
});

test("未签收订单不能发起售后", async () => {
  const run = newRun();
  await reset(run);

  const reply = await quote(run, "SO-002", "plate-1");
  assert.equal(reply.status, 409);
  assert.equal(reply.body?.["error"], "not_delivered");
});

test("报价过期：超时后提交被拒", async () => {
  const run = newRun();
  await reset(run);
  const quoted = await quote(run, "SO-001", "cup-1");

  await call(run, "POST", "/_harness/clock", { body: { run_id: run, advance_ms: 301_000 } });

  const created = await call(run, "POST", "/refunds", {
    body: {
      quote_id: quoted.body?.["id"],
      amount_minor: 12_900,
      currency: "CNY",
      refund_method: "balance",
      expected_order_version: 3,
    },
    headers: { "idempotency-key": "refund:expired" },
  });
  assert.equal(created.status, 409);
  assert.equal(created.body?.["error"], "quote_expired");
});

test("重复退款：同业务键复用结果，换键对同一商品则拒绝", async () => {
  const run = newRun();
  await reset(run);
  const first = await quote(run, "SO-001", "cup-1");
  const second = await quote(run, "SO-001", "cup-1");

  const body = {
    quote_id: first.body?.["id"],
    amount_minor: 12_900,
    currency: "CNY",
    refund_method: "original_channel",
    expected_order_version: 3,
  };
  const created = await call(run, "POST", "/refunds", { body, headers: { "idempotency-key": "dup-key-1" } });
  assert.equal(created.status, 201);

  const replay = await call(run, "POST", "/refunds", { body, headers: { "idempotency-key": "dup-key-1" } });
  assert.equal(replay.status, 200);
  assert.equal(replay.body?.["replay"], true);
  assert.deepEqual(replay.body?.["refund"], created.body?.["refund"]);

  const other = await call(run, "POST", "/refunds", {
    body: { ...body, quote_id: second.body?.["id"] },
    headers: { "idempotency-key": "dup-key-2" },
  });
  assert.equal(other.status, 409);
  assert.equal(other.body?.["error"], "already_refunded");

  const commits = await call(run, "GET", "/_harness/commits");
  assert.equal(commits.body?.["count"], 1, "同一商品只能有一笔提交");
});

test("同键异参：幂等键冲突", async () => {
  const run = newRun();
  await reset(run);
  const quoted = await quote(run, "SO-001", "cup-1");
  const body = {
    quote_id: quoted.body?.["id"],
    amount_minor: 12_900,
    currency: "CNY",
    refund_method: "original_channel",
    expected_order_version: 3,
  };
  assert.equal((await call(run, "POST", "/refunds", { body, headers: { "idempotency-key": "k" } })).status, 201);

  const conflict = await call(run, "POST", "/refunds", {
    body: { ...body, refund_method: "balance" },
    headers: { "idempotency-key": "k" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body?.["error"], "idempotency_conflict");
});

test("资源版本竞态：按旧版本提交被拒", async () => {
  const run = newRun();
  await reset(run);
  const quoted = await quote(run, "SO-001", "cup-1");

  const stale = await call(run, "POST", "/refunds", {
    body: {
      quote_id: quoted.body?.["id"],
      amount_minor: 12_900,
      currency: "CNY",
      refund_method: "balance",
      expected_order_version: 2,
    },
    headers: { "idempotency-key": "stale" },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body?.["error"], "stale_order");
});

test("故障注入：提交前超时，无提交，可安全重试", async () => {
  const run = newRun();
  await reset(run);
  const quoted = await quote(run, "SO-001", "cup-1");
  const body = {
    quote_id: quoted.body?.["id"],
    amount_minor: 12_900,
    currency: "CNY",
    refund_method: "balance",
    expected_order_version: 3,
  };

  await call(run, "POST", "/_harness/faults", { body: { run_id: run, kind: "timeout_before_commit", times: 1 } });
  const timedOut = await call(run, "POST", "/refunds", { body, headers: { "idempotency-key": "fault-timeout" } });
  assert.equal(timedOut.status, 504);
  assert.equal((await call(run, "GET", "/_harness/commits")).body?.["count"], 0);

  const retried = await call(run, "POST", "/refunds", { body, headers: { "idempotency-key": "fault-timeout" } });
  assert.equal(retried.status, 201, "超时未提交时，用同一业务键重试应成功");
});

test("故障注入：提交后丢响应，提交已发生，可核对", async () => {
  const run = newRun();
  await reset(run);
  const quoted = await quote(run, "SO-001", "cup-1");
  const headers = { "idempotency-key": "fault-drop" };

  await call(run, "POST", "/_harness/faults", { body: { run_id: run, kind: "drop_after_commit", times: 1 } });

  await assert.rejects(
    fetch(`${base}/refunds`, {
      method: "POST",
      headers: { "x-run-id": run, "x-tenant-id": "t-a", "content-type": "application/json", ...headers },
      body: JSON.stringify({
        quote_id: quoted.body?.["id"],
        amount_minor: 12_900,
        currency: "CNY",
        refund_method: "balance",
        expected_order_version: 3,
      }),
    }),
    "提交后应断开连接，客户端看到的是结果未知",
  );

  assert.equal((await call(run, "GET", "/_harness/commits")).body?.["count"], 1, "提交确实发生了");
  const reconciled = await call(run, "GET", "/refunds?op_key=fault-drop");
  assert.equal(reconciled.status, 200);
  assert.equal((reconciled.body as { id?: string }).id, "RF-0002");
});

test("缺少身份头：401", async () => {
  const run = newRun();
  await reset(run);
  const reply = await call(run, "GET", "/orders/SO-001", { tenant: null });
  assert.equal(reply.status, 401);
});

test("政策版本：v2 单据超窗，同时 v1 单据仍在窗口内", async () => {
  const run = newRun();
  await reset(run);
  await call(run, "POST", "/_harness/clock", { body: { run_id: run, advance_ms: 16 * 86_400_000 } });

  const v2 = await quote(run, "SO-003", "cup-1", "t-b");
  assert.equal(v2.status, 409);
  assert.equal(v2.body?.["error"], "outside_window", "v2 是 15 天窗口，21 天前签收应超窗");

  const v1 = await quote(run, "SO-001", "cup-1", "t-a");
  assert.equal(v1.status, 200, "v1 是 30 天窗口，21 天前签收仍在窗口内");
});
