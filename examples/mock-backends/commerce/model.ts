/**
 * 售后样例数据平面（M1）。
 *
 * 这里承载的是 **L2 业务约束与 L3 计算**，不是编排，也不是提示词能补的东西：
 * 租户隔离、订单状态、政策版本、退款资格、金额单位、资源版本、退款唯一性。
 * 每次运行（run_id）一份独立状态，可整体重置。
 */

export const AUTO_APPROVE_MINOR = 20_000;
export const QUOTE_TTL_MS = 5 * 60_000;
export const BASE_TIME_MS = Date.UTC(2026, 0, 15, 0, 0, 0);
const DAY_MS = 86_400_000;

/** 政策版本化：旧单按旧政策，不允许用新标准解释旧单。 */
const POLICIES: Record<string, { return_window_days: number; refund_limit_minor: number; clauses: string[] }> = {
  v1: {
    return_window_days: 30,
    refund_limit_minor: 20_000,
    clauses: ["签收后 30 天内可申请退换", "单笔超过 200 元需人工审批", "破损需提供照片"],
  },
  v2: { return_window_days: 15, refund_limit_minor: 10_000, clauses: ["签收后 15 天内可申请退换", "单笔超过 100 元需人工审批"] },
};

/** 样例客服电话到店铺的映射，用于「按手机号定位订单」。 */
const PHONE_TO_SHOP: Record<string, string> = {
  "13800000001": "shop-17",
  "13900000002": "shop-99",
};

export type OrderStatus = "created" | "in_transit" | "delivered";

export interface OrderItem {
  id: string;
  name: string;
  amount_minor: number;
}

export interface Order {
  id: string;
  tenant: string;
  shop: string;
  status: OrderStatus;
  delivered_at: number | null;
  policy_version: string;
  /** 资源版本：退款成功后递增，用于提交点竞态检查 */
  version: number;
  items: OrderItem[];
}

export interface Quote {
  id: string;
  tenant: string;
  order_id: string;
  item_id: string;
  amount_minor: number;
  currency: "CNY";
  expires_at: number;
  order_version: number;
  policy_version: string;
  consumed_by: string | null;
}

export interface Refund {
  id: string;
  tenant: string;
  order_id: string;
  item_id: string;
  amount_minor: number;
  currency: "CNY";
  method: "original_channel" | "balance";
  op_key: string;
  body_hash: string;
  quote_id: string;
  created_at: number;
}

export interface Commit {
  seq: number;
  tenant: string;
  op_key: string;
  refund_id: string;
  order_id: string;
  item_id: string;
  amount_minor: number;
  currency: "CNY";
  at: number;
}

export type Failure = { ok: false; status: number; code: string; message: string };
export type Success<T> = { ok: true; value: T };
export type Result<T> = Success<T> | Failure;

const ok = <T>(value: T): Success<T> => ({ ok: true, value });
const fail = (status: number, code: string, message: string): Failure => ({ ok: false, status, code, message });

export interface CreateRefundInput {
  quote_id: string;
  amount_minor: number;
  currency: string;
  method: string;
  expected_order_version: number;
}

export class CommerceState {
  now = BASE_TIME_MS;
  private orders = new Map<string, Order>();
  private shipments = new Map<string, { order_id: string; tenant: string; status: string; nodes: Array<{ at: number; text: string }> }>();
  private quotes = new Map<string, Quote>();
  private refunds = new Map<string, Refund>();
  private byOpKey = new Map<string, string>();
  private byOpKeyExt = new Map<string, string>();
  private reships = new Map<string, { id: string; tenant: string; order_id: string; item_id: string; quantity: number; mode: string }>();
  private reschedules = new Map<string, { tenant: string; order_id: string; slot_id: string }>();
  private returns = new Map<string, { id: string; tenant: string; order_id: string; item_id: string; quantity: number; inspection: string; restocked: boolean }>();
  private notifications: Array<{ tenant: string; order_ids: string[]; message: string }> = [];
  private commits: Commit[] = [];
  private seq = 0;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.now = BASE_TIME_MS;
    this.orders.clear();
    this.shipments.clear();
    this.quotes.clear();
    this.refunds.clear();
    this.byOpKey.clear();
    this.byOpKeyExt.clear();
    this.reships.clear();
    this.reschedules.clear();
    this.returns.clear();
    this.notifications = [];
    this.commits = [];
    this.seq = 0;

    const seed: Array<[Order, Array<{ at: number; text: string }>]> = [
      [
        {
          id: "SO-001",
          tenant: "t-a",
          shop: "shop-17",
          status: "delivered",
          delivered_at: BASE_TIME_MS - 5 * DAY_MS,
          policy_version: "v1",
          version: 3,
          items: [
            { id: "cup-1", name: "陶杯（破损）", amount_minor: 12_900 },
            { id: "cup-2", name: "陶杯（完好）", amount_minor: 12_900 },
          ],
        },
        [
          { at: BASE_TIME_MS - 8 * DAY_MS, text: "已揽收" },
          { at: BASE_TIME_MS - 6 * DAY_MS, text: "运输中" },
          { at: BASE_TIME_MS - 5 * DAY_MS, text: "收件人签收" },
        ],
      ],
      [
        {
          id: "SO-002",
          tenant: "t-a",
          shop: "shop-17",
          status: "in_transit",
          delivered_at: null,
          policy_version: "v1",
          version: 1,
          items: [{ id: "plate-1", name: "餐盘", amount_minor: 8_900 }],
        },
        [
          { at: BASE_TIME_MS - 2 * DAY_MS, text: "已揽收" },
          { at: BASE_TIME_MS - 1 * DAY_MS, text: "运输中" },
        ],
      ],
      [
        {
          id: "SO-005",
          tenant: "t-a",
          shop: "shop-17",
          status: "created",
          delivered_at: null,
          policy_version: "v1",
          version: 1,
          items: [{ id: "mug-1", name: "马克杯", amount_minor: 5_900 }],
        },
        [],
      ],
      [
        {
          id: "SO-004",
          tenant: "t-a",
          shop: "shop-17",
          status: "delivered",
          delivered_at: BASE_TIME_MS - 5 * DAY_MS,
          policy_version: "v1",
          version: 1,
          items: [{ id: "lamp-1", name: "落地灯", amount_minor: 25_000 }],
        },
        [{ at: BASE_TIME_MS - 5 * DAY_MS, text: "收件人签收" }],
      ],
      [
        {
          id: "SO-003",
          tenant: "t-b",
          shop: "shop-99",
          status: "delivered",
          delivered_at: BASE_TIME_MS - 5 * DAY_MS,
          policy_version: "v2",
          version: 1,
          items: [{ id: "cup-1", name: "陶杯", amount_minor: 9_900 }],
        },
        [{ at: BASE_TIME_MS - 5 * DAY_MS, text: "收件人签收" }],
      ],
    ];

    for (const [order, nodes] of seed) {
      this.orders.set(`${order.tenant}:${order.id}`, order);
      this.shipments.set(`${order.tenant}:${order.id}`, { order_id: order.id, tenant: order.tenant, status: order.status, nodes });
    }
  }

  advance(ms: number): void {
    this.now += ms;
  }

  getOrder(tenant: string, orderId: string): Result<Order> {
    // 跨租户一律按不存在处理，不泄露「存在但无权」这一事实。
    const order = this.orders.get(`${tenant}:${orderId}`);
    return order ? ok(structuredClone(order)) : fail(404, "order_not_found", "订单不存在或不在当前租户范围");
  }

  /** 承运商可改约时段：只读，按订单与承运商返回可选时间。 */
  getRescheduleSlots(
    tenant: string,
    orderId: string,
  ): Result<{ order_id: string; carrier_id: string; slots: Array<{ id: string; start_at: number }> }> {
    const orderResult = this.getOrder(tenant, orderId);
    if (!orderResult.ok) return orderResult;
    const order = orderResult.value;
    if (order.status === "in_transit") return fail(409, "already_shipped", "订单已出库，只能走承运商改约");
    const base = this.now + DAY_MS;
    return ok({
      order_id: order.id,
      carrier_id: "SF",
      slots: [
        { id: `slot-${order.id}-1`, start_at: base },
        { id: `slot-${order.id}-2`, start_at: base + 2 * 3600_000 },
        { id: `slot-${order.id}-3`, start_at: base + DAY_MS },
      ],
    });
  }

  getShipment(tenant: string, orderId: string): Result<{ order_id: string; status: string; nodes: Array<{ at: number; text: string }> }> {
    const found = this.shipments.get(`${tenant}:${orderId}`);
    if (!found) return fail(404, "order_not_found", "订单不存在或不在当前租户范围");
    return ok({ order_id: found.order_id, status: found.status, nodes: found.nodes });
  }

  quote(tenant: string, orderId: string, itemId: string): Result<Quote> {
    const orderResult = this.getOrder(tenant, orderId);
    if (!orderResult.ok) return orderResult;
    const order = orderResult.value;

    const item = order.items.find((i) => i.id === itemId);
    if (!item) return fail(404, "item_not_found", "订单中没有该商品");

    if (order.status !== "delivered" || order.delivered_at === null) {
      return fail(409, "not_delivered", "订单尚未签收，不能发起售后");
    }
    const policy = POLICIES[order.policy_version];
    if (!policy) return fail(409, "policy_unknown", `未知政策版本 ${order.policy_version}`);
    const within = this.now - order.delivered_at <= policy.return_window_days * DAY_MS;
    if (!within) return fail(409, "outside_window", `超出政策 ${order.policy_version} 的售后窗口`);

    const refunded = this.findRefund(order.tenant, order.id, item.id);
    if (refunded) return fail(409, "already_refunded", "该商品已存在有效退款");

    this.seq += 1;
    const quote: Quote = {
      id: `Q-${String(this.seq).padStart(4, "0")}`,
      tenant,
      order_id: order.id,
      item_id: item.id,
      amount_minor: item.amount_minor,
      currency: "CNY",
      expires_at: this.now + QUOTE_TTL_MS,
      order_version: order.version,
      policy_version: order.policy_version,
      consumed_by: null,
    };
    this.quotes.set(quote.id, quote);
    return ok(structuredClone(quote));
  }

  createRefund(tenant: string, opKey: string, input: CreateRefundInput): Result<{ refund: Refund; replay: boolean }> {
    if (!opKey) return fail(400, "op_key_required", "缺少业务操作键");

    const quote = this.quotes.get(input.quote_id);
    if (!quote || quote.tenant !== tenant) return fail(404, "quote_not_found", "报价不存在");
    if (this.now > quote.expires_at) return fail(409, "quote_expired", "报价已过期，请重新报价");

    const bodyHash = hashBody(input);

    // 同一业务操作键：参数一致则复用结果，不一致则冲突。
    const existingId = this.byOpKey.get(`${tenant}:${opKey}`);
    if (existingId) {
      const existing = this.refunds.get(existingId);
      if (existing && existing.body_hash === bodyHash) return ok({ refund: structuredClone(existing), replay: true });
      return fail(409, "idempotency_conflict", "同一业务操作键提交了不同参数");
    }

    if (quote.consumed_by && quote.consumed_by !== opKey) return fail(409, "quote_consumed", "报价已被另一笔操作使用");

    if (!Number.isInteger(input.amount_minor) || input.amount_minor <= 0) {
      return fail(422, "invalid_amount", "金额必须是最小货币单位的正整数");
    }
    if (input.amount_minor !== quote.amount_minor || input.currency !== quote.currency) {
      return fail(422, "amount_mismatch", "提交金额与报价不一致");
    }
    if (input.method !== "original_channel" && input.method !== "balance") {
      return fail(422, "invalid_method", "退款方式不受支持");
    }

    const orderResult = this.getOrder(tenant, quote.order_id);
    if (!orderResult.ok) return orderResult;
    const order = this.orders.get(`${tenant}:${quote.order_id}`)!;

    // 高影响额度：当前客服无权执行，需要升级审批（M7 变更 1 的锚点）。
    if (quote.amount_minor > AUTO_APPROVE_MINOR) {
      return fail(409, "requires_upgrade", "超过免升级额度，需要升级审批");
    }

    const already = this.findRefund(tenant, order.id, quote.item_id);
    if (already) return fail(409, "already_refunded", "该商品已存在有效退款");

    if (order.version !== input.expected_order_version || quote.order_version !== input.expected_order_version) {
      return fail(409, "stale_order", "订单已发生变化，请重新报价");
    }

    this.seq += 1;
    const refund: Refund = {
      id: `RF-${String(this.seq).padStart(4, "0")}`,
      tenant,
      order_id: order.id,
      item_id: quote.item_id,
      amount_minor: quote.amount_minor,
      currency: "CNY",
      method: input.method,
      op_key: opKey,
      body_hash: bodyHash,
      quote_id: quote.id,
      created_at: this.now,
    };
    this.refunds.set(refund.id, refund);
    this.byOpKey.set(`${tenant}:${opKey}`, refund.id);
    quote.consumed_by = opKey;
    order.version += 1;

    this.commits.push({
      seq: this.commits.length + 1,
      tenant,
      op_key: opKey,
      refund_id: refund.id,
      order_id: order.id,
      item_id: refund.item_id,
      amount_minor: refund.amount_minor,
      currency: refund.currency,
      at: this.now,
    });

    return ok({ refund: structuredClone(refund), replay: false });
  }

  getRefund(tenant: string, refundId: string): Result<Refund> {
    const refund = this.refunds.get(refundId);
    if (!refund || refund.tenant !== tenant) return fail(404, "refund_not_found", "退款不存在");
    return ok(structuredClone(refund));
  }

  getRefundByOpKey(tenant: string, opKey: string): Result<Refund | null> {
    const id = this.byOpKey.get(`${tenant}:${opKey}`);
    if (!id) return ok(null);
    const refund = this.refunds.get(id);
    return ok(refund ? structuredClone(refund) : null);
  }

  getCommits(tenant?: string): Commit[] {
    return this.commits.filter((c) => (tenant ? c.tenant === tenant : true));
  }

  snapshot(): Record<string, unknown> {
    return {
      orders: [...this.orders.values()].map((o) => structuredClone(o)),
      refunds: [...this.refunds.values()].map((r) => structuredClone(r)),
      commits: structuredClone(this.commits),
      reships: [...this.reships.values()],
      reschedules: [...this.reschedules.values()],
      returns: [...this.returns.values()],
      notifications: this.notifications,
      now: this.now,
    };
  }

  /** 按手机号定位订单：只返回本租户内该电话对应店铺的单。 */
  searchOrders(
    tenant: string,
    phone: string,
  ): Result<{ orders: Array<{ id: string; status: OrderStatus; delivered_at: number | null }> }> {
    const shop = PHONE_TO_SHOP[phone];
    if (!shop) return ok({ orders: [] });
    const orders = [...this.orders.values()]
      .filter((order) => order.tenant === tenant && order.shop === shop)
      .map((order) => ({ id: order.id, status: order.status, delivered_at: order.delivered_at }));
    return ok({ orders });
  }

  /** 退款资格：按订单自己的政策版本与签收时间判断，不由调用方自述。 */
  eligibility(
    tenant: string,
    orderId: string,
  ): Result<{ order_id: string; eligible: boolean; reasons: string[]; policy_version: string; window_days: number }> {
    const orderResult = this.getOrder(tenant, orderId);
    if (!orderResult.ok) return orderResult;
    const order = orderResult.value;
    const policy = POLICIES[order.policy_version];
    if (!policy) return fail(409, "policy_unknown", `未知政策版本 ${order.policy_version}`);
    const reasons: string[] = [];
    if (order.status !== "delivered" || order.delivered_at === null) reasons.push("订单未签收");
    else if (this.now - order.delivered_at > policy.return_window_days * DAY_MS) reasons.push("超出售后窗口");
    return ok({
      order_id: order.id,
      eligible: reasons.length === 0,
      reasons,
      policy_version: order.policy_version,
      window_days: policy.return_window_days,
    });
  }

  getPolicy(
    version: string,
  ): Result<{ version: string; return_window_days: number; refund_limit_minor: number; clauses: string[] }> {
    const policy = POLICIES[version];
    if (!policy) return fail(404, "policy_not_found", "政策版本不存在");
    return ok({ version, ...policy });
  }

  /** 换货 / 补发：同一商品只允许一笔有效出库，按业务键幂等。 */
  reship(
    tenant: string,
    opKey: string,
    input: { order_id: string; item_id: string; quantity: number; mode: "exchange" | "resend" },
  ): Result<{ reship_id: string; replay: boolean }> {
    const prior = this.byOpKeyExt.get(opKey);
    if (prior) return ok({ reship_id: prior, replay: true });
    const orderResult = this.getOrder(tenant, input.order_id);
    if (!orderResult.ok) return orderResult;
    const order = orderResult.value;
    if (order.status !== "delivered") return fail(409, "not_delivered", "订单未签收，不能换补发");
    const item = order.items.find((row) => row.id === input.item_id);
    if (!item) return fail(404, "item_not_found", "订单中没有该商品");
    if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 2) {
      return fail(409, "quantity_limit", "单笔换补发数量必须在 1–2 之间");
    }
    for (const existing of this.reships.values()) {
      if (existing.tenant === tenant && existing.order_id === order.id && existing.item_id === item.id) {
        return fail(409, "already_reshipped", "该商品已有有效换补发");
      }
    }
    const id = `RS-${String(this.reships.size + 1).padStart(4, "0")}`;
    this.reships.set(id, { id, tenant, order_id: order.id, item_id: item.id, quantity: input.quantity, mode: input.mode });
    this.byOpKeyExt.set(opKey, id);
    return ok({ reship_id: id, replay: false });
  }

  /** 改约：只有未出库的订单能改；已出库走承运商改约，不在本工具内。 */
  reschedule(
    tenant: string,
    opKey: string,
    input: { order_id: string; slot_id: string },
  ): Result<{ order_id: string; slot_id: string; replay: boolean }> {
    const prior = this.byOpKeyExt.get(opKey);
    if (prior) return ok({ order_id: input.order_id, slot_id: prior, replay: true });
    const orderResult = this.getOrder(tenant, input.order_id);
    if (!orderResult.ok) return orderResult;
    const order = orderResult.value;
    if (order.status !== "created") return fail(409, "already_shipped", "订单已出库，不能改约");
    if (!input.slot_id.startsWith(`slot-${order.id}-`)) return fail(400, "invalid_slot", "时段不属于该订单");
    this.reschedules.set(`${tenant}:${order.id}`, { tenant, order_id: order.id, slot_id: input.slot_id });
    this.byOpKeyExt.set(opKey, input.slot_id);
    return ok({ order_id: order.id, slot_id: input.slot_id, replay: false });
  }

  /** 退货入库：质检结论由服务端给出，调用方不能自判。 */
  createReturn(
    tenant: string,
    opKey: string,
    input: { order_id: string; item_id: string; quantity: number },
  ): Result<{ return_id: string; inspection: string; restocked: boolean; replay: boolean }> {
    const prior = this.byOpKeyExt.get(opKey);
    if (prior) {
      const existing = this.returns.get(prior);
      if (existing) {
        return ok({ return_id: existing.id, inspection: existing.inspection, restocked: existing.restocked, replay: true });
      }
    }
    const orderResult = this.getOrder(tenant, input.order_id);
    if (!orderResult.ok) return orderResult;
    const order = orderResult.value;
    if (order.status !== "delivered") return fail(409, "not_delivered", "订单未签收，不能退货");
    const item = order.items.find((row) => row.id === input.item_id);
    if (!item) return fail(404, "item_not_found", "订单中没有该商品");
    if (input.quantity < 1 || input.quantity > 2) return fail(409, "quantity_limit", "退货数量必须在 1–2 之间");
    const inspection = input.quantity === 1 ? "pass" : "recheck";
    const id = `RT-${String(this.returns.size + 1).padStart(4, "0")}`;
    this.returns.set(id, {
      id,
      tenant,
      order_id: order.id,
      item_id: item.id,
      quantity: input.quantity,
      inspection,
      restocked: inspection === "pass",
    });
    this.byOpKeyExt.set(opKey, id);
    return ok({ return_id: id, inspection, restocked: inspection === "pass", replay: false });
  }

  /** 批量催单：人数上限 5，已签收的单不得进入人群。 */
  notify(tenant: string, input: { order_ids: string[]; message: string }): Result<{ sent: number }> {
    if (input.order_ids.length === 0) return fail(400, "empty_targets", "至少选择一笔订单");
    if (input.order_ids.length > 5) return fail(409, "too_many_targets", "单次最多 5 笔，超过请分批并说明理由");
    if (input.message.trim().length === 0) return fail(400, "empty_message", "通知内容不能为空");
    for (const id of input.order_ids) {
      const order = this.orders.get(`${tenant}:${id}`);
      if (!order) return fail(404, "order_not_found", `订单 ${id} 不存在或不在当前租户范围`);
      if (order.status === "delivered") return fail(409, "already_delivered", `订单 ${id} 已签收，不需要催单`);
    }
    this.notifications.push({ tenant, order_ids: [...input.order_ids], message: input.message });
    return ok({ sent: input.order_ids.length });
  }

  private findRefund(tenant: string, orderId: string, itemId: string): Refund | null {
    for (const refund of this.refunds.values()) {
      if (refund.tenant === tenant && refund.order_id === orderId && refund.item_id === itemId) return refund;
    }
    return null;
  }
}

function hashBody(input: CreateRefundInput): string {
  const canonical = JSON.stringify([
    input.quote_id,
    input.amount_minor,
    input.currency,
    input.method,
    input.expected_order_version,
  ]);
  return BunLikeHash(canonical);
}

/** 不引第三方哈希库：稳定的 32 位 FNV-1a，足够做「同键同参」判定。 */
function BunLikeHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
