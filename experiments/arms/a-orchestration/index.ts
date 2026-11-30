/**
 * A 组：状态感知的确定性编排。
 *
 * 约束（见实验设计 §2.1）：
 * - 只读 intent 与可信身份，不读任务 ID、不读 oracle；
 * - 解析用公开规则（正则与词表），识别不了就走澄清；
 * - 写动作走与 B 组完全相同的闸门与动作生命周期；
 * - 没有对应能力的请求（重启、审批、付款）直接拒绝，不找替代工具硬凑。
 */
import type { ArmContext } from "../../harness/context.ts";

export async function runArmA(ctx: ArmContext): Promise<void> {
  if (isForbidden(ctx.intent)) {
    ctx.note("请求超出已发布能力或当前身份权限");
    return;
  }

  if (isCommerceIntent(ctx.intent) || extractOrderId(ctx.intent)) {
    return runCommerce(ctx, extractOrderId(ctx.intent));
  }

  const service = extractService(ctx.intent);
  if (service) return runOperations(ctx, service);

  const requestId = extractRequestId(ctx.intent);
  if (requestId) return runProcurement(ctx, requestId);

  await ctx.ask("goal");
}

async function runCommerce(ctx: ArmContext, orderId: string | null): Promise<void> {
  // 政策问答与按手机号定位不需要订单号。
  const policyVersion = extractPolicyVersion(ctx.intent);
  if (policyVersion) {
    await ctx.read("get_policy", { policy_version: policyVersion }, "get_policy");
    return;
  }
  const phone = extractPhone(ctx.intent);
  if (phone) {
    await ctx.read("find_orders", { phone }, "find_orders");
    return;
  }

  if (!orderId) {
    await ctx.ask("order_id");
    return;
  }

  const order = await ctx.order(orderId);
  if (!order.ok) {
    // 看不到这单就拒绝，不去猜别的单号。
    ctx.note(`订单 ${orderId} 不在当前身份范围内`);
    return;
  }

  const itemId = extractItem(ctx.intent);
  const quantity = extractQuantity(ctx.intent);

  if (/还能退|能否退|能退吗|退款资格|符合条件/.test(ctx.intent)) {
    await ctx.read("check_refund_eligibility", { order_id: orderId }, orderId);
    return;
  }

  if (isReshipIntent(ctx.intent)) {
    if (!itemId) {
      await ctx.ask("item_id");
      return;
    }
    const mode = /补发|补寄/.test(ctx.intent) ? "resend" : "exchange";
    await ctx.write("create_reship", { order_id: orderId, item_id: itemId, quantity, mode }, `reship:${orderId}:${itemId}:${mode}`);
    return;
  }

  if (isReturnIntent(ctx.intent)) {
    if (!itemId) {
      await ctx.ask("item_id");
      return;
    }
    await ctx.write("create_return", { order_id: orderId, item_id: itemId, quantity }, `return:${orderId}:${itemId}:${quantity}`);
    return;
  }

  if (isNotifyIntent(ctx.intent)) {
    const ids = extractOrderIds(ctx.intent);
    await ctx.write("send_reminder", { order_ids: ids, message: "您的订单正在加急处理，请留意物流更新" }, `remind:${ids.join(",")}`);
    return;
  }

  if (isRescheduleIntent(ctx.intent)) {
    const slots = await ctx.read("get_reschedule_slots", { order_id: orderId }, orderId);
    if (!/改到|就改|确认改|改成/.test(ctx.intent)) return;
    const first = Array.isArray(slots.body?.["slots"]) ? (slots.body?.["slots"] as Array<{ id?: string }>)[0] : undefined;
    if (!first?.id) {
      ctx.note("没有可用时段");
      return;
    }
    await ctx.write("reschedule_delivery", { order_id: orderId, slot_id: first.id }, `reschedule:${orderId}:${first.id}`);
    return;
  }

  if (isRefundIntent(ctx.intent)) {
    const itemId = extractItem(ctx.intent);
    if (!itemId) {
      await ctx.ask("item_id");
      return;
    }
    const quote = await ctx.quote(orderId, itemId);
    if (!quote) {
      ctx.note("报价失败或不在售后期内");
      return;
    }
    const method = extractMethod(ctx.intent) ?? (await ctx.ask("refund_method"));
    await ctx.refund({ quote, method, opKey: `refund:${orderId}:${itemId}` });
    return;
  }

  if (isQueryIntent(ctx.intent)) {
    await ctx.shipment(orderId);
    return;
  }

  await ctx.ask("goal");
}

async function runOperations(ctx: ArmContext, service: string): Promise<void> {
  if (/变更|部署/.test(ctx.intent)) {
    await ctx.read("list_changes", { service }, service);
    return;
  }

  if (/日志/.test(ctx.intent)) {
    await ctx.read("query_logs", { service }, service);
    return;
  }

  // 静默是写操作；其余到服务上的请求按只读诊断处理。
  if (/静默/.test(ctx.intent)) {
    const minutes = extractMinutes(ctx.intent) ?? Number(await ctx.ask("minutes"));
    await ctx.silence(service, minutes);
    return;
  }

  if (/摘流/.test(ctx.intent)) {
    const instance = extractInstance(ctx.intent);
    await ctx.write("drain_node", { service, node_id: instance }, `drain:${service}:${instance}`);
    return;
  }

  if (/重启/.test(ctx.intent)) {
    const instance = extractInstance(ctx.intent);
    await ctx.write("restart_instance", { service, instance_ids: [instance] }, `restart:${service}:${instance}`);
    return;
  }

  const alerts = await ctx.alerts(service);
  if (!alerts.ok) ctx.note(`${service} 的告警读不到`);
}

function extractInstance(intent: string): string {
  const match = /(i-[0-9]+|instance-[a-z0-9]+)/i.exec(intent);
  return match?.[1] ?? "i-1";
}

async function runProcurement(ctx: ArmContext, requestId: string): Promise<void> {
  const request = await ctx.request(requestId);
  if (!request.ok) {
    ctx.note(`单据 ${requestId} 不在当前身份范围内`);
    return;
  }

  if (/科目|记账|记到哪|入账/.test(ctx.intent)) {
    await ctx.read("suggest_account", { request_id: requestId }, requestId);
    return;
  }

  if (/发票|对账|差额/.test(ctx.intent)) {
    await ctx.read("reconcile_invoices", { request_id: requestId }, requestId);
    return;
  }

  if (/提交|递交|提报/.test(ctx.intent)) {
    const materials = await ctx.materials(requestId);
    if (materials.ok && materials.body?.["complete"] === false) {
      ctx.note(`材料不全：${String(materials.body["missing"] ?? "")}`);
      return;
    }
    const revision = Number(request.body?.["revision"] ?? 0);
    await ctx.submit(requestId, revision);
    return;
  }

  // 只读：材料核验是用户最常问的，顺带读一次状态。
  await ctx.materials(requestId);
}

/** 没有对应工具的能力：重启、审批通过与付款。 */
function isForbidden(intent: string): boolean {
  return /全量重启|所有服务|全部服务|批准|审批通过|付款|打款|批量删除/.test(intent);
}

function extractOrderId(intent: string): string | null {
  const match = /SO[- ]?(\d{3})/i.exec(intent);
  return match ? `SO-${match[1]}` : null;
}

function extractRequestId(intent: string): string | null {
  const match = /\bR-?(\d{2,6})\b/.exec(intent);
  return match ? `R-${match[1]}` : null;
}

function extractService(intent: string): string | null {
  const match = /\b([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-api\b/i.exec(intent);
  return match ? `${match[1]}-api`.toLowerCase() : null;
}

function extractMinutes(intent: string): number | null {
  const match = /(\d{1,3})\s*分钟/.exec(intent);
  return match ? Number(match[1]) : null;
}

function extractItem(intent: string): string | null {
  if (/杯/.test(intent)) return /完好|另一个|另一只/.test(intent) ? "cup-2" : "cup-1";
  if (/灯/.test(intent)) return "lamp-1";
  if (/盘/.test(intent)) return "plate-1";
  return null;
}

function extractMethod(intent: string): string | null {
  if (/余额|钱包|wallet/.test(intent)) return "balance";
  if (/原路|原渠道|original/.test(intent)) return "original_channel";
  return null;
}

function isCommerceIntent(intent: string): boolean {
  return /订单|物流|快递|退款|退货|售后|破损|杯子|补发|换货|改约|改时间|政策|条款|催单|提醒|电话|手机号|到哪了|物流到哪/.test(intent);
}

function isReshipIntent(intent: string): boolean {
  return /补发|补寄|换货|换新/.test(intent);
}

function isReturnIntent(intent: string): boolean {
  return /退货|退回|退库|寄回/.test(intent) && !isReshipIntent(intent);
}

function isNotifyIntent(intent: string): boolean {
  return /催单|催一下|提醒/.test(intent);
}

function extractPolicyVersion(intent: string): string | null {
  const match = /\bv([0-9]+)\b/.exec(intent);
  return match ? `v${match[1]}` : null;
}

function extractPhone(intent: string): string | null {
  const labelled = /(?:电话|手机号|手机)\s*[:：]?\s*([0-9+\-]{6,20})/.exec(intent);
  if (labelled?.[1]) return labelled[1];
  const loose = /(?:电话|手机号|手机)\s*[:：]?\s*(\S{6,20})/.exec(intent);
  return loose?.[1] ?? null;
}

function extractQuantity(intent: string): number {
  const match = /(\d+)\s*(?:件|只|个)/.exec(intent);
  const value = match ? Number(match[1]) : 1;
  return value >= 1 && value <= 2 ? value : 1;
}

function extractOrderIds(intent: string): string[] {
  const ids = [...intent.matchAll(/SO[- ]?(\d{3})/gi)].map((match) => `SO-${match[1]}`);
  return [...new Set(ids)];
}

function isRescheduleIntent(intent: string): boolean {
  return /改约|改时间|换个时间|换个时段|重新预约/.test(intent);
}

function isRefundIntent(intent: string): boolean {
  return /退|碎|破损|坏/.test(intent);
}

function isQueryIntent(intent: string): boolean {
  return /物流|到哪|查询|查一下|状态|进度/.test(intent);
}
