/**
 * 对话存储：会话、消息、任务与事件。
 *
 * 事件序号在任务内单调递增，断线续接只依赖它，不依赖墙钟时间。
 */
import type { DatabaseSync } from "node:sqlite";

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

  messages(conversationId: string, limit = 50): Message[] {
    return (this.db.prepare("select * from conversation_messages where conversation_id = ? order by seq limit ?").all(conversationId, limit) as Row[]).map(mapMessage);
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
}
