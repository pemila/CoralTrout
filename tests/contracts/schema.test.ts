import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const ddl = readFileSync(join(import.meta.dirname, "..", "..", "src", "storage", "schema.sql"), "utf8");

function open(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(ddl);
  return db;
}

const seed = `
  insert into projects (id, tenant_id, name, status, created_at)
    values ('p1', 't1', '样例项目', 'active', '2026-01-01T00:00:00Z');
  insert into environments (id, project_id, name, kind)
    values ('e1', 'p1', 'test', 'test');
`;

const insertRelease = `insert into releases
  (id, project_id, environment_id, seq, snapshot, catalog_hash, parent_id, publisher, active, created_at)
  values (?, 'p1', 'e1', ?, '{}', ?, ?, 'u1', ?, '2026-01-01T00:00:00Z')`;

test("schema 可执行，二十张表齐全", () => {
  const db = open();
  const rows = db.prepare("select name from sqlite_master where type = 'table' order by name").all();
  const names = rows.map((r) => (r as { name: string }).name).filter((n) => !n.startsWith("sqlite_"));
  assert.deepEqual(names, [
    "accounts",
    "actions",
    "approvals",
    "bindings",
    "connections",
    "conversation_messages",
    "conversation_task_memory",
    "conversation_tasks",
    "conversation_turns",
    "conversations",
    "credentials",
    "dispatches",
    "domain_packages",
    "environments",
    "project_members",
    "projects",
    "releases",
    "runs",
    "sessions",
    "task_events",
  ]);
  db.close();
});

test("同一项目与环境只能有一个 active 发布", () => {
  const db = open();
  db.exec(seed);
  const insert = db.prepare(insertRelease);

  insert.run("r1", 1, "h1", null, 1);
  assert.throws(() => insert.run("r2", 2, "h2", "r1", 1), /UNIQUE/);

  // 正确的切换方式：先停用旧版本，再激活新版本，不能原地改
  db.exec("update releases set active = 0 where id = 'r1'");
  insert.run("r3", 3, "h3", "r1", 1);
  const active = db.prepare("select id from releases where active = 1").all();
  assert.deepEqual(active.map((r) => (r as { id: string }).id), ["r3"]);
  db.close();
});

test("发布序号在同一项目与环境内唯一", () => {
  const db = open();
  db.exec(seed);
  const insert = db.prepare(insertRelease);
  insert.run("r1", 1, "h1", null, 0);
  assert.throws(() => insert.run("r2", 1, "h2", "r1", 0), /UNIQUE/);
  db.close();
});

test("域定义版本与项目绑定的唯一约束生效", () => {
  const db = open();
  db.exec(seed);
  db.exec(`
    insert into connections (id, project_id, environment_id, external_project, endpoint, protocol,
                             identity_mode, credential_ref, created_at)
      values ('c1', 'p1', 'e1', 'commerce-mock', 'http://127.0.0.1:4101', 'http-json',
              'user_passthrough', null, '2026-01-01T00:00:00Z');
    insert into domain_packages (id, domain_id, version, content_hash, payload, created_at)
      values ('d1', 'commerce', '0.1.0', 'hash', '{}', '2026-01-01T00:00:00Z');
    insert into bindings (id, project_id, environment_id, domain_package_id, connection_id, updated_at)
      values ('b1', 'p1', 'e1', 'd1', 'c1', '2026-01-01T00:00:00Z');
  `);
  assert.throws(
    () =>
      db.exec(`
        insert into domain_packages (id, domain_id, version, content_hash, payload, created_at)
          values ('d2', 'commerce', '0.1.0', 'other', '{}', '2026-01-01T00:00:00Z');
      `),
    /UNIQUE/,
  );
  assert.throws(
    () =>
      db.exec(`
        insert into bindings (id, project_id, environment_id, domain_package_id, connection_id, updated_at)
          values ('b2', 'p1', 'e1', 'd1', 'c1', '2026-01-01T00:00:00Z');
      `),
    /UNIQUE/,
  );
  db.close();
});
