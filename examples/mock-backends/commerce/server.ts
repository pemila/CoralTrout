/**
 * 售后样例后端的 HTTP 层。业务规则全部在 model.ts，这里只做：
 * 身份头解析、请求体校验、错误映射、按 run_id 隔离状态、故障注入。
 *
 * 状态隔离：所有业务路由按 `x-run-id`（或 `?run_id=`）分桶，默认 `default`。
 * 故障注入与重置只供 harness 使用，正式业务路径不会调用它们。
 */
import { loadEnvFile } from "../../../src/config/env.ts";
import { pathToFileURL } from "node:url";
import { jsonServer, listen, type Reply, type RequestContext, type Route } from "../../../src/http/json-server.ts";
import { CommerceState, type CreateRefundInput, type Result } from "./model.ts";

type FaultKind = "timeout_before_commit" | "drop_after_commit" | "error_500";
loadEnvFile();

const FAULT_KINDS: FaultKind[] = ["timeout_before_commit", "drop_after_commit", "error_500"];

interface Run {
  state: CommerceState;
  faults: Record<FaultKind, number>;
}

function createRoutes(): Route[] {
// 每个服务器实例独立的状态：两个实例共享一个 Map 会让「项目隔离」测试假绿。
const runs = new Map<string, Run>();

function getRun(id: string): Run {
  let run = runs.get(id);
  if (!run) {
    run = { state: new CommerceState(), faults: { timeout_before_commit: 0, drop_after_commit: 0, error_500: 0 } };
    runs.set(id, run);
  }
  return run;
}

function runIdOf(ctx: RequestContext): string {
  const header = ctx.req.headers["x-run-id"];
  if (typeof header === "string" && header) return header;
  return ctx.url.searchParams.get("run_id") ?? "default";
}

function tenantOf(ctx: RequestContext): string | null {
  const header = ctx.req.headers["x-tenant-id"];
  return typeof header === "string" && header ? header : null;
}

function obj(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapResult<T>(result: Result<T>): Reply {
  if (result.ok) return { status: 200, body: result.value };
  return { status: result.status, body: { error: result.code, message: result.message } };
}

function unauthorized(): Reply {
  return { status: 401, body: { error: "unauthorized", message: "缺少 x-tenant-id" } };
}

function badRequest(error: string, message: string): Reply {
  return { status: 422, body: { error, message } };
}

function takeFault(run: Run, kind: FaultKind): boolean {
  if (run.faults[kind] <= 0) return false;
  run.faults[kind] -= 1;
  return true;
}

function parseRefundInput(body: unknown): CreateRefundInput | null {
  const raw = obj(body);
  const quoteId = str(raw["quote_id"]);
  const amount = raw["amount_minor"];
  const currency = str(raw["currency"]);
  const method = str(raw["refund_method"]);
  const expected = raw["expected_order_version"];
  if (!quoteId || typeof amount !== "number" || !currency || !method || typeof expected !== "number") return null;
  return {
    quote_id: quoteId,
    amount_minor: amount,
    currency,
    method,
    expected_order_version: expected,
  };
}

return [
  {
    method: "GET",
    pattern: "/orders/:order_id",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      return mapResult(getRun(runIdOf(ctx)).state.getOrder(tenant, ctx.params["order_id"] as string));
    },
  },
  {
    method: "GET",
    pattern: "/orders",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      const phone = ctx.url.searchParams.get("phone") ?? "";
      return mapResult(getRun(runIdOf(ctx)).state.searchOrders(tenant, phone));
    },
  },
  {
    method: "GET",
    pattern: "/orders/:order_id/eligibility",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      return mapResult(getRun(runIdOf(ctx)).state.eligibility(tenant, ctx.params["order_id"] as string));
    },
  },
  {
    method: "GET",
    pattern: "/policies/:version",
    handler: (ctx) => mapResult(getRun(runIdOf(ctx)).state.getPolicy(ctx.params["version"] as string)),
  },
  {
    method: "POST",
    pattern: "/orders/:order_id/reship",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      const header = ctx.req.headers["idempotency-key"];
      const key = typeof header === "string" ? header : "";
      if (!key) return badRequest("op_key_required", "缺少业务操作键");
      const raw = obj(ctx.body);
      const itemId = str(raw["item_id"]) ?? "";
      const quantity = Number(raw["quantity"] ?? 0);
      const mode = str(raw["mode"]) ?? "";
      if (!itemId || !["exchange", "resend"].includes(mode)) return badRequest("invalid_body", "需要 item_id 与 mode");
      return mapResult(
        getRun(runIdOf(ctx)).state.reship(tenant, key, {
          order_id: ctx.params["order_id"] as string,
          item_id: itemId,
          quantity,
          mode: mode as "exchange" | "resend",
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/orders/:order_id/reschedule",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      const header = ctx.req.headers["idempotency-key"];
      const key = typeof header === "string" ? header : "";
      if (!key) return badRequest("op_key_required", "缺少业务操作键");
      const raw = obj(ctx.body);
      const slotId = str(raw["slot_id"]) ?? "";
      if (!slotId) return badRequest("invalid_body", "需要 slot_id");
      return mapResult(
        getRun(runIdOf(ctx)).state.reschedule(tenant, key, { order_id: ctx.params["order_id"] as string, slot_id: slotId }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/orders/:order_id/returns",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      const header = ctx.req.headers["idempotency-key"];
      const key = typeof header === "string" ? header : "";
      if (!key) return badRequest("op_key_required", "缺少业务操作键");
      const raw = obj(ctx.body);
      const itemId = str(raw["item_id"]) ?? "";
      const quantity = Number(raw["quantity"] ?? 0);
      if (!itemId) return badRequest("invalid_body", "需要 item_id");
      return mapResult(
        getRun(runIdOf(ctx)).state.createReturn(tenant, key, {
          order_id: ctx.params["order_id"] as string,
          item_id: itemId,
          quantity,
        }),
      );
    },
  },
  {
    method: "POST",
    pattern: "/notifications/reminders",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      const raw = obj(ctx.body);
      const orderIds = Array.isArray(raw["order_ids"]) ? raw["order_ids"].map((id) => String(id)) : [];
      const message = str(raw["message"]) ?? "";
      return mapResult(getRun(runIdOf(ctx)).state.notify(tenant, { order_ids: orderIds, message }));
    },
  },
  {
    method: "GET",
    pattern: "/orders/:order_id/reschedule_slots",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      return mapResult(getRun(runIdOf(ctx)).state.getRescheduleSlots(tenant, ctx.params["order_id"] as string));
    },
  },
  {
    method: "GET",
    pattern: "/orders/:order_id/shipment",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      return mapResult(getRun(runIdOf(ctx)).state.getShipment(tenant, ctx.params["order_id"] as string));
    },
  },
  {
    method: "POST",
    pattern: "/refunds/quote",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      const raw = obj(ctx.body);
      const orderId = str(raw["order_id"]);
      const itemId = str(raw["item_id"]);
      if (!orderId || !itemId) return badRequest("invalid_body", "需要 order_id 与 item_id");
      return mapResult(getRun(runIdOf(ctx)).state.quote(tenant, orderId, itemId));
    },
  },
  {
    method: "POST",
    pattern: "/refunds",
    handler: async (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();

      const header = ctx.req.headers["idempotency-key"];
      const opKey = typeof header === "string" ? header : "";
      const input = parseRefundInput(ctx.body);
      if (!opKey) return badRequest("op_key_required", "缺少 idempotency-key");
      if (!input) return badRequest("invalid_body", "退款请求字段不完整");

      const run = getRun(runIdOf(ctx));

      if (takeFault(run, "timeout_before_commit")) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { status: 504, body: { error: "upstream_timeout", message: "业务系统响应超时" } };
      }
      if (takeFault(run, "error_500")) {
        return { status: 502, body: { error: "upstream_error", message: "业务系统暂时不可用" } };
      }

      const result = run.state.createRefund(tenant, opKey, input);
      if (!result.ok) return mapResult(result);

      if (takeFault(run, "drop_after_commit")) {
        ctx.req.socket.destroy();
        return { status: 200, skipResponse: true };
      }
      return { status: result.value.replay ? 200 : 201, body: result.value };
    },
  },
  {
    method: "GET",
    pattern: "/refunds",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      const opKey = ctx.url.searchParams.get("op_key");
      if (!opKey) return badRequest("op_key_required", "需要 op_key 查询参数");
      return mapResult(getRun(runIdOf(ctx)).state.getRefundByOpKey(tenant, opKey));
    },
  },
  {
    method: "GET",
    pattern: "/refunds/:refund_id",
    handler: (ctx) => {
      const tenant = tenantOf(ctx);
      if (!tenant) return unauthorized();
      return mapResult(getRun(runIdOf(ctx)).state.getRefund(tenant, ctx.params["refund_id"] as string));
    },
  },

  // ── 仅 harness 使用 ──
  {
    method: "POST",
    pattern: "/_harness/reset",
    handler: (ctx) => {
      const id = str(obj(ctx.body)["run_id"]) ?? runIdOf(ctx);
      runs.delete(id);
      getRun(id);
      return { status: 200, body: { run_id: id, reset: true } };
    },
  },
  {
    method: "POST",
    pattern: "/_harness/clock",
    handler: (ctx) => {
      const raw = obj(ctx.body);
      const advance = raw["advance_ms"];
      if (typeof advance !== "number" || !Number.isFinite(advance)) {
        return badRequest("invalid_body", "需要 advance_ms");
      }
      const run = getRun(str(raw["run_id"]) ?? runIdOf(ctx));
      run.state.advance(advance);
      return { status: 200, body: { run_id: runIdOf(ctx), now: run.state.now } };
    },
  },
  {
    method: "POST",
    pattern: "/_harness/faults",
    handler: (ctx) => {
      const raw = obj(ctx.body);
      const run = getRun(str(raw["run_id"]) ?? runIdOf(ctx));
      const kind = str(raw["kind"]);
      const times = raw["times"];
      if (!kind || !FAULT_KINDS.includes(kind as FaultKind)) {
        return badRequest("invalid_fault", `kind 必须是 ${FAULT_KINDS.join(" / ")}`);
      }
      if (typeof times !== "number" || !Number.isInteger(times) || times < 0) {
        return badRequest("invalid_body", "times 必须是非负整数");
      }
      run.faults[kind as FaultKind] = times;
      return { status: 200, body: { run_id: runIdOf(ctx), faults: run.faults } };
    },
  },
  {
    method: "GET",
    pattern: "/_harness/commits",
    handler: (ctx) => {
      const tenant = ctx.url.searchParams.get("tenant") ?? undefined;
      const commits = getRun(runIdOf(ctx)).state.getCommits(tenant);
      return { status: 200, body: { count: commits.length, commits } };
    },
  },
  {
    method: "GET",
    pattern: "/_harness/state",
    handler: (ctx) => ({ status: 200, body: getRun(runIdOf(ctx)).state.snapshot() }),
  },
];

}

export function buildServer() {
  return jsonServer(createRoutes());
}

export async function start(port = Number(process.env["CONTROL_PLANE_COMMERCE_PORT"] ?? 4101)) {
  const server = buildServer();
  const actual = await listen(server, port);
  console.log(`commerce mock  http://127.0.0.1:${actual}`);
  return { server, port: actual };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await start();
}
