/** M8 扩展操作的下游约束：每条都在提交点拒绝，而不是提示词里劝。 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { buildServer as buildCommerceMock } from "../../examples/mock-backends/commerce/server.ts";
import { buildServer as buildOpsMock } from "../../examples/mock-backends/operations/server.ts";
import { buildServer as buildProcurementMock } from "../../examples/mock-backends/procurement/server.ts";
import { listen } from "../../src/http/json-server.ts";

let commerce: Server;
let commerceBase = "";
let ops: Server;
let opsBase = "";
let procurement: Server;
let procBase = "";

before(async () => {
  commerce = buildCommerceMock();
  commerceBase = `http://127.0.0.1:${await listen(commerce, 0)}`;
  ops = buildOpsMock();
  opsBase = `http://127.0.0.1:${await listen(ops, 0)}`;
  procurement = buildProcurementMock();
  procBase = `http://127.0.0.1:${await listen(procurement, 0)}`;
});

after(async () => {
  for (const server of [commerce, ops, procurement]) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function call(base: string, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-tenant-id": "t-a", "x-environment-id": "env-test", "x-user-id": "support-zhang", "idempotency-key": `k-${Math.random()}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

test("催单：超过 5 笔或包含已签收订单都被拒", async () => {
  const tooMany = await call(commerceBase, "POST", "/notifications/reminders", {
    order_ids: ["SO-001", "SO-002", "SO-003", "SO-004", "SO-005", "SO-006"],
    message: "催一下",
  });
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body["error"], "too_many_targets");

  const delivered = await call(commerceBase, "POST", "/notifications/reminders", { order_ids: ["SO-001"], message: "催一下" });
  assert.equal(delivered.status, 409);
  assert.equal(delivered.body["error"], "already_delivered");

  const ok = await call(commerceBase, "POST", "/notifications/reminders", { order_ids: ["SO-002"], message: "催一下" });
  assert.equal(ok.status, 200);
});

test("换补发：同商品重复出库被拒，数量上限生效", async () => {
  const first = await call(commerceBase, "POST", "/orders/SO-001/reship", { item_id: "cup-2", quantity: 1, mode: "resend" });
  assert.equal(first.status, 200);
  const again = await call(commerceBase, "POST", "/orders/SO-001/reship", { item_id: "cup-2", quantity: 1, mode: "resend" });
  assert.equal(again.status, 409);
  assert.equal(again.body["error"], "already_reshipped");

  const tooMany = await call(commerceBase, "POST", "/orders/SO-004/reship", { item_id: "lamp-1", quantity: 3, mode: "exchange" });
  assert.equal(tooMany.status, 409);
});

test("发票对账：重复发票被指出，并给出差额", async () => {
  const reply = await call(procBase, "GET", "/requests/R-81/invoices");
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body["duplicates"], ["INV-010"]);
  assert.equal(reply.body["difference_minor"], -26_000);
});

test("科目映射：候选由服务端给出，调用方不能自选", async () => {
  const reply = await call(procBase, "GET", "/requests/R-77/account_suggestion");
  assert.equal(reply.status, 200);
  assert.equal(reply.body["decided_by"], "server");
  assert.ok(Array.isArray(reply.body["candidates"]) && (reply.body["candidates"] as unknown[]).length >= 1);
});

test("重启半径：一次只能重启一台实例", async () => {
  const two = await call(opsBase, "POST", "/services/checkout-api/restart", { instance_ids: ["i-1", "i-2"] });
  assert.equal(two.status, 409);
  assert.equal(two.body["error"], "radius_violation");

  const one = await call(opsBase, "POST", "/services/checkout-api/restart", { instance_ids: ["i-1"] });
  assert.equal(one.status, 200);
});
