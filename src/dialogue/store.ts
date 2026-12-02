/**
 * 对话存储：会话、消息、任务、事件、任务记忆与轮次。
 *
 * 事件序号在任务内单调递增，断线续接只依赖它，不依赖墙钟时间。
 * 任务记忆用修订号做乐观并发；轮次按 clientMessageId 去重。
 */
import type { DatabaseSync } from "node:sqlite";
import type { TaskMemoryRecord, TaskMemoryState } from "./memory.ts";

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

export interface Conversation {
  id: string;
  tenantId: string;
  accountId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface Message {
  id: string;
  conversationId: string;
  seq: number;
  role: "user" | "assistant";
  content: string;
  taskId: string | null;
  at: string;
}

export interface Task {
  id: string;
  conversationId: string;
  intent: string;
  stage: TaskStage;
  pendingField: string | null;
  actionId: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskEventRecord {
  id: string;
  taskId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  at: string;
}

export type TurnState = "created" | "running" | "awaiting_clarification" | "completed" | "failed";
export type TurnDecision = "continue" | "new" | "status" | "ask";

export interface Turn {
  id: string;
  conversationId: string;
  userMessageId: string;
  clientMessageId: string | null;
  contentHash: string;
  state: TurnState;
  decision: TurnDecision | null;
  source: string | null;
  taskId: string | null;
  /** 归属待澄清时的候选任务 */
  candidates: string[];
  replyMessageId: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  /** 轮次结果快照，重试时直接回放，不重复调用模型 */
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface TurnPatch {
  state?: TurnState;
  decision?: TurnDecision | null;
  source?: string | null;
  taskId?: string | null;
  candidates?: string[];
  replyMessageId?: string | null;
  usage?: { inputTokens: number; outputTokens: number } | null;
  result?: Record<string, unknown> | null;
}

type Row = Record<string, unknown>;
const iso = (): string => new Date().toISOString();

const mapConversation = (row: Row): Conversation => ({
  id: String(row["id"]),
  tenantId: String(row["tenant_id"]),
  accountId: String(row["account_id"]),
  title: String(row["title"]),
  createdAt: String(row["created_at"]),
  updatedAt: String(row["updated_at"]),
});

const mapMessage = (row: Row): Message => ({
  id: String(row["id"]),
  conversationId: String(row["conversation_id"]),
  seq: Number(row["seq"]),
  role: String(row["role"]) as "user" | "assistant",
  content: String(row["content"]),
  taskId: row["task_id"] === null ? null : String(row["task_id"]),
  at: String(row["at"]),
});

const mapTask = (row: Row): Task => ({
  id: String(row["id"]),
  conversationId: String(row["conversation_id"]),
  intent: String(row["intent"]),
  stage: String(row["stage"]) as TaskStage,
  pendingField: row["pending_field"] === null ? null : String(row["pending_field"]),
  actionId: row["action_id"] === null ? null : String(row["action_id"]),
  result: row["result"] === null ? null : (JSON.parse(String(row["result"])) as Record<string, unknown>),
  createdAt: String(row["created_at"]),
  updatedAt: String(row["updated_at"]),
});

const mapMemory = (row: Row): TaskMemoryRecord => ({
  taskId: String(row["task_id"]),
  revision: Number(row["revision"]),
  goal: String(row["goal"]),
  businessObject:
    row["business_object"] === null ? null : (JSON.parse(String(row["business_object"])) as TaskMemoryRecord["businessObject"]),
  conditions: JSON.parse(String(row["conditions"])) as TaskMemoryRecord["conditions"],
  pendingField: row["pending_field"] === null ? null : (JSON.parse(String(row["pending_field"])) as TaskMemoryRecord["pendingField"]),
  evidence: JSON.parse(String(row["evidence"])) as TaskMemoryRecord["evidence"],
  scope: row["scope"] === null ? null : (JSON.parse(String(row["scope"])) as TaskMemoryRecord["scope"]),
  derived: Number(row["derived"]) === 1,
  needsConfirmation: Number(row["needs_confirmation"]) === 1,
  updatedAt: String(row["updated_at"]),
});

const mapTurn = (row: Row): Turn => ({
  id: String(row["id"]),
  conversationId: String(row["conversation_id"]),
  userMessageId: String(row["user_message_id"]),
  clientMessageId: row["client_message_id"] === null ? null : String(row["client_message_id"]),
  contentHash: String(row["content_hash"]),
  state: String(row["state"]) as TurnState,
  decision: row["decision"] === null ? null : (String(row["decision"]) as TurnDecision),
  source: row["source"] === null ? null : String(row["source"]),
  taskId: row["task_id"] === null ? null : String(row["task_id"]),
  candidates: JSON.parse(String(row["candidates"])) as string[],
  replyMessageId: row["reply_message_id"] === null ? null : String(row["reply_message_id"]),
  usage: row["usage"] === null ? null : (JSON.parse(String(row["usage"])) as Turn["usage"]),
  result: row["result"] === null ? null : (JSON.parse(String(row["result"])) as Record<string, unknown>),
  createdAt: String(row["created_at"]),
  updatedAt: String(row["updated_at"]),
});

export class ConversationStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  createConversation(input: { tenantId: string; accountId: string; title: string }): Conversation {
    const id = crypto.randomUUID();
    const at = iso();
    this.db
      .prepare("insert into conversations (id, tenant_id, account_id, title, created_at, updated_at) values (?, ?, ?, ?, ?, ?)")
      .run(id, input.tenantId, input.accountId, input.title, at, at);
    return { id, tenantId: input.tenantId, accountId: input.accountId, title: input.title, createdAt: at, updatedAt: at };
  }

  getConversation(id: string): Conversation | null {
    const row = this.db.prepare("select * from conversations where id = ?").get(id) as Row | undefined;
    return row ? mapConversation(row) : null;
  }

  listConversations(accountId: string, limit = 20): Conversation[] {
    return (this.db.prepare("select * from conversations where account_id = ? order by updated_at desc limit ?").all(accountId, limit) as Row[]).map(
      mapConversation,
    );
  }

  touchConversation(id: string): void {
    this.db.prepare("update conversations set updated_at = ? where id = ?").run(iso(), id);
  }

  appendMessage(input: { conversationId: string; role: "user" | "assistant"; content: string; taskId: string | null }): Message {
    const row = this.db.prepare("select coalesce(max(seq), 0) as n from conversation_messages where conversation_id = ?").get(input.conversationId) as Row;
    const seq = Number(row["n"]) + 1;
    const id = crypto.randomUUID();
    const at = iso();
    this.db
      .prepare("insert into conversation_messages (id, conversation_id, seq, role, content, task_id, at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(id, input.conversationId, seq, input.role, input.content, input.taskId, at);
    return { id, conversationId: input.conversationId, seq, role: input.role, content: input.content, taskId: input.taskId, at };
  }

  messages(conversationId: string, limit = 200): Message[] {
    const rows = this.db
      .prepare(
        "select * from (select * from conversation_messages where conversation_id = ? order by seq desc limit ?) order by seq",
      )
      .all(conversationId, limit) as Row[];
    return rows.map(mapMessage);
  }

  /** 对话历史窗口：按序号取最新若干条，再按时间顺序返回。 */
  recentMessages(conversationId: string, limit = 10): Message[] {
    return this.messages(conversationId, limit);
  }

  /** 归属确定后，把待定消息与原消息一起绑定到任务。 */
  bindMessagesToTask(messageIds: string[], taskId: string): void {
    const statement = this.db.prepare("update conversation_messages set task_id = ? where id = ?");
    for (const id of messageIds) statement.run(taskId, id);
  }

  createTask(input: { conversationId: string; intent: string }): Task {
    const id = crypto.randomUUID();
    const at = iso();
    this.db
      .prepare("insert into conversation_tasks (id, conversation_id, intent, stage, created_at, updated_at) values (?, ?, ?, 'idle', ?, ?)")
      .run(id, input.conversationId, input.intent, at, at);
    return {
      id,
      conversationId: input.conversationId,
      intent: input.intent,
      stage: "idle",
      pendingField: null,
      actionId: null,
      result: null,
      createdAt: at,
      updatedAt: at,
    };
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare("select * from conversation_tasks where id = ?").get(id) as Row | undefined;
    return row ? mapTask(row) : null;
  }

  listTasks(conversationId: string): Task[] {
    return (this.db.prepare("select * from conversation_tasks where conversation_id = ? order by created_at").all(conversationId) as Row[]).map(mapTask);
  }

  updateTask(id: string, patch: { stage?: TaskStage; actionId?: string | null; result?: Record<string, unknown> | null; pendingField?: string | null }): Task {
    const current = this.getTask(id);
    if (!current) throw new Error("任务不存在");
    const next: Task = {
      ...current,
      stage: patch.stage ?? current.stage,
      actionId: patch.actionId === undefined ? current.actionId : patch.actionId,
      result: patch.result === undefined ? current.result : patch.result,
      pendingField: patch.pendingField === undefined ? current.pendingField : patch.pendingField,
      updatedAt: iso(),
    };
    this.db
      .prepare("update conversation_tasks set stage = ?, action_id = ?, result = ?, pending_field = ?, updated_at = ? where id = ?")
      .run(next.stage, next.actionId, next.result ? JSON.stringify(next.result) : null, next.pendingField, next.updatedAt, id);
    return next;
  }

  appendEvent(input: { taskId: string; type: string; payload?: Record<string, unknown> }): TaskEventRecord {
    const row = this.db.prepare("select coalesce(max(seq), 0) as n from task_events where task_id = ?").get(input.taskId) as Row;
    const seq = Number(row["n"]) + 1;
    const id = crypto.randomUUID();
    const at = iso();
    this.db
      .prepare("insert into task_events (id, task_id, seq, type, payload, at) values (?, ?, ?, ?, ?, ?)")
      .run(id, input.taskId, seq, input.type, JSON.stringify(input.payload ?? {}), at);
    return { id, taskId: input.taskId, seq, type: input.type, payload: input.payload ?? {}, at };
  }

  events(taskId: string, after = 0): TaskEventRecord[] {
    return (
      this.db.prepare("select * from task_events where task_id = ? and seq > ? order by seq").all(taskId, after) as Row[]
    ).map((row) => ({
      id: String(row["id"]),
      taskId: String(row["task_id"]),
      seq: Number(row["seq"]),
      type: String(row["type"]),
      payload: JSON.parse(String(row["payload"])) as Record<string, unknown>,
      at: String(row["at"]),
    }));
  }

  // ── 任务记忆 ──────────────────────────────────────────────
  getMemory(taskId: string): TaskMemoryRecord | null {
    const row = this.db.prepare("select * from conversation_task_memory where task_id = ?").get(taskId) as Row | undefined;
    return row ? mapMemory(row) : null;
  }

  insertMemory(input: { taskId: string } & Omit<TaskMemoryState, "revision">): TaskMemoryRecord {
    const at = iso();
    this.db
      .prepare(
        `insert into conversation_task_memory
           (task_id, revision, goal, business_object, conditions, pending_field, evidence, scope, derived, needs_confirmation, updated_at)
         values (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.goal,
        input.businessObject ? JSON.stringify(input.businessObject) : null,
        JSON.stringify(input.conditions),
        input.pendingField ? JSON.stringify(input.pendingField) : null,
        JSON.stringify(input.evidence),
        input.scope ? JSON.stringify(input.scope) : null,
        input.derived ? 1 : 0,
        input.needsConfirmation ? 1 : 0,
        at,
      );
    return {
      ...input,
      revision: 1,
      updatedAt: at,
    };
  }

  /** 乐观并发：修订号不匹配时返回 null，调用方据此丢弃过时结果。 */
  updateMemory(taskId: string, expectedRevision: number, next: Omit<TaskMemoryState, "revision">): TaskMemoryRecord | null {
    const at = iso();
    const result = this.db
      .prepare(
        `update conversation_task_memory set
           revision = revision + 1, goal = ?, business_object = ?, conditions = ?, pending_field = ?, evidence = ?,
           scope = ?, derived = ?, needs_confirmation = ?, updated_at = ?
         where task_id = ? and revision = ?`,
      )
      .run(
        next.goal,
        next.businessObject ? JSON.stringify(next.businessObject) : null,
        JSON.stringify(next.conditions),
        next.pendingField ? JSON.stringify(next.pendingField) : null,
        JSON.stringify(next.evidence),
        next.scope ? JSON.stringify(next.scope) : null,
        next.derived ? 1 : 0,
        next.needsConfirmation ? 1 : 0,
        at,
        taskId,
        expectedRevision,
      );
    if (Number(result.changes) !== 1) return null;
    return { taskId, ...next, revision: expectedRevision + 1, updatedAt: at };
  }

  /** 任务被模型之外的操作改动时推进修订号：在途的模型结果会被判为过时。 */
  touchMemory(taskId: string): boolean {
    const result = this.db
      .prepare("update conversation_task_memory set revision = revision + 1, updated_at = ? where task_id = ?")
      .run(iso(), taskId);
    return Number(result.changes) === 1;
  }

  // ── 轮次 ────────────────────────────────────────────────────
  createTurn(input: { conversationId: string; userMessageId: string; clientMessageId: string | null; contentHash: string }): Turn {
    const id = crypto.randomUUID();
    const at = iso();
    this.db
      .prepare(
        `insert into conversation_turns
           (id, conversation_id, user_message_id, client_message_id, content_hash, state, candidates, created_at, updated_at)
         values (?, ?, ?, ?, ?, 'running', '[]', ?, ?)`,
      )
      .run(id, input.conversationId, input.userMessageId, input.clientMessageId, input.contentHash, at, at);
    return {
      id,
      conversationId: input.conversationId,
      userMessageId: input.userMessageId,
      clientMessageId: input.clientMessageId,
      contentHash: input.contentHash,
      state: "running",
      decision: null,
      source: null,
      taskId: null,
      candidates: [],
      replyMessageId: null,
      usage: null,
      result: null,
      createdAt: at,
      updatedAt: at,
    };
  }

  getTurn(id: string): Turn | null {
    const row = this.db.prepare("select * from conversation_turns where id = ?").get(id) as Row | undefined;
    return row ? mapTurn(row) : null;
  }

  turnByClientId(conversationId: string, clientMessageId: string): Turn | null {
    const row = this.db
      .prepare("select * from conversation_turns where conversation_id = ? and client_message_id = ?")
      .get(conversationId, clientMessageId) as Row | undefined;
    return row ? mapTurn(row) : null;
  }

  updateTurn(id: string, patch: TurnPatch): Turn {
    const current = this.getTurn(id);
    if (!current) throw new Error("轮次不存在");
    const next: Turn = {
      ...current,
      state: patch.state ?? current.state,
      decision: patch.decision === undefined ? current.decision : patch.decision,
      source: patch.source === undefined ? current.source : patch.source,
      taskId: patch.taskId === undefined ? current.taskId : patch.taskId,
      candidates: patch.candidates ?? current.candidates,
      replyMessageId: patch.replyMessageId === undefined ? current.replyMessageId : patch.replyMessageId,
      usage: patch.usage === undefined ? current.usage : patch.usage,
      result: patch.result === undefined ? current.result : patch.result,
      updatedAt: iso(),
    };
    this.db
      .prepare(
        `update conversation_turns set state = ?, decision = ?, source = ?, task_id = ?, candidates = ?,
           reply_message_id = ?, usage = ?, result = ?, updated_at = ? where id = ?`,
      )
      .run(
        next.state,
        next.decision,
        next.source,
        next.taskId,
        JSON.stringify(next.candidates),
        next.replyMessageId,
        next.usage ? JSON.stringify(next.usage) : null,
        next.result ? JSON.stringify(next.result) : null,
        next.updatedAt,
        id,
      );
    return next;
  }

  /** 归属待澄清的轮次：这些轮次的候选任务仍然可以被选择后继续。 */
  turnsAwaitingClarification(conversationId: string): Turn[] {
    return (
      this.db
        .prepare("select * from conversation_turns where conversation_id = ? and state = 'awaiting_clarification' order by created_at")
        .all(conversationId) as Row[]
    ).map(mapTurn);
  }
}
