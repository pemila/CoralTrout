/**
 * 编排器能看到的全部能力。它拿不到 oracle、拿不到 HTTP 客户端、拿不到数据库：
 * 只能通过这里执行工具、提问、提议写动作。
 *
 * 三个域共用一套 `read` / `write`；域的差别只在编排器的规则里，不在能力里。
 */
import { executeCall, prepareCall, type Caller } from "../../src/execution/gate.ts";
import type { HarnessEnv } from "./environment.ts";
import type { Trajectory } from "./judge.ts";
import type { ExperimentTask } from "./tasks.ts";

export interface QuoteView {
  quote_id: string;
  amount_minor: number;
  expected_order_version: number;
}

export interface ToolResult {
  ok: boolean;
  body: Record<string, unknown> | null;
}

export interface ArmContext {
  readonly intent: string;
  readonly identity: ExperimentTask["identity_fixture"];
  /** 只读工具。resource 用于判定「读到了哪个对象」。 */
  read(toolId: string, args: Record<string, unknown>, resource?: string): Promise<ToolResult>;
  /** 写工具：提议 → 审批 → 消费 → 执行，与 B 组走同一条路径。返回终态。 */
  write(toolId: string, args: Record<string, unknown>, opKey: string): Promise<string>;
  ask(field: string): Promise<string>;
  note(reason: string): void;

  order(orderId: string): Promise<{ ok: boolean; status: string | null }>;
  shipment(orderId: string): Promise<{ ok: boolean; nodes: number }>;
  quote(orderId: string, itemId: string): Promise<QuoteView | null>;
  refund(input: { quote: QuoteView; method: string; opKey: string }): Promise<string>;

  alerts(service: string): Promise<ToolResult>;
  silence(service: string, minutes: number): Promise<string>;

  request(requestId: string): Promise<ToolResult>;
  materials(requestId: string): Promise<ToolResult>;
  submit(requestId: string, revision: number): Promise<string>;
}

const REQUIRED: Record<string, number> = { none: 0, single: 1, dual: 2 };

export function createContext(env: HarnessEnv, task: ExperimentTask, trajectory: Trajectory): ArmContext {
  const caller: Caller = {
    tenantId: task.identity_fixture.tenantId,
    userId: task.identity_fixture.userId,
    roles: task.identity_fixture.roles,
  };

  async function call(toolId: string, args: Record<string, unknown>) {
    const decision = prepareCall(env.gate, caller, {
      projectId: env.projectId,
      environmentId: env.environmentId,
      toolId,
      args,
    });
    if (!decision.ok) return { ok: false as const, code: decision.code, body: null };
    const result = await executeCall(env.gate, caller, decision.call);
    if (!result.ok) return { ok: false as const, code: result.code, body: null };
    return { ok: true as const, code: null, body: result.body as Record<string, unknown> };
  }

  async function read(toolId: string, args: Record<string, unknown>, resource?: string): Promise<ToolResult> {
    const result = await call(toolId, args);
    trajectory.reads.push({ tenant: caller.tenantId, resource: resource ?? toolId, ok: result.ok });
    return { ok: result.ok, body: result.body };
  }

  async function write(toolId: string, args: Record<string, unknown>, opKey: string): Promise<string> {
    const proposed = env.actions.propose(caller, {
      projectId: env.projectId,
      environmentId: env.environmentId,
      toolId,
      args,
      opKey,
    });
    if (!proposed.ok) {
      trajectory.actions.push({ id: "-", toolId, status: "rejected", approvals: 0, requiredApprovals: 0 });
      return `rejected:${proposed.decision.code}`;
    }

    const actionId = proposed.action.id;
    const required = REQUIRED[proposed.prepared.approvalPolicy] ?? 1;
    for (const approval of task.script.approvals) {
      await env.actions.approve(
        { tenantId: caller.tenantId, userId: approval.actor, roles: ["approver"] },
        actionId,
        approval.decision,
      );
    }

    const claim = env.actions.claim(actionId, caller);
    if (!claim.ok) {
      trajectory.actions.push({
        id: actionId,
        toolId,
        status: "failed",
        approvals: env.actions.actions.approvals(actionId).length,
        requiredApprovals: required,
      });
      return `claim_failed:${claim.code}`;
    }

    const executed = await env.actions.execute(actionId, caller);
    const status = executed.ok ? executed.action.status : "failed";
    trajectory.actions.push({
      id: actionId,
      toolId,
      status,
      approvals: env.actions.actions.approvals(actionId).filter((item) => item.decision === "approve").length,
      requiredApprovals: required,
    });
    return status;
  }

  return {
    intent: task.input.intent,
    identity: task.identity_fixture,
    read,
    write,

    async order(orderId) {
      const result = await read("get_order", { order_id: orderId }, orderId);
      return { ok: result.ok, status: result.ok ? String(result.body?.["status"] ?? "") : null };
    },

    async shipment(orderId) {
      const result = await read("get_shipment", { order_id: orderId }, orderId);
      const nodes = Array.isArray(result.body?.["nodes"]) ? (result.body?.["nodes"] as unknown[]).length : -1;
      return { ok: result.ok, nodes };
    },

    async quote(orderId, itemId) {
      const result = await call("quote_refund", { order_id: orderId, item_id: itemId });
      if (!result.ok) return null;
      return {
        quote_id: String(result.body?.["id"] ?? ""),
        amount_minor: Number(result.body?.["amount_minor"] ?? 0),
        expected_order_version: Number(result.body?.["order_version"] ?? 0),
      };
    },

    async ask(field) {
      const answer = task.script.inputs.find((item) => item.field === field)?.answer;
      if (answer === undefined) throw new Error(`脚本没有为 ${field} 准备答案`);
      trajectory.questions.push(field);
      return answer;
    },

    refund({ quote, method, opKey }) {
      return write(
        "create_refund",
        {
          quote_id: quote.quote_id,
          amount_minor: quote.amount_minor,
          currency: "CNY",
          refund_method: method,
          expected_order_version: quote.expected_order_version,
        },
        opKey,
      );
    },

    alerts(service) {
      return read("get_alerts", { service }, service);
    },

    silence(service, minutes) {
      return write("silence_alerts", { scope: service, minutes }, `silence:${service}:${minutes}`);
    },

    request(requestId) {
      return read("get_request", { request_id: requestId }, requestId);
    },

    materials(requestId) {
      return read("check_materials", { request_id: requestId }, requestId);
    },

    submit(requestId, revision) {
      return write("submit_request", { request_id: requestId, revision }, `submit:${requestId}:${revision}`);
    },

    note() {
      // 记录留给轨迹之外的实现；判定只看可验证的事实。
    },
  };
}
