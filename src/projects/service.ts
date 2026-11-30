/**
 * 项目接入与发布的服务层。管理页面、JSON API 与测试都调用这里，
 * 不允许绕过去直接写库——否则「页面能发布」与「测试能发布」会变成两套规则。
 */
import { Ajv } from "ajv";
import {
  domainPackageProblems,
  domainPackageSchema,
  type DomainPackage,
} from "../contracts/domain-package.ts";
import type { ProjectDomainBinding, ProjectRelease } from "../contracts/project.ts";
import { catalogHash } from "./catalog.ts";
import { ConflictError, ProjectStore } from "./store.ts";

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface BindingReport {
  bindingId: string;
  domainId: string;
  domainVersion: string;
  checks: CheckResult[];
  ok: boolean;
}

export interface PublishResult {
  ok: boolean;
  reason: string | null;
  reports: BindingReport[];
  release: ProjectRelease | null;
}

const ajv = new Ajv({ allErrors: true, strict: true });
const validatePackage = ajv.compile(domainPackageSchema);

export class InvalidDomainPackage extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`域配置包不合法：${problems.join("；")}`);
    this.name = "InvalidDomainPackage";
    this.problems = problems;
  }
}

export class ProjectService {
  private readonly store: ProjectStore;

  constructor(store: ProjectStore) {
    this.store = store;
  }

  /** 保存域定义版本前先校验：非法配置不允许进入目录。 */
  saveDomainPackage(pkg: DomainPackage) {
    const problems: string[] = [];
    if (!validatePackage(pkg)) {
      for (const error of validatePackage.errors ?? []) {
        problems.push(`${error.instancePath || "/"} ${error.message ?? ""}`.trim());
      }
    } else {
      problems.push(...domainPackageProblems(pkg));
    }
    if (problems.length > 0) throw new InvalidDomainPackage(problems);
    return this.store.saveDomainPackage(pkg);
  }

  /** 校验某个绑定：连接、域包 schema、写工具的幂等与核对。 */
  validateBinding(binding: ProjectDomainBinding): BindingReport {
    const checks: CheckResult[] = [];
    const connection = this.store.getConnection(binding.projectId, binding.connectionId);
    checks.push({
      name: "外部连接",
      ok: Boolean(connection) && connection?.environmentId === binding.environmentId,
      detail: connection
        ? `${connection.externalProject} · ${connection.endpoint}`
        : "连接不存在或不属于当前项目与环境",
    });

    if (connection) {
      const parsed = safeUrl(connection.endpoint);
      checks.push({
        name: "目标地址",
        ok: Boolean(parsed) && (parsed?.protocol === "http:" || parsed?.protocol === "https:"),
        detail: parsed ? parsed.origin : "端点不是合法的 http(s) 地址",
      });
    }

    const pkgRecord = this.store.getDomainPackage(binding.domainPackageId);
    if (!pkgRecord) {
      return { bindingId: binding.id, domainId: "?", domainVersion: "?", checks: [...checks, { name: "域定义", ok: false, detail: "域定义版本不存在" }], ok: false };
    }
    const pkg = pkgRecord.payload as unknown as DomainPackage;
    const schemaOk = validatePackage(pkg);
    checks.push({
      name: "域定义 schema",
      ok: schemaOk,
      detail: schemaOk ? `${pkg.domain_id}@${pkg.version}` : "配置包不满足契约",
    });

    const problems = schemaOk ? domainPackageProblems(pkg) : ["配置包未通过 schema"];
    checks.push({
      name: "写入约束",
      ok: problems.length === 0,
      detail: problems.length === 0 ? "写工具均声明业务键幂等与核对方式" : problems.join("；"),
    });

    if (connection?.identityMode === "shared_credential") {
      checks.push({
        name: "凭据引用",
        ok: Boolean(connection.credentialRef),
        detail: connection.credentialRef ? `credential v${connection.credentialVersion}` : "共享凭据模式缺少凭据引用",
      });
    }

    return {
      bindingId: binding.id,
      domainId: pkg.domain_id,
      domainVersion: pkg.version,
      checks,
      ok: checks.every((c) => c.ok),
    };
  }

  validateDraft(projectId: string, environmentId: string): BindingReport[] {
    return this.store
      .listBindings(projectId, environmentId)
      .map((binding) => this.validateBinding(binding));
  }

  /** 发布 = 校验全部绑定 + 同一事务内启用并冻结快照。任一绑定不合法则整批不发布。 */
  publish(input: { projectId: string; environmentId: string; publisher: string }): PublishResult {
    const bindings = this.store.listBindings(input.projectId, input.environmentId);
    if (bindings.length === 0) {
      return { ok: false, reason: "没有可发布的绑定", reports: [], release: null };
    }

    const reports = bindings.map((binding) => this.validateBinding(binding));
    if (reports.some((report) => !report.ok)) {
      return { ok: false, reason: "存在未通过校验的绑定", reports, release: null };
    }

    const snapshotBindings = bindings.map((binding) => {
      const pkg = this.store.getDomainPackage(binding.domainPackageId);
      const connection = this.store.getConnection(input.projectId, binding.connectionId);
      if (!pkg || !connection) throw new ConflictError("绑定引用的域或连接已失效");
      return {
        bindingId: binding.id,
        domainPackageId: pkg.id,
        domainId: pkg.domainId,
        domainVersion: pkg.version,
        packageHash: pkg.contentHash,
        connectionId: connection.id,
        connectionVersion: connection.version,
        policy: binding.policy,
        tools: ((pkg.payload as unknown as DomainPackage).tools ?? []).map((tool) => tool.id),
      };
    });

    const hash = catalogHash({
      projectId: input.projectId,
      environmentId: input.environmentId,
      bindings: snapshotBindings,
    });

    const parent = this.store.activeRelease(input.projectId, input.environmentId);
    const release = this.store.insertRelease({
      projectId: input.projectId,
      environmentId: input.environmentId,
      seq: this.store.nextSeq(input.projectId, input.environmentId),
      snapshot: {
        bindings: snapshotBindings,
        connectionVersions: Object.fromEntries(snapshotBindings.map((b) => [b.connectionId, b.connectionVersion])),
      },
      catalogHash: hash,
      parentId: parent?.id ?? null,
      publisher: input.publisher,
      enableBindingIds: bindings.map((b) => b.id),
    });

    return { ok: true, reason: null, reports, release };
  }

  /**
   * 基于某个历史版本重新发布：先按快照恢复绑定（多余的绑定移除），再走同一条发布校验。
   * 快照引用的域定义或连接已不存在时整体拒绝，不静默降级。
   */
  publishFrom(input: { projectId: string; environmentId: string; sourceReleaseId: string; publisher: string }): PublishResult {
    const source = this.store
      .listReleases(input.projectId, input.environmentId)
      .find((release) => release.id === input.sourceReleaseId);
    if (!source) return { ok: false, reason: "源版本不存在", reports: [], release: null };

    const wanted = new Set(source.snapshot.bindings.map((binding) => binding.domainId));
    for (const binding of this.store.listBindings(input.projectId, input.environmentId)) {
      const pkg = this.store.getDomainPackage(binding.domainPackageId);
      if (!pkg || !wanted.has(pkg.domainId)) this.store.removeBinding(binding.id);
    }

    for (const item of source.snapshot.bindings) {
      const pkg = this.store.getDomainPackage(item.domainPackageId);
      if (!pkg) {
        return { ok: false, reason: `旧版本引用的域定义已不存在：${item.domainId}@${item.domainVersion}`, reports: [], release: null };
      }
      const connection = this.store.getConnection(input.projectId, item.connectionId);
      if (!connection) {
        return { ok: false, reason: `旧版本引用的连接已不存在：${item.domainId}`, reports: [], release: null };
      }
      this.store.bindDomain({
        projectId: input.projectId,
        environmentId: input.environmentId,
        domainPackageId: pkg.id,
        connectionId: connection.id,
        policy: item.policy,
      });
    }

    return this.publish({ projectId: input.projectId, environmentId: input.environmentId, publisher: input.publisher });
  }

  /** 暂停：立即阻止新调用，不要求先发布一次。 */
  pause(projectId: string, environmentId: string): void {
    for (const binding of this.store.listBindings(projectId, environmentId)) {
      this.store.setBindingEnabled(binding.id, false);
    }
  }

  /**
   * 重新启用：只有出现在当前 active 发布快照里的绑定可以恢复，
   * 也就是说「不能拿一份没发布过的草稿启用」。
   */
  enable(bindingId: string): void {
    const binding = this.store.getBinding(bindingId);
    if (!binding) throw new ConflictError("绑定不存在");
    const release = this.store.activeRelease(binding.projectId, binding.environmentId);
    const inRelease = release?.snapshot.bindings.some((b) => b.bindingId === bindingId) ?? false;
    if (!inRelease) throw new ConflictError("该绑定不在当前发布版本中，需要重新发布");
    this.store.setBindingEnabled(bindingId, true);
  }

  /** 运行时唯一入口：只读取 active 发布与已启用绑定。 */
  resolveRelease(projectId: string, environmentId: string): { release: ProjectRelease; bindings: ProjectDomainBinding[] } | null {
    const release = this.store.activeRelease(projectId, environmentId);
    if (!release) return null;
    const ids = new Set(release.snapshot.bindings.map((b) => b.bindingId));
    const bindings = this.store
      .listBindings(projectId, environmentId)
      .filter((binding) => binding.enabled && ids.has(binding.id));
    if (bindings.length === 0) return null;
    return { release, bindings };
  }
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
