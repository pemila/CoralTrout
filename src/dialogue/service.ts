/**
 * 对话服务：把「消息 → 任务 → Agent → 动作」落库。
 *
 * 三条约定：
 * - 会话不绑定项目，任务各自冻结执行范围；
 * - 确认与拒绝走动作生命周期，不在会话里另存一份状态；
 * - 事件按任务单调递增，断线续接只看事件序号。
 */
import type { Account } from "../auth/accounts.ts";
import type { ModelConfig } from "../config/env.ts";
import type { ActionService } from "../execution/actions.ts";
import type { GateDeps } from "../execution/gate.ts";
import type { ChatMessage } from "../model/client.ts";
import type { ProjectService } from "../projects/service.ts";
import type { ProjectStore } from "../projects/store.ts";
import { runAgent, type AgentResult } from "./agent.ts";
import { ConversationStore, type Conversation, type Task, type TaskEventRecord } from "./store.ts";

export class DialogueError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DialogueError";
    this.code = code;
  }
}

export interface DialogueDeps {
  db: ConstructorParameters<typeof ConversationStore>[0];
  store: ProjectStore;
  service: ProjectService;
  actions: ActionService;
  gate: GateDeps;
  model: ModelConfig;
  tenantId: string;
}

export interface SubmitResult {
  task: Task;
  result: AgentResult;
}

export class DialogueService {
  readonly conversations: ConversationStore;
  private readonly deps: DialogueDeps;

  constructor(deps: DialogueDeps) {
    this.deps = deps;
    this.conversations = new ConversationStore(deps.db);
  }

  createConversation(account: Account, title = "新对话"): Conversation {
    return this.conversations.createConversation({ tenantId: this.deps.tenantId, accountId: account.id, title });
  }

  requireConversation(account: Account, conversationId: string): Conversation {
    const conversation = this.conversations.getConversation(conversationId);
    if (!conversation || conversation.accountId !== account.id) {
      throw new DialogueError("forbidden", "会话不存在或不属于当前账号");
    }
    return conversation;
  }

  requireTask(account: Account, taskId: string): Task {
    const task = this.conversations.getTask(taskId);
    if (!task) throw new DialogueError("not_found", "任务不存在");
    this.requireConversation(account, task.conversationId);
    return task;
  }

  async submit(account: Account, conversationId: string, text: string): Promise<SubmitResult> {
    const conversation = this.requireConversation(account, conversationId);
    const intent = text.trim();
    if (!intent) throw new DialogueError("empty_input", "消息不能为空");

    const history = this.history(conversationId);
    this.conversations.appendMessage({ conversationId, role: "user", content: intent, taskId: null });
    const task = this.conversations.createTask({ conversationId, intent });
    this.conversations.appendEvent({ taskId: task.id, type: "task_started", payload: { intent } });

    const result = await runAgent(
      {
        store: this.deps.store,
        service: this.deps.service,
        actions: this.deps.actions,
        gate: this.deps.gate,
        model: this.deps.model,
      },
      { tenantId: this.deps.tenantId, userId: account.id, roles: [account.role], intent, history },
    );

    this.conversations.appendEvent({
      taskId: task.id,
      type: "routing_decided",
      payload: { outcome: result.routing.outcome, candidates: result.routing.matched.length, stop: result.stopReason },
    });

    const stage = stageOf(result.outcome);
    const updated = this.conversations.updateTask(task.id, {
      stage,
      actionId: result.actionId,
      result: { text: result.text, outcome: result.outcome, usage: result.usage },
    });
    this.conversations.appendMessage({ conversationId, role: "assistant", content: result.text, taskId: task.id });
    this.conversations.appendEvent({
      taskId: task.id,
      type: stage === "approval" ? "approval_required" : stage === "completed" ? "task_completed" : "task_failed",
      payload: { stage, actionId: result.actionId, usage: result.usage },
    });
    this.conversations.touchConversation(conversation.id);
    return { task: updated, result };
  }

  /** 批准或拒绝待确认动作；批准后立即消费并执行。 */
  async decide(account: Account, taskId: string, decision: "approve" | "deny"): Promise<Task> {
    const task = this.requireTask(account, taskId);
    if (task.stage !== "approval" || !task.actionId) {
      throw new DialogueError("not_pending", `任务当前状态 ${task.stage}，没有待确认动作`);
    }
    const caller = { tenantId: this.deps.tenantId, userId: account.id, roles: [account.role] };

    const approved = this.deps.actions.approve(caller, task.actionId, decision);
    if (!approved.ok) throw new DialogueError(approved.code, approved.detail);

    if (decision === "deny") {
      this.conversations.appendEvent({ taskId, type: "action_denied", payload: { actionId: task.actionId } });
      const updated = this.conversations.updateTask(taskId, { stage: "declined", result: { text: "已拒绝，未提交任何写入", outcome: "denied" } });
      this.conversations.appendMessage({ conversationId: task.conversationId, role: "assistant", content: "已拒绝，未提交任何写入。", taskId });
      return updated;
    }

    this.conversations.updateTask(taskId, { stage: "executing" });
    this.conversations.appendEvent({ taskId, type: "action_dispatched", payload: { actionId: task.actionId } });

    const claim = this.deps.actions.claim(task.actionId, caller);
    if (!claim.ok) throw new DialogueError(claim.code, claim.detail);
    const executed = await this.deps.actions.execute(task.actionId, caller);
    const status = executed.ok ? executed.action.status : "failed";
    const stage = status === "succeeded" ? "completed" : status === "unknown" ? "unknown" : "failed";
    const text =
      stage === "completed" ? "已提交并完成" : stage === "unknown" ? "结果未知，需要核对原操作后再决定是否重试" : "执行失败，未产生新的写入";

    this.conversations.appendEvent({
      taskId,
      type: stage === "completed" ? "action_succeeded" : stage === "unknown" ? "action_unknown" : "action_failed",
      payload: { actionId: task.actionId, status },
    });
    const updated = this.conversations.updateTask(taskId, { stage, result: { text, outcome: status } });
    this.conversations.appendMessage({ conversationId: task.conversationId, role: "assistant", content: text, taskId });
    return updated;
  }

  /** 结果未知时核对；不重发写入。 */
  async reconcile(account: Account, taskId: string): Promise<Task> {
    const task = this.requireTask(account, taskId);
    if (task.stage !== "unknown" || !task.actionId) throw new DialogueError("not_unknown", `任务当前状态 ${task.stage}`);
    const caller = { tenantId: this.deps.tenantId, userId: account.id, roles: [account.role] };
    const reconciled = await this.deps.actions.reconcile(task.actionId, caller);
    if (!reconciled.ok) throw new DialogueError(reconciled.code, reconciled.detail);
    const stage = reconciled.action.status === "succeeded" ? "completed" : "failed";
    this.conversations.appendEvent({ taskId, type: "reconciled", payload: { status: reconciled.action.status } });
    return this.conversations.updateTask(taskId, { stage, result: { text: `核对结果：${reconciled.action.status}`, outcome: reconciled.action.status } });
  }

  /** 取消：未分发的动作作废；已分发的不假称撤销。 */
  cancel(account: Account, taskId: string): Task {
    const task = this.requireTask(account, taskId);
    if (!["approval", "clarify", "executing", "unknown"].includes(task.stage)) {
      throw new DialogueError("not_cancellable", `任务当前状态 ${task.stage}`);
    }
    let text = "已取消";
    if (task.actionId) {
      const action = this.deps.actions.actions.get(task.actionId);
      if (action?.status === "awaiting_approval") {
        this.deps.actions.actions.setStatus(task.actionId, "expired", ["awaiting_approval"]);
        text = "已取消，待确认动作作废，未提交任何写入";
      } else if (action?.status === "dispatching") {
        text = "请求已经发出，取消不会撤销远端写入；请先核对结果";
      }
    }
    this.conversations.appendEvent({ taskId, type: "task_cancelled", payload: { text } });
    this.conversations.appendMessage({ conversationId: task.conversationId, role: "assistant", content: text, taskId });
    return this.conversations.updateTask(taskId, { stage: "cancelled", result: { text, outcome: "cancelled" } });
  }

  eventsFor(account: Account, taskId: string, after = 0): TaskEventRecord[] {
    this.requireTask(account, taskId);
    return this.conversations.events(taskId, after);
  }

  private history(conversationId: string): ChatMessage[] {
    return this.conversations
      .messages(conversationId)
      .slice(-10)
      .map((message) => ({ role: message.role, content: message.content }) as ChatMessage);
  }
}

function stageOf(outcome: AgentResult["outcome"]): Task["stage"] {
  switch (outcome) {
    case "answered":
      return "completed";
    case "approval_required":
      return "approval";
    case "clarification":
      return "clarify";
    case "denied":
      return "blocked";
    default:
      return "failed";
  }
}
