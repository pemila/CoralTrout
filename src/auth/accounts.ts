/**
 * 账号。首个账号由首次初始化创建（role = owner），此后只能登录；
 * 其他账号目前只能由管理员在后续版本添加，本版不开放自助注册。
 *
 * 口令用 scrypt 存储，格式 `scrypt$N$r$p$salt$hash`，校验用定长时间比较。
 */
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type PlatformRole = "owner" | "admin" | "member";

export interface Account {
  id: string;
  username: string;
  displayName: string;
  role: PlatformRole;
  createdAt: string;
}

export interface AccountWithSecret extends Account {
  passwordHash: string;
}

const N = 16_384;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;

export const USERNAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{2,31}$/;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LENGTH, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltHex, hashHex] = parts as [string, string, string, string, string, string];
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    const actual = scryptSync(password, salt, expected.length, { N: Number(n), r: Number(r), p: Number(p) });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

type Row = Record<string, unknown>;

const map = (row: Row): Account => ({
  id: String(row["id"]),
  username: String(row["username"]),
  displayName: String(row["display_name"]),
  role: String(row["role"]) as PlatformRole,
  createdAt: String(row["created_at"]),
});

export class AccountStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  count(): number {
    const row = this.db.prepare("select count(*) as n from accounts").get() as Row;
    return Number(row["n"]);
  }

  list(): Account[] {
    return (this.db.prepare("select * from accounts order by created_at").all() as Row[]).map(map);
  }

  get(id: string): Account | null {
    const row = this.db.prepare("select * from accounts where id = ?").get(id) as Row | undefined;
    return row ? map(row) : null;
  }

  findByUsername(username: string): AccountWithSecret | null {
    const row = this.db.prepare("select * from accounts where username = ?").get(username) as Row | undefined;
    return row ? { ...map(row), passwordHash: String(row["password_hash"]) } : null;
  }

  create(input: { username: string; displayName: string; password: string; role: PlatformRole }): Account {
    const id = crypto.randomUUID();
    const at = new Date().toISOString();
    this.db
      .prepare("insert into accounts (id, username, display_name, password_hash, role, created_at) values (?, ?, ?, ?, ?, ?)")
      .run(id, input.username, input.displayName, hashPassword(input.password), input.role, at);
    return { id, username: input.username, displayName: input.displayName, role: input.role, createdAt: at };
  }
}

export interface RegistrationInput {
  username: string;
  displayName: string;
  password: string;
  confirm: string;
}

/** 校验注册输入；返回人类可读的问题列表，空数组表示通过。 */
export function registrationProblems(input: RegistrationInput): string[] {
  const problems: string[] = [];
  if (!USERNAME_PATTERN.test(input.username)) {
    problems.push("账号需以字母开头，3–32 位，只能包含字母、数字、下划线与连字符");
  }
  if (input.displayName.trim().length === 0 || input.displayName.trim().length > 32) {
    problems.push("显示名称需要 1–32 个字符");
  }
  if (input.password.length < 8) problems.push("口令至少 8 个字符");
  if (input.password !== input.confirm) problems.push("两次输入的口令不一致");
  return problems;
}
