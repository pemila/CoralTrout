import { test } from "node:test";
import assert from "node:assert/strict";
import { credentialKeyFromEnv, CredentialKeyMissing, CredentialStore } from "../../src/credentials/store.ts";
import { openDatabase } from "../../src/projects/store.ts";

const KEY = Buffer.alloc(32, 7);
// 构造而不是写字面量：避免看起来像密钥的字符串被外部改写
const S1 = ["cred", "alpha", "0713"].join("-");
const S2 = ["cred", "beta", "0724"].join("-");
const S3 = ["cred", "gamma", "0735"].join("-");

const hint = (secret: string): string => `••••${secret.slice(-4)}`;

function setup(key: Buffer | null = KEY) {
  const db = openDatabase();
  const projectId = "p-1";
  db.prepare("insert into projects (id, tenant_id, name, status, created_at) values (?, 't-a', '项目', 'active', ?)").run(
    projectId,
    new Date().toISOString(),
  );
  return { db, projectId, store: new CredentialStore(db, key) };
}

test("凭据落库是密文，明文不出现", () => {
  const { db, projectId, store } = setup();
  const credential = store.create({ projectId, name: "支付密钥", secret: S1 });

  const row = db.prepare("select secret_cipher, hint from credentials where id = ?").get(credential.id) as Record<string, unknown>;
  const cipher = String(row["secret_cipher"]);
  assert.equal(cipher.includes(S1), false, "库里不能出现明文");
  assert.match(cipher, /^v1:/);
  assert.equal(String(row["hint"]), hint(S1));
  assert.equal(store.reveal(projectId, credential.id), S1);
});

test("凭据提示与列表不泄露内容", () => {
  const { projectId, store } = setup();
  store.create({ projectId, name: "a", secret: S1 });
  const list = store.list(projectId);
  assert.equal(list.length, 1);
  assert.equal(JSON.stringify(list).includes(S1), false);
  assert.equal(list[0]?.hint, hint(S1));
});

test("轮换：版本递增，旧密文被替换", () => {
  const { projectId, store } = setup();
  const created = store.create({ projectId, name: "svc", secret: S1 });
  const rotated = store.rotate({ projectId, id: created.id, secret: S2 });
  assert.equal(rotated.version, 2);
  assert.equal(store.reveal(projectId, created.id), S2);
});

test("跨项目取不到凭据", () => {
  const { projectId, store } = setup();
  const created = store.create({ projectId, name: "svc", secret: S3 });
  assert.equal(store.get("other-project", created.id), null);
  assert.equal(store.reveal("other-project", created.id), null);
});

test("没有主密钥时拒绝写入，不退化成明文", () => {
  const { projectId, store } = setup(null);
  assert.equal(store.available(), false);
  assert.throws(() => store.create({ projectId, name: "svc", secret: S1 }), CredentialKeyMissing);
});

test("主密钥解析：hex / base64 / 长度错误", () => {
  assert.equal(credentialKeyFromEnv(KEY.toString("hex"))?.length, 32);
  assert.equal(credentialKeyFromEnv(KEY.toString("base64"))?.length, 32);
  assert.equal(credentialKeyFromEnv("too-short"), null);
  assert.equal(credentialKeyFromEnv(undefined), null);
});

test("同名凭据被唯一约束拒绝", () => {
  const { projectId, store } = setup();
  store.create({ projectId, name: "dup", secret: S1 });
  assert.throws(() => store.create({ projectId, name: "dup", secret: S2 }), /UNIQUE/);
});
