/**
 * 外部凭据。明文不落库、不回显、不进事件：
 *
 * - 落库：AES-256-GCM 密文（`v1:iv:tag:data`，base64）；
 * - 展示：只给 `••••abcd` 这样的提示与版本号；
 * - 主密钥：来自 `CONTROL_PLANE_CREDENTIAL_KEY`（32 字节，hex 或 base64）。缺失时**拒绝写入**，
 *   而不是退化成明文存储。
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface Credential {
  id: string;
  projectId: string;
  name: string;
  hint: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export class CredentialKeyMissing extends Error {
  constructor() {
    super("未配置 CONTROL_PLANE_CREDENTIAL_KEY（32 字节 hex 或 base64），拒绝保存凭据");
    this.name = "CredentialKeyMissing";
  }
}

export function credentialKeyFromEnv(value = process.env["CONTROL_PLANE_CREDENTIAL_KEY"]): Buffer | null {
  if (!value) return null;
  const trimmed = value.trim();
  const buf = /^[0-9a-fA-F]{64}$/.test(trimmed) ? Buffer.from(trimmed, "hex") : Buffer.from(trimmed, "base64");
  return buf.length === 32 ? buf : null;
}

type Row = Record<string, unknown>;

const map = (row: Row): Credential => ({
  id: String(row["id"]),
  projectId: String(row["project_id"]),
  name: String(row["name"]),
  hint: String(row["hint"]),
  version: Number(row["version"]),
  createdAt: String(row["created_at"]),
  updatedAt: String(row["updated_at"]),
});

export class CredentialStore {
  private readonly db: DatabaseSync;
  private readonly key: Buffer | null;

  constructor(db: DatabaseSync, key: Buffer | null) {
    this.db = db;
    this.key = key;
  }

  available(): boolean {
    return this.key !== null;
  }

  create(input: { projectId: string; name: string; secret: string }): Credential {
    if (!this.key) throw new CredentialKeyMissing();
    if (input.secret.trim().length === 0) throw new Error("凭据内容不能为空");
    const id = crypto.randomUUID();
    const at = new Date().toISOString();
    const hint = `••••${input.secret.slice(-4)}`;
    this.db
      .prepare("insert into credentials (id, project_id, name, secret_cipher, hint, version, created_at, updated_at) values (?, ?, ?, ?, ?, 1, ?, ?)")
      .run(id, input.projectId, input.name, encrypt(input.secret, this.key), hint, at, at);
    return { id, projectId: input.projectId, name: input.name, hint, version: 1, createdAt: at, updatedAt: at };
  }

  /** 轮换：版本递增，连接里的旧版本随即失效。 */
  rotate(input: { projectId: string; id: string; secret: string }): Credential {
    if (!this.key) throw new CredentialKeyMissing();
    const at = new Date().toISOString();
    const hint = `••••${input.secret.slice(-4)}`;
    const result = this.db
      .prepare("update credentials set secret_cipher = ?, hint = ?, version = version + 1, updated_at = ? where id = ? and project_id = ?")
      .run(encrypt(input.secret, this.key), hint, at, input.id, input.projectId);
    if (Number(result.changes) === 0) throw new Error("凭据不存在");
    const credential = this.get(input.projectId, input.id);
    if (!credential) throw new Error("凭据不存在");
    return credential;
  }

  list(projectId: string): Credential[] {
    return (this.db.prepare("select * from credentials where project_id = ? order by created_at").all(projectId) as Row[]).map(map);
  }

  get(projectId: string, id: string): Credential | null {
    const row = this.db.prepare("select * from credentials where id = ? and project_id = ?").get(id, projectId) as Row | undefined;
    return row ? map(row) : null;
  }

  /** 只有出站适配会调用；结果不写日志、不进事件。 */
  reveal(projectId: string, id: string): string | null {
    if (!this.key) return null;
    const row = this.db.prepare("select secret_cipher from credentials where id = ? and project_id = ?").get(id, projectId) as Row | undefined;
    if (!row) return null;
    try {
      return decrypt(String(row["secret_cipher"]), this.key);
    } catch {
      return null;
    }
  }
}

function encrypt(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${data.toString("base64")}`;
}

function decrypt(payload: string, key: Buffer): string {
  const [version, ivB64, tagB64, dataB64] = payload.split(":");
  if (version !== "v1" || !ivB64 || !tagB64 || !dataB64) throw new Error("unknown cipher format");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}
