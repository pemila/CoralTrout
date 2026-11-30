/**
 * 控制平面存储。只做 SQL 与行映射，业务判断放在 service 层。
 *
 * 三条不变式由数据库承担：
 * - 同一项目与环境只能有一个 active 发布（部分唯一索引）；
 * - 域定义版本不可原地修改（domain_id + version 唯一）；
 * - 绑定与发布都带 version/seq，用于条件更新与并发检查。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DomainPackageVersion,
  Environment,
  ExternalConnection,
  Project,
  ProjectDomainBinding,
  ProjectRelease,
  ProjectRole,
} from "../contracts/project.ts";
import type { DomainPackage } from "../contracts/domain-package.ts";
import { contentHash } from "./catalog.ts";

export function openDatabase(file = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec(readFileSync(join(import.meta.dirname, "..", "storage", "schema.sql"), "utf8"));
  return db;
}

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("begin immediate");
  try {
    const value = fn();
    db.exec("commit");
    return value;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

type Row = Record<string, unknown>;

const now = (): string => new Date().toISOString();
const str = (row: Row, key: string): string => String(row[key]);
const num = (row: Row, key: string): number => Number(row[key]);

export class ProjectStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // ── 项目与环境 ──────────────────────────────────────────────
  createProject(input: { tenantId: string; name: string; ownerId: string }): Project {
    const id = crypto.randomUUID();
    const at = now();
    return tx(this.db, () => {
      this.db
        .prepare("insert into projects (id, tenant_id, name, status, created_at) values (?, ?, ?, 'active', ?)")
        .run(id, input.tenantId, input.name, at);
      this.db
        .prepare("insert into project_members (project_id, user_id, role, created_at) values (?, ?, 'owner', ?)")
        .run(id, input.ownerId, at);
      this.db
        .prepare("insert into environments (id, project_id, name, kind) values (?, ?, 'test', 'test')")
        .run(crypto.randomUUID(), id);
      return { id, tenantId: input.tenantId, name: input.name, status: "active", createdAt: at };
    });
  }

  listProjects(tenantId: string): Project[] {
    const rows = this.db
      .prepare("select id, tenant_id, name, status, created_at from projects where tenant_id = ? order by created_at")
      .all(tenantId) as Row[];
    return rows.map((row) => ({
      id: str(row, "id"),
      tenantId: str(row, "tenant_id"),
      name: str(row, "name"),
      status: str(row, "status") as Project["status"],
      createdAt: str(row, "created_at"),
    }));
  }

  getProject(tenantId: string, projectId: string): Project | null {
    const row = this.db
      .prepare("select id, tenant_id, name, status, created_at from projects where id = ? and tenant_id = ?")
      .get(projectId, tenantId) as Row | undefined;
    return row
      ? {
          id: str(row, "id"),
          tenantId: str(row, "tenant_id"),
          name: str(row, "name"),
          status: str(row, "status") as Project["status"],
          createdAt: str(row, "created_at"),
        }
      : null;
  }

  addMember(projectId: string, userId: string, role: ProjectRole): void {
    this.db
      .prepare("insert into project_members (project_id, user_id, role, created_at) values (?, ?, ?, ?) on conflict (project_id, user_id) do update set role = excluded.role")
      .run(projectId, userId, role, now());
  }

  removeMember(projectId: string, userId: string): void {
    this.db.prepare("delete from project_members where project_id = ? and user_id = ?").run(projectId, userId);
  }

  memberRole(projectId: string, userId: string): ProjectRole | null {
    const row = this.db
      .prepare("select role from project_members where project_id = ? and user_id = ?")
      .get(projectId, userId) as Row | undefined;
    return row ? (str(row, "role") as ProjectRole) : null;
  }

  listEnvironments(projectId: string): Environment[] {
    const rows = this.db
      .prepare("select id, project_id, name, kind from environments where project_id = ? order by kind")
      .all(projectId) as Row[];
    return rows.map((row) => ({
      id: str(row, "id"),
      projectId: str(row, "project_id"),
      name: str(row, "name"),
      kind: str(row, "kind") as Environment["kind"],
    }));
  }

  // ── 外部连接 ────────────────────────────────────────────────
  addConnection(input: {
    projectId: string;
    environmentId: string;
    externalProject: string;
    endpoint: string;
    identityMode: ExternalConnection["identityMode"];
    credentialRef: string | null;
    credentialVersion?: number;
  }): ExternalConnection {
    const id = crypto.randomUUID();
    const at = now();
    this.db
      .prepare(
        `insert into connections
         (id, project_id, environment_id, external_project, endpoint, protocol, identity_mode,
          credential_ref, credential_version, version, created_at)
         values (?, ?, ?, ?, ?, 'http-json', ?, ?, ?, 1, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.environmentId,
        input.externalProject,
        input.endpoint,
        input.identityMode,
        input.credentialRef,
        input.credentialRef ? (input.credentialVersion ?? 1) : 0,
        at,
      );
    return {
      id,
      projectId: input.projectId,
      environmentId: input.environmentId,
      externalProject: input.externalProject,
      endpoint: input.endpoint,
      protocol: "http-json",
      identityMode: input.identityMode,
      credentialRef: input.credentialRef,
      credentialVersion: input.credentialRef ? (input.credentialVersion ?? 1) : 0,
      version: 1,
      createdAt: at,
    };
  }

  listConnections(projectId: string, environmentId: string): ExternalConnection[] {
    const rows = this.db
      .prepare("select * from connections where project_id = ? and environment_id = ? order by created_at")
      .all(projectId, environmentId) as Row[];
    return rows.map(mapConnection);
  }

  getConnection(projectId: string, connectionId: string): ExternalConnection | null {
    const row = this.db
      .prepare("select * from connections where id = ? and project_id = ?")
      .get(connectionId, projectId) as Row | undefined;
    return row ? mapConnection(row) : null;
  }

  // ── 域定义版本 ──────────────────────────────────────────────
  saveDomainPackage(pkg: DomainPackage): DomainPackageVersion {
    const hash = contentHash(pkg);
    const existing = this.db
      .prepare("select * from domain_packages where domain_id = ? and version = ?")
      .get(pkg.domain_id, pkg.version) as Row | undefined;
    if (existing) {
      if (str(existing, "content_hash") !== hash) {
        throw new ConflictError(`域 ${pkg.domain_id}@${pkg.version} 已存在且内容不同；版本必须递增`);
      }
      return mapDomainPackage(existing);
    }
    const id = crypto.randomUUID();
    const at = now();
    this.db
      .prepare("insert into domain_packages (id, domain_id, version, content_hash, payload, created_at) values (?, ?, ?, ?, ?, ?)")
      .run(id, pkg.domain_id, pkg.version, hash, JSON.stringify(pkg), at);
    return { id, domainId: pkg.domain_id, version: pkg.version, contentHash: hash, payload: pkg as unknown as Record<string, unknown>, createdAt: at };
  }

  listDomainPackages(): DomainPackageVersion[] {
    const rows = this.db
      .prepare("select * from domain_packages order by domain_id, version")
      .all() as Row[];
    return rows.map(mapDomainPackage);
  }

  getDomainPackage(id: string): DomainPackageVersion | null {
    const row = this.db.prepare("select * from domain_packages where id = ?").get(id) as Row | undefined;
    return row ? mapDomainPackage(row) : null;
  }

  // ── 绑定 ────────────────────────────────────────────────────
  bindDomain(input: {
    projectId: string;
    environmentId: string;
    domainPackageId: string;
    connectionId: string;
    policy?: Record<string, unknown>;
  }): ProjectDomainBinding {
    const at = now();
    const existing = this.db
      .prepare("select * from bindings where project_id = ? and environment_id = ? and domain_package_id = ?")
      .get(input.projectId, input.environmentId, input.domainPackageId) as Row | undefined;
    if (existing) {
      // 重新绑定视为草稿变更：启用状态归零，版本递增，必须重新校验与发布。
      this.db
        .prepare("update bindings set connection_id = ?, policy = ?, enabled = 0, version = version + 1, updated_at = ? where id = ?")
        .run(input.connectionId, JSON.stringify(input.policy ?? {}), at, str(existing, "id"));
      return this.getBinding(str(existing, "id")) as ProjectDomainBinding;
    }
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `insert into bindings (id, project_id, environment_id, domain_package_id, connection_id, policy, enabled, version, updated_at)
         values (?, ?, ?, ?, ?, ?, 0, 1, ?)`,
      )
      .run(id, input.projectId, input.environmentId, input.domainPackageId, input.connectionId, JSON.stringify(input.policy ?? {}), at);
    return this.getBinding(id) as ProjectDomainBinding;
  }

  /** 删除一条绑定（历史版本快照保留，不受影响）。 */
  removeBinding(id: string): void {
    this.db.prepare("delete from bindings where id = ?").run(id);
  }

  getBinding(id: string): ProjectDomainBinding | null {
    const row = this.db.prepare("select * from bindings where id = ?").get(id) as Row | undefined;
    return row ? mapBinding(row) : null;
  }

  listBindings(projectId: string, environmentId: string): ProjectDomainBinding[] {
    const rows = this.db
      .prepare("select * from bindings where project_id = ? and environment_id = ? order by updated_at")
      .all(projectId, environmentId) as Row[];
    return rows.map(mapBinding);
  }

  setBindingEnabled(id: string, enabled: boolean): void {
    this.db
      .prepare("update bindings set enabled = ?, version = version + 1, updated_at = ? where id = ?")
      .run(enabled ? 1 : 0, now(), id);
  }

  // ── 发布 ────────────────────────────────────────────────────
  nextSeq(projectId: string, environmentId: string): number {
    const row = this.db
      .prepare("select coalesce(max(seq), 0) as seq from releases where project_id = ? and environment_id = ?")
      .get(projectId, environmentId) as Row;
    return num(row, "seq") + 1;
  }

  insertRelease(input: {
    projectId: string;
    environmentId: string;
    seq: number;
    snapshot: ProjectRelease["snapshot"];
    catalogHash: string;
    parentId: string | null;
    publisher: string;
    /** 发布并启用：与发布同一事务，避免「启用了但没发布」的中间态 */
    enableBindingIds?: string[];
  }): ProjectRelease {
    return tx(this.db, () => {
      if (input.enableBindingIds?.length) {
        const at = now();
        for (const id of input.enableBindingIds) {
          this.db
            .prepare("update bindings set enabled = 1, version = version + 1, updated_at = ? where id = ?")
            .run(at, id);
        }
      }
      const current = this.db
        .prepare("select id from releases where project_id = ? and environment_id = ? and active = 1")
        .get(input.projectId, input.environmentId) as Row | undefined;
      if (input.seq !== this.nextSeq(input.projectId, input.environmentId)) {
        throw new ConflictError("发布序号已变化，请刷新后重试");
      }
      if (current) {
        this.db.prepare("update releases set active = 0 where id = ?").run(str(current, "id"));
      }
      const id = crypto.randomUUID();
      const at = now();
      this.db
        .prepare(
          `insert into releases (id, project_id, environment_id, seq, snapshot, catalog_hash, parent_id, publisher, active, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(id, input.projectId, input.environmentId, input.seq, JSON.stringify(input.snapshot), input.catalogHash, input.parentId, input.publisher, at);
      return {
        id,
        projectId: input.projectId,
        environmentId: input.environmentId,
        seq: input.seq,
        snapshot: input.snapshot,
        catalogHash: input.catalogHash,
        parentId: input.parentId,
        publisher: input.publisher,
        active: true,
        createdAt: at,
      };
    });
  }

  activeRelease(projectId: string, environmentId: string): ProjectRelease | null {
    const row = this.db
      .prepare("select * from releases where project_id = ? and environment_id = ? and active = 1")
      .get(projectId, environmentId) as Row | undefined;
    return row ? mapRelease(row) : null;
  }

  listReleases(projectId: string, environmentId: string): ProjectRelease[] {
    const rows = this.db
      .prepare("select * from releases where project_id = ? and environment_id = ? order by seq desc")
      .all(projectId, environmentId) as Row[];
    return rows.map(mapRelease);
  }
}

function mapConnection(row: Row): ExternalConnection {
  return {
    id: str(row, "id"),
    projectId: str(row, "project_id"),
    environmentId: str(row, "environment_id"),
    externalProject: str(row, "external_project"),
    endpoint: str(row, "endpoint"),
    protocol: "http-json",
    identityMode: str(row, "identity_mode") as ExternalConnection["identityMode"],
    credentialRef: row["credential_ref"] === null ? null : str(row, "credential_ref"),
    credentialVersion: num(row, "credential_version"),
    version: num(row, "version"),
    createdAt: str(row, "created_at"),
  };
}

function mapDomainPackage(row: Row): DomainPackageVersion {
  return {
    id: str(row, "id"),
    domainId: str(row, "domain_id"),
    version: str(row, "version"),
    contentHash: str(row, "content_hash"),
    payload: JSON.parse(str(row, "payload")) as Record<string, unknown>,
    createdAt: str(row, "created_at"),
  };
}

function mapBinding(row: Row): ProjectDomainBinding {
  return {
    id: str(row, "id"),
    projectId: str(row, "project_id"),
    environmentId: str(row, "environment_id"),
    domainPackageId: str(row, "domain_package_id"),
    connectionId: str(row, "connection_id"),
    policy: JSON.parse(str(row, "policy")) as Record<string, unknown>,
    enabled: num(row, "enabled") === 1,
    version: num(row, "version"),
    updatedAt: str(row, "updated_at"),
  };
}

function mapRelease(row: Row): ProjectRelease {
  return {
    id: str(row, "id"),
    projectId: str(row, "project_id"),
    environmentId: str(row, "environment_id"),
    seq: num(row, "seq"),
    snapshot: JSON.parse(str(row, "snapshot")) as ProjectRelease["snapshot"],
    catalogHash: str(row, "catalog_hash"),
    parentId: row["parent_id"] === null ? null : str(row, "parent_id"),
    publisher: str(row, "publisher"),
    active: num(row, "active") === 1,
    createdAt: str(row, "created_at"),
  };
}
