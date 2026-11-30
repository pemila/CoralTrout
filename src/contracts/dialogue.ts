/**
 * 对话与执行侧契约（M0 定稿，M3/M5 实现）。
 *
 * 这几条不是命名习惯，是评审点名的执行语义，实现时必须落到约束上：
 * - `Action.opKey` 由服务端生成并持久化，重试、恢复、重启后沿用，不按模型调用 ID 重新生成；
 * - `Approval` 绑定 paramsHash + releaseId + policyVersion，任一变化即失效；
 * - 同一 Action 只能被成功消费一次（条件更新），并发确认只有一个能改到行；
 * - `TaskEvent.seq` 在任务内单调递增，不能靠墙钟时间推断先后；
 * - 结果未知（`unknown`）时停止自动写入，先走 reconciliation。
 */

export type ActionStatus =
  | "proposed"
  | "awaiting_approval"
  | "authorized"
  | "dispatching"
  | "succeeded"
  | "failed"
  | "unknown"
  | "rejected"
  | "denied"
  | "expired"
  | "invalidated";

export type TaskStage =
  | "idle"
  | "clarify"
  | "approval"
  | "executing"
  | "unknown"
  | "completed"
  | "declined"
  | "cancelled"
  | "blocked"
  | "failed"
  | "expired";

/** 会话不绑定单个项目：同一对话可以依次处理不同业务。 */
export interface Conversation {
  id: string;
  tenantId: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
}

/** 一次业务目标；与「实验用例」不同，这是运行中的真实任务。 */
export interface ConversationTask {
  id: string;
  conversationId: string;
  intent: string;
  stage: TaskStage;
  /** 还缺哪个业务字段（商店、单号、服务名），用于恢复澄清 */
  pendingField: string | null;
  actionIds: string[];
  createdAt: string;
  updatedAt: string;
}

/** 服务端给出的路由结论；模型只能提议，目标由服务端核验。 */
export interface RoutingDecision {
  id: string;
  taskId: string;
  candidateToolIds: string[];
  selected: { projectId: string; environmentId: string; releaseId: string; bindingId: string } | null;
  businessObject: { kind: string; id: string } | null;
  outcome: "matched" | "ambiguous" | "denied";
  reason: string | null;
}

/** 澄清或审批：两者都是交互，但只有审批绑定动作。 */
export interface UserInteraction {
  id: string;
  taskId: string;
  actionId: string | null;
  kind: "clarify" | "approval";
  inputSchema: Record<string, unknown>;
  expiresAt: string;
  /** 消费后写入；同一交互重复提交必须被识别 */
  consumedAt: string | null;
  respondedBy: string | null;
  decision: "approved" | "denied" | null;
}

export interface Action {
  id: string;
  taskId: string;
  toolId: string;
  projectId: string;
  environmentId: string;
  releaseId: string;
  bindingId: string;
  /** 业务操作键：跨重试、恢复与重启稳定 */
  opKey: string;
  params: Record<string, unknown>;
  paramsHash: string;
  /** 报价单、资源版本等前置条件；变化即让旧审批失效 */
  resourceVersion: string | null;
  status: ActionStatus;
  createdAt: string;
  updatedAt: string;
}

/** 审批只对一次具体动作、一组具体参数有效。 */
export interface Approval {
  id: string;
  actionId: string;
  userId: string;
  role: string;
  paramsHash: string;
  releaseId: string;
  policyVersion: string;
  expiresAt: string;
  decision: "approve" | "deny";
  consumedAt: string | null;
  createdAt: string;
}

/** 事件按任务单调递增；用户可见事件不携带凭据或内部提示。 */
export interface TaskEvent {
  taskId: string;
  seq: number;
  type:
    | "task_started"
    | "clarify_required"
    | "routing_decided"
    | "approval_required"
    | "action_dispatched"
    | "action_succeeded"
    | "action_failed"
    | "action_unknown"
    | "reconciled"
    | "task_completed"
    | "task_blocked";
  at: string;
  actor: "user" | "system" | "model" | "business_api";
  /** 已脱敏：不出现凭据、内部项目标识或完整原始日志 */
  payload: Record<string, unknown>;
}

/** 下游结果：超限时返回明确错误或分页引用，不返回损坏 JSON。 */
export interface ToolResult {
  ok: boolean;
  opKey: string;
  data: Record<string, unknown> | null;
  error: { code: string; message: string; retryable: boolean } | null;
  resourceVersion: string | null;
  truncated: { returned: number; hint: string } | null;
}
