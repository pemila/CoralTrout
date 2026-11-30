/**
 * 试跑记录。每次经闸门的调用都落一条：成功与失败都记，便于对照
 * 「界面显示成功」与「下游真的发生了什么」。
 *
 * 请求与结果在写入前已脱敏（见 src/execution/events.ts 的 redact）。
 */
import type { DatabaseSync } from "node:sqlite";

export interface RunRecord {
  id: string;
  projectId: string;
  environmentId: string;
  accountId: string;
  toolId: string;
  bindingId: string | null;
  ok: boolean;
  stage: string | null;
  code: string | null;
  status: number | null;
  durationMs: number;
  request: Record<string, unknown>;
  result: Record<string, unknown>;
  createdAt: string;
}

type Row = Record<string, unknown>;

const map = (row: Row): RunRecord => ({
  id: String(row["id"]),
  projectId: String(row["project_id"]),
  environmentId: String(row["environment_id"]),
  accountId: String(row["account_id"]),
  toolId: String(row["tool_id"]),
  bindingId: row["binding_id"] === null ? null : String(row["binding_id"]),
  ok: Number(row["ok"]) === 1,
  stage: row["stage"] === null ? null : String(row["stage"]),
  code: row["code"] === null ? null : String(row["code"]),
  status: row["status"] === null ? null : Number(row["status"]),
  durationMs: Number(row["duration_ms"]),
  request: JSON.parse(String(row["request"])) as Record<string, unknown>,
  result: JSON.parse(String(row["result"])) as Record<string, unknown>,
  createdAt: String(row["created_at"]),
});

export class RunStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  insert(input: Omit<RunRecord, "id" | "createdAt">): RunRecord {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `insert into runs (id, project_id, environment_id, account_id, tool_id, binding_id, ok, stage, code, status, duration_ms, request, result, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.environmentId,
        input.accountId,
        input.toolId,
        input.bindingId,
        input.ok ? 1 : 0,
        input.stage,
        input.code,
        input.status,
        input.durationMs,
        JSON.stringify(input.request),
        JSON.stringify(input.result),
        createdAt,
      );
    return { ...input, id, createdAt };
  }

  get(id: string): RunRecord | null {
    const row = this.db.prepare("select * from runs where id = ?").get(id) as Row | undefined;
    return row ? map(row) : null;
  }

  list(projectId: string, limit = 20): RunRecord[] {
    const rows = this.db
      .prepare("select * from runs where project_id = ? order by created_at desc limit ?")
      .all(projectId, limit) as Row[];
    return rows.map(map);
  }
}
