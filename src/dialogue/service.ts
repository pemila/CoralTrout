/**
 * 对话服务：把「消息 → 归属 → 任务 → Agent → 动作」落库。
 *
 * 四条约定：
 * - 会话不绑定项目，任务各自冻结执行范围；
 * - 每条消息先判定归属，再决定续办、新建、查进展或澄清（见 attribution.ts）；
 * - 确认与拒绝走动作生命周期，不在会话里另存一份状态；
 * - 事件按任务单调递增，断线续接只看事件序号；模型返回后按修订号核验。
 */
import type { Account } from "../auth/accounts.ts";
import type { ModelConfig } from "../config/env.ts";
import type { DomainObjectSpec } from "../contracts/domain-package.ts";
import type { ActionService } from "../execution/actions.ts";
import type { GateDeps } from "../execution/gate.ts";
import type { ChatMessage } from "../model/client.ts";
import type { StopReason } from "../model/loop.ts";
import { contentHash } from "../projects/catalog.ts";
import type { ProjectService } from "../projects/service.ts";
import type { ProjectStore } from "../projects/store.ts";
import { routingVocabularyFromStore } from "../routing/catalog.ts";
import { tx } from "../projects/store.ts";
import { runAgent, type AgentOutcome, type AgentResult } from "./agent.ts";
import {
  candidateInfoOf,
  resolveTaskForMessage,
  statusAnswer,
  type AttributionDecision,
  type TaskCandidateInfo,
} from "./attribution.ts";
import {
  appendEvidence,
  deriveMemoryFromTask,
  mergeConditions,
  newMemory,
  type BusinessObject,
  type ExecutionScope,
  type PendingField,
  type TaskEvidence,
  type TaskMemoryRecord,
  type TaskMemoryState,
} from "./memory.ts";
import {
  ConversationStore,
  type Conversation,
  type Message,
  type Task,
  type TaskEventRecord,
  type TaskStage,
  type Turn,
} from "./store.ts";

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

export interface SubmitOptions {
  /** 从任务卡片回复时带上；必须是本会话的任务 */
  replyToTaskId?: string;
  /** 回答某次澄清时带上 */
  clarificationTurnId?: string;
  /** 重试去重：同一 ID 同内容复用原轮次，不同内容返回冲突 */
  clientMessageId?: string;
}

export type SubmitResult =
  | { kind: "task"; decision: "continue" | "new" | "status"; task: Task; result: AgentResult; turnId: string }
  | { kind: "asked"; task: null; question: string; candidates: TaskCandidateInfo[]; turnId: string };

interface TurnSnapshot {
  text: string;
  outcome: AgentOutcome;
  actionId: string | null;
  stopReason: StopReason | null;
  usage: { inputTokens: number; outputTokens: number };
  businessObject: BusinessObject | null;
  stage: TaskStage;
}

const HISTORY_WINDOW = 12;
const ZERO_USAGE = { inputTokens: 0, outputTokens: 0 };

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

  async submit(account: Account, conversationId: string, text: string, options: SubmitOptions = {}): Promise<SubmitResult> {
    const conversation = this.requireConversation(account, conversationId);
    const intent = text.trim();
    if (!intent) throw new DialogueError("empty_input", "消息不能为空");

    // 重试去重：同一轮只分派一次，终态回放原结果。
    if (options.clientMessageId) {
      const existing = this.conversations.turnByClientId(conversationId, options.clientMessageId);
      if (existing) {
        if (existing.contentHash !== contentHash(intent)) {
          throw new DialogueError("idempotency_conflict", "同一个 clientMessageId 带了不同的内容");
        }
        if (existing.state === "running" || existing.state === "created") {
          throw new DialogueError("turn_in_progress", "这一轮还在处理中，请稍后刷新");
        }
        return this.replayTurn(existing);
      }
    }

    const userMessage = this.conversations.appendMessage({ conversationId, role: "user", content: intent, taskId: null });
    const turn = this.conversations.createTurn({
      conversationId,
      userMessageId: userMessage.id,
      clientMessageId: options.clientMessageId ?? null,
      contentHash: contentHash(intent),
    });

    try {
      return await this.dispatch(account, conversation, turn, userMessage, intent, options);
    } catch (error) {
      this.conversations.updateTurn(turn.id, {
        state: "failed",
        result: { text: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  }

  /** 批准或拒绝待确认动作；批准后立即消费并执行。 */
  async decide(account: Account, taskId: string, decision: "approve" | "deny", actionId?: string): Promise<Task> {
    const task = this.requireTask(account, taskId);
    if (task.stage !== "approval" || !task.actionId) {
      throw new DialogueError("not_pending", `任务当前状态 ${task.stage}，没有待确认动作`);
    }
    // 旧卡片：任务已经换成新的提议，这张卡片不能再提交。
    if (actionId && actionId !== task.actionId) {
      throw new DialogueError("stale_action", "这张确认卡片已经失效：任务已有新的提议，请使用最新的卡片");
    }
    const caller = { tenantId: this.deps.tenantId, userId: account.id, roles: [account.role] };

    const approved = this.deps.actions.approve(caller, task.actionId, decision);
    if (!approved.ok) throw new DialogueError(approved.code, approved.detail);

    if (decision === "deny") {
      const updated = tx(this.deps.db, () => {
        this.conversations.touchMemory(taskId);
        this.conversations.appendEvent({ taskId, type: "action_denied", payload: { actionId: task.actionId } });
        const next = this.conversations.updateTask(taskId, { stage: "declined", result: { text: "已拒绝，未提交任何写入", outcome: "denied" } });
        this.conversations.appendMessage({ conversationId: task.conversationId, role: "assistant", content: "已拒绝，未提交任何写入。", taskId });
        return next;
      });
      return updated;
    }

    tx(this.deps.db, () => {
      this.conversations.touchMemory(taskId);
      this.conversations.updateTask(taskId, { stage: "executing" });
      this.conversations.appendEvent({ taskId, type: "action_dispatched", payload: { actionId: task.actionId } });
    });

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
    return tx(this.deps.db, () => {
      this.conversations.touchMemory(taskId);
      this.conversations.appendEvent({ taskId, type: "reconciled", payload: { status: reconciled.action.status } });
      return this.conversations.updateTask(taskId, { stage, result: { text: `核对结果：${reconciled.action.status}`, outcome: reconciled.action.status } });
    });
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
    return tx(this.deps.db, () => {
      this.conversations.touchMemory(taskId);
      this.conversations.appendEvent({ taskId, type: "task_cancelled", payload: { text } });
      this.conversations.appendMessage({ conversationId: task.conversationId, role: "assistant", content: text, taskId });
      return this.conversations.updateTask(taskId, { stage: "cancelled", result: { text, outcome: "cancelled" } });
    });
  }

  eventsFor(account: Account, taskId: string, after = 0): TaskEventRecord[] {
    this.requireTask(account, taskId);
    return this.conversations.events(taskId, after);
  }

  // ── 归属与分派 ────────────────────────────────────────────
  private async dispatch(
    account: Account,
    conversation: Conversation,
    turn: Turn,
    userMessage: Message,
    intent: string,
    options: SubmitOptions,
  ): Promise<SubmitResult> {
    const tasks = this.conversations.listTasks(conversation.id);
    const memories = new Map<string, TaskMemoryRecord>();
    const infos: TaskCandidateInfo[] = [];
    for (const task of tasks) {
      const memory = this.memoryFor(task);
      memories.set(task.id, memory);
      infos.push(candidateInfoOf(task, memory));
    }

    let clarification: { candidates: string[]; originalText: string; originalMessageId: string } | null = null;
    let resolvedTurn: Turn | null = null;
    if (options.clarificationTurnId) {
      const previous = this.conversations.getTurn(options.clarificationTurnId);
      if (!previous || previous.conversationId !== conversation.id) {
        throw new DialogueError("not_found", "澄清记录不存在");
      }
      if (previous.state !== "awaiting_clarification") {
        throw new DialogueError("turn_not_pending", "这条澄清已经处理过了");
      }
      const original = this.conversations.messages(conversation.id).find((message) => message.id === previous.userMessageId);
      clarification = {
        candidates: previous.candidates,
        originalText: original?.content ?? intent,
        originalMessageId: previous.userMessageId,
      };
      resolvedTurn = previous;
    }

    if (options.replyToTaskId) {
      const known = infos.some((info) => info.taskId === options.replyToTaskId);
      const inClarification = clarification?.candidates.includes(options.replyToTaskId) ?? false;
      if (!known && !inClarification) {
        throw new DialogueError("forbidden", "回复目标不属于当前会话");
      }
    }

    // 词表只来自业务域声明；控制平面不内置任何具体域的说法。
    const vocabulary = routingVocabularyFromStore(this.deps.store);
    const decision = await resolveTaskForMessage({
      text: intent,
      replyToTaskId: options.replyToTaskId ?? null,
      clarification,
      tasks: infos,
      vocabulary,
      model: this.deps.model,
    });

    if (decision.decision === "ask") return this.finishAsk(turn, decision, infos);
    // 选择已落定：原澄清轮次不再挂在待澄清列表里。
    if (resolvedTurn) {
      this.conversations.updateTurn(resolvedTurn.id, {
        state: "completed",
        decision: decision.decision,
        source: "option",
        taskId: decision.taskId,
      });
    }
    if (decision.decision === "status") return this.finishStatus(turn, decision, userMessage);

    if (decision.decision === "new") {
      const created = this.createTask(conversation.id, intent);
      const createdMemory = this.conversations.insertMemory({
        taskId: created.id,
        ...stripRevision(newMemory(intent, new Date().toISOString())),
      });
      this.conversations.bindMessagesToTask([turn.userMessageId], created.id);
      this.conversations.appendEvent({ taskId: created.id, type: "task_started", payload: { intent, source: decision.source } });
      return this.runTask(account, conversation, created, createdMemory, intent, turn, decision, [turn.userMessageId]);
    }

    const bound = infos.find((info) => info.taskId === decision.taskId);
    if (!bound) throw new DialogueError("not_found", "归属的任务不存在，可能已被删除");
    const task = this.requireTask(account, bound.taskId);
    const memory = memories.get(task.id) ?? this.memoryFor(task);

    // 文本里说「确认提交」：只把卡片指给用户，不重跑 Agent、不代提交。
    if (decision.source === "confirm" && task.actionId) {
      const action = this.deps.actions.actions.get(task.actionId);
      if (action) {
        this.conversations.bindMessagesToTask([turn.userMessageId], task.id);
        this.conversations.appendEvent({
          taskId: task.id,
          type: "confirm_intent",
          payload: { actionId: action.id, toolId: action.toolId, source: decision.source },
        });
        return this.finishConfirm(conversation, task, action, turn);
      }
    }

    // 续办：原消息与选择回复一起绑定到任务。
    const messageIds = clarification ? [clarification.originalMessageId, turn.userMessageId] : [turn.userMessageId];
    this.conversations.bindMessagesToTask(messageIds, task.id);
    this.conversations.appendEvent({
      taskId: task.id,
      type: "task_resumed",
      payload: { messageId: userMessage.id, source: decision.source, reason: decision.reason },
    });
    const runIntent = clarification ? clarification.originalText : intent;
    const excluded = clarification ? [turn.userMessageId, clarification.originalMessageId] : [turn.userMessageId];
    return this.runTask(account, conversation, task, memory, runIntent, turn, decision, excluded);
  }

  private async runTask(
    account: Account,
    conversation: Conversation,
    task: Task,
    memory: TaskMemoryRecord,
    intent: string,
    turn: Turn,
    decision: AttributionDecision,
    excluded: string[] = [turn.userMessageId],
  ): Promise<SubmitResult> {
    const result = await runAgent(
      {
        store: this.deps.store,
        service: this.deps.service,
        actions: this.deps.actions,
        gate: this.deps.gate,
        model: this.deps.model,
      },
      {
        tenantId: this.deps.tenantId,
        userId: account.id,
        roles: [account.role],
        intent,
        history: this.history(conversation.id, excluded),
        task: { id: task.id, memory },
      },
    );

    return this.commitRun(conversation, task, memory, decision, result, turn);
  }

  /** 短事务：记忆修订号、任务、动作替换、消息与事件一起落库。 */
  private commitRun(
    conversation: Conversation,
    task: Task,
    memory: TaskMemoryRecord,
    decision: AttributionDecision,
    result: AgentResult,
    turn: Turn,
  ): SubmitResult {
    const at = new Date().toISOString();
    const stage = stageOf(result.outcome);
    const businessObject = result.businessObject ?? result.routing.businessObject ?? memory.businessObject;
    const conditions = mergeConditions(memory.conditions, decision.condition ? [{ ...decision.condition, origin: "user" as const }] : [], at);
    const pendingField = pendingFieldOf(result, memory);
    const nextState: Omit<TaskMemoryState, "revision"> = {
      goal: memory.goal,
      businessObject,
      conditions,
      pendingField,
      evidence: appendEvidence(memory.evidence, evidenceOf(result, at)),
      scope: scopeOfRouting(result) ?? memory.scope,
      derived: memory.derived,
      needsConfirmation: memory.needsConfirmation && businessObject === null,
    };

    let updated: Task | null = null;
    try {
      updated = tx(this.deps.db, () => {
        const saved = this.conversations.updateMemory(task.id, memory.revision, nextState);
        if (!saved) throw new DialogueError("stale_task", "任务在此期间已被更新，请刷新后重试");

        if (result.actionId && task.actionId && result.actionId !== task.actionId) {
          const previous = this.deps.actions.actions.get(task.actionId);
          if (previous && (previous.status === "awaiting_approval" || previous.status === "authorized")) {
            this.deps.actions.actions.setStatus(previous.id, "invalidated", [previous.status]);
            const replacement = this.deps.actions.actions.get(result.actionId);
            this.conversations.appendEvent({
              taskId: task.id,
              type: "action_replaced",
              payload: { oldActionId: previous.id, newActionId: result.actionId, opKey: replacement?.opKey ?? null },
            });
          }
        }

        const nextTask = this.conversations.updateTask(task.id, {
          stage,
          actionId: result.actionId ?? task.actionId,
          pendingField: pendingField?.key ?? null,
          result: { text: result.text, outcome: result.outcome, usage: result.usage },
        });

        this.conversations.appendEvent({
          taskId: task.id,
          type: "turn_attributed",
          payload: {
            decision: decision.decision,
            source: decision.source,
            reason: decision.reason,
            condition: decision.condition,
            usage: result.usage,
          },
        });
        this.conversations.appendEvent({
          taskId: task.id,
          type: "routing_decided",
          payload: { outcome: result.routing.outcome, candidates: result.routing.matched.length, stop: result.stopReason },
        });

        const assistant = this.conversations.appendMessage({ conversationId: conversation.id, role: "assistant", content: result.text, taskId: task.id });
        const clarification = result.clarification !== null;
        this.conversations.appendEvent({
          taskId: task.id,
          type: clarification
            ? "clarification_requested"
            : stage === "approval"
              ? "approval_required"
              : stage === "completed"
                ? "task_completed"
                : stage === "blocked"
                  ? "task_blocked"
                  : "task_failed",
          payload: { stage, actionId: result.actionId, usage: result.usage },
        });
        this.conversations.updateTurn(turn.id, {
          state: clarification ? "awaiting_clarification" : "completed",
          decision: decision.decision,
          source: decision.source,
          taskId: task.id,
          replyMessageId: assistant.id,
          usage: result.usage,
          result: snapshotOf(result, businessObject, stage),
        });
        return nextTask;
      });
    } catch (error) {
      if (error instanceof DialogueError && error.code === "stale_task") {
        this.discardStale(turn, task, result);
      }
      throw error;
    }

    this.conversations.touchConversation(conversation.id);
    const outcome: "new" | "continue" = decision.decision === "new" ? "new" : "continue";
    return { kind: "task", decision: outcome, task: updated as Task, result, turnId: turn.id };
  }

  private discardStale(turn: Turn, task: Task, result: AgentResult): void {
    const at = new Date().toISOString();
    if (result.actionId && result.actionId !== task.actionId) {
      const action = this.deps.actions.actions.get(result.actionId);
      if (action && action.status === "awaiting_approval" && action.createdAt >= turn.createdAt) {
        this.deps.actions.actions.setStatus(action.id, "invalidated", ["awaiting_approval"]);
      }
    }
    this.conversations.appendEvent({
      taskId: task.id,
      type: "stale_result_discarded",
      payload: { turnId: turn.id, actionId: result.actionId, at },
    });
  }

  /** 用户用文字确认时，只回显卡片入口；真正的提交仍走确认接口。 */
  private finishConfirm(
    conversation: Conversation,
    task: Task,
    action: { id: string; toolId: string },
    turn: Turn,
  ): SubmitResult {
    const text = `这笔任务还在等你确认：${action.toolId}。请在卡片上点「确认执行」，确认后才会提交。`;
    const updated = tx(this.deps.db, () => {
      this.conversations.touchMemory(task.id);
      const message = this.conversations.appendMessage({
        conversationId: conversation.id,
        role: "assistant",
        content: text,
        taskId: task.id,
      });
      const next = this.conversations.updateTask(task.id, { result: { text, outcome: "confirm_pending" } });
      this.conversations.updateTurn(turn.id, {
        state: "completed",
        decision: "continue",
        source: "confirm",
        taskId: task.id,
        replyMessageId: message.id,
        result: { text, stage: task.stage },
      });
      return next;
    });
    return {
      kind: "task",
      decision: "continue",
      task: updated,
      result: {
        outcome: "approval_required",
        text,
        messages: [],
        actionId: action.id,
        routing: { outcome: "matched", candidates: [], matched: [], businessObject: null, question: null, reason: null },
        stopReason: "halted",
        usage: ZERO_USAGE,
        clarification: null,
        businessObject: null,
      },
      turnId: turn.id,
    };
  }

  private finishAsk(turn: Turn, decision: AttributionDecision, infos: TaskCandidateInfo[]): SubmitResult {
    const candidates = decision.candidates
      .map((id) => infos.find((info) => info.taskId === id))
      .filter((info): info is TaskCandidateInfo => info !== undefined);
    const question = askText(decision.reason, candidates);
    tx(this.deps.db, () => {
      const message = this.conversations.appendMessage({
        conversationId: turn.conversationId,
        role: "assistant",
        content: question,
        taskId: null,
      });
      this.conversations.updateTurn(turn.id, {
        state: "awaiting_clarification",
        decision: "ask",
        source: decision.source,
        candidates: candidates.map((candidate) => candidate.taskId),
        replyMessageId: message.id,
        result: { text: question },
      });
    });
    return { kind: "asked", task: null, question, candidates, turnId: turn.id };
  }

  private finishStatus(turn: Turn, decision: AttributionDecision, userMessage: Message): SubmitResult {
    if (!decision.taskId) throw new DialogueError("not_found", "没有可查询的任务");
    const task = this.conversations.getTask(decision.taskId);
    if (!task) throw new DialogueError("not_found", "任务不存在");
    const action = task.actionId ? this.deps.actions.actions.get(task.actionId) : null;
    const text = statusAnswer({
      task,
      action,
      dispatches: action ? this.deps.actions.actions.dispatches(action.id) : [],
    });
    tx(this.deps.db, () => {
      this.conversations.bindMessagesToTask([userMessage.id], task.id);
      this.conversations.appendEvent({ taskId: task.id, type: "status_queried", payload: { actionId: task.actionId, status: action?.status ?? null } });
      const message = this.conversations.appendMessage({ conversationId: turn.conversationId, role: "assistant", content: text, taskId: task.id });
      this.conversations.updateTurn(turn.id, {
        state: "completed",
        decision: "status",
        source: decision.source,
        taskId: task.id,
        replyMessageId: message.id,
        result: { text, stage: task.stage },
      });
      this.conversations.touchConversation(turn.conversationId);
    });
    return { kind: "task", decision: "status", task, result: statusResult(task, text), turnId: turn.id };
  }

  private replayTurn(turn: Turn): SubmitResult {
    const snapshot = turn.result as Partial<TurnSnapshot> | null;
    const text = typeof snapshot?.text === "string" ? snapshot.text : "这一轮已经处理过了";
    if (turn.state === "failed") throw new DialogueError("turn_failed", text);
    if (turn.decision === "ask" || turn.taskId === null) {
      const candidates = turn.candidates
        .map((id) => this.conversations.getTask(id))
        .filter((task): task is Task => task !== null)
        .map((task) => candidateInfoOf(task, this.conversations.getMemory(task.id)));
      return { kind: "asked", task: null, question: text, candidates, turnId: turn.id };
    }
    const task = this.conversations.getTask(turn.taskId);
    if (!task) throw new DialogueError("not_found", "任务不存在");
    const decision = turn.decision === "status" ? "status" : turn.decision === "new" ? "new" : "continue";
    return {
      kind: "task",
      decision,
      task,
      result: {
        outcome: (snapshot?.outcome as AgentOutcome | undefined) ?? "answered",
        text,
        messages: [],
        actionId: task.actionId,
        routing: {
          outcome: "matched",
          candidates: [],
          matched: [],
          businessObject: snapshot?.businessObject ?? null,
          question: null,
          reason: null,
        },
        stopReason: (snapshot?.stopReason as StopReason | null | undefined) ?? null,
        usage: snapshot?.usage ?? ZERO_USAGE,
        clarification: null,
        businessObject: snapshot?.businessObject ?? null,
      },
      turnId: turn.id,
    };
  }

  private createTask(conversationId: string, intent: string): Task {
    return this.conversations.createTask({ conversationId, intent });
  }

  /** 没有记忆的老任务：从任务字段与动作记录回填，缺对象时标记待确认。 */
  private memoryFor(task: Task): TaskMemoryRecord {
    const existing = this.conversations.getMemory(task.id);
    if (existing) return existing;
    const action = task.actionId ? this.deps.actions.actions.get(task.actionId) : null;
    const derived = deriveMemoryFromTask({
      task,
      action,
      at: new Date().toISOString(),
      objectSpecs: this.objectSpecsOf(action?.bindingId ?? null),
    });
    return this.conversations.insertMemory({ taskId: task.id, ...stripRevision(derived) });
  }

  /** 动作所属绑定的业务域声明的全部对象规格；老任务回填时用。 */
  private objectSpecsOf(bindingId: string | null): DomainObjectSpec[] {
    if (!bindingId) return [];
    const binding = this.deps.store.getBinding(bindingId);
    if (!binding) return [];
    const record = this.deps.store.getDomainPackage(binding.domainPackageId);
    if (!record) return [];
    return (record.payload as { routing?: { objects?: DomainObjectSpec[] } }).routing?.objects ?? [];
  }

  private history(conversationId: string, excludeIds: string[]): ChatMessage[] {
    const excluded = new Set(excludeIds.filter(Boolean));
    return this.conversations
      .recentMessages(conversationId, HISTORY_WINDOW)
      .filter((message) => !excluded.has(message.id))
      .map((message) => ({ role: message.role, content: message.content }) as ChatMessage);
  }
}

function stripRevision(memory: TaskMemoryState): Omit<TaskMemoryState, "revision"> {
  const { revision: _revision, ...rest } = memory;
  return rest;
}

function stageOf(outcome: AgentOutcome): TaskStage {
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

function pendingFieldOf(result: AgentResult, memory: TaskMemoryRecord): PendingField | null {
  const clarification = result.clarification;
  if (clarification) {
    const tool = result.routing.matched.find((candidate) => candidate.toolId === clarification.toolId);
    const properties = tool?.parameters["properties"];
    const schema =
      properties && typeof properties === "object" && !Array.isArray(properties)
        ? ((properties as Record<string, unknown>)[clarification.property] as Record<string, unknown> | undefined) ?? {}
        : {};
    return {
      key: clarification.field,
      toolId: clarification.toolId,
      property: clarification.property,
      schema,
      question: clarification.question,
      constraints: clarification.constraints,
    };
  }
  if (result.actionId) return null;
  return memory.pendingField;
}

function evidenceOf(result: AgentResult, at: string): TaskEvidence[] {
  const out: TaskEvidence[] = [];
  for (const message of result.messages) {
    if (message.role !== "tool") continue;
    out.push({ toolId: message.name, summary: message.content, source: "tool", at });
  }
  return out;
}

function scopeOfRouting(result: AgentResult): ExecutionScope | null {
  const candidate = result.routing.matched[0];
  if (!candidate) return null;
  return {
    projectId: candidate.projectId,
    environmentId: candidate.environmentId,
    bindingId: candidate.bindingId,
    releaseId: candidate.releaseId,
  };
}

function snapshotOf(result: AgentResult, businessObject: BusinessObject | null, stage: TaskStage): Record<string, unknown> {
  return {
    text: result.text,
    outcome: result.outcome,
    actionId: result.actionId,
    stopReason: result.stopReason,
    usage: result.usage,
    businessObject,
    stage,
  };
}

function statusResult(task: Task, text: string): AgentResult {
  return {
    outcome: "answered",
    text,
    messages: [],
    actionId: task.actionId,
    routing: { outcome: "matched", candidates: [], matched: [], businessObject: null, question: null, reason: null },
    stopReason: null,
    usage: ZERO_USAGE,
    clarification: null,
    businessObject: null,
  };
}

function askText(reason: string, candidates: TaskCandidateInfo[]): string {
  if (candidates.length === 0) return reason;
  const list = candidates.map((candidate) => `· ${candidate.label}`).join("\n");
  return `${reason}：\n${list}`;
}
