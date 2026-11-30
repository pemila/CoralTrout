/**
 * 登录会话。Cookie 里放随机 token，库里只存它的 SHA-256——
 * 数据库被读走不等于会话被劫持。会话 12 小时过期，登出立即删除。
 */
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const SESSION_COOKIE = "grouper_session";
const TTL_MS = 12 * 60 * 60 * 1000;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export class SessionStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** 返回原始 token，只在这里出现一次；库里存的是哈希。 */
  create(accountId: string): string {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db
      .prepare("insert into sessions (id, account_id, created_at, expires_at) values (?, ?, ?, ?)")
      .run(sha256(token), accountId, new Date(now).toISOString(), new Date(now + TTL_MS).toISOString());
    return token;
  }

  resolve(token: string): { accountId: string } | null {
    if (!token) return null;
    const id = sha256(token);
    const row = this.db.prepare("select * from sessions where id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const expiresAt = String(row["expires_at"]);
    if (Date.parse(expiresAt) <= Date.now()) {
      this.db.prepare("delete from sessions where id = ?").run(id);
      return null;
    }
    return { accountId: String(row["account_id"]) };
  }

  destroy(token: string): void {
    if (!token) return;
    this.db.prepare("delete from sessions where id = ?").run(sha256(token));
  }

  /** 清理过期会话；启动与登出时调用即可，不引入后台任务。 */
  cleanup(): void {
    this.db.prepare("delete from sessions where expires_at <= ?").run(new Date().toISOString());
  }
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    return decodeURIComponent(part.slice(index + 1).trim());
  }
  return null;
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(TTL_MS / 1000)}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
