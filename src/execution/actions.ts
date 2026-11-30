/**
 * 写动作的生命周期。闸门只负责「能不能执行」，这里负责「这次执行到哪一步了」：
 *
 *   proposed → awaiting_approval → authorized → dispatching → succeeded
 *                     │                │             ├→ failed
 *                     ├→ denied        └→ invalidated├→ unknown
 *                     └→ expired
 *
 * 三条不能让步的规则：
 * - 审批绑定参数哈希、发布版本与策略版本，任一变化即失效；
 * - 消费用条件更新，同一动作只有一个调用方能把它推进到 dispatching；
 * - 结果未知时停在 unknown，只能按业务操作键只读核对，不自动重发。
 */
import type { DatabaseSync } from "node:sqlite";
import { contentHash } from "../projects/catalog.ts";
import type { DomainPackage } from "../contracts/domain-package.ts";
import type { ProjectService } from "../projects/service.ts";
import type { ProjectStore } from "../projects/store.ts";
import { executeCall, prepareCall, type Caller, type ExecutionResult, type GateDeps, type PreparedCall } from "./gate.ts";

export type ActionStatus =
  | "proposed"
  | "awaiting_approval"
  | "authorized"
  | "dispatching"
  | "succeeded"
  | "failed"
  | "unknown"
  | "rejected"
  | "denied"
  | "expired"
  | "invalidated";

export interface ActionRecord {
  id: string;
  projectId: string;
  environmentId: string;
  releaseId: string;
  bindingId: string;
  toolId: string;
  accountId: string;
  opKey: string;
  params: Record<string, unknown>;
  paramsHash: string;
  reconcileToolId: string | null;
  status: ActionStatus;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalRecord {
  id: string;
  actionId: string;
  accountId: string;
  role: string;
  paramsHash: string;
  releaseId: string;
  policyVersion: string;
  decision: "approve" | "deny";
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
}

export class ActionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ActionError";
    this.code = code;
  }
}

const TTL_MS = 10 * 60_000;
const REQUIRED: Record<string, number> = { none: 0, single: 1, dual: 2 };

type Row = Record<string, unknown>;
const iso = (ms: number): string => new Date(ms).toISOString();

const mapAction = (row: Row): ActionRecord => ({
  id: String(row["id"]),
  projectId: String(row["project_id"]),
  environmentId: String(row["environment_id"]),
  releaseId: String(row["release_id"]),
  bindingId: String(row["binding_id"]),
  toolId: String(row["tool_id"]),
  accountId: String(row["account_id"]),
  opKey: String(row["op_key"]),
  params: JSON.parse(String(row["params"])) as Record<string, unknown>,
  paramsHash: String(row["params_hash"]),
  reconcileToolId: row["reconcile_tool_id"] === null ? null : String(row["reconcile_tool_id"]),
  status: String(row["status"]) as ActionStatus,
  expiresAt: String(row["expires_at"]),
  createdAt: String(row["created_at"]),
  updatedAt: String(row["updated_at"]),
});

const mapApproval = (row: Row): ApprovalRecord => ({
  id: String(row["id"]),
  actionId: String(row["action_id"]),
  accountId: String(row["account_id"]),
  role: String(row["role"]),
  paramsHash: String(row["params_hash"]),
  releaseId: String(row["release_id"]),
  policyVersion: String(row["policy_version"]),
  decision: String(row["decision"]) as "approve" | "deny",
  expiresAt: String(row["expires_at"]),
  consumedAt: row["consumed_at"] === null ? null : String(row["consumed_at"]),
  createdAt: String(row["created_at"]),
});

export class ActionsStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  insert(input: Omit<ActionRecord, "id" | "createdAt" | "updatedAt">): ActionRecord {
    const id = crypto.randomUUID();
    const at = iso(Date.now());
    this.db
      .prepare(
        `insert into actions (id, project_id, environment_id, release_id, binding_id, tool_id, account_id,
           op_key, params, params_hash, reconcile_tool_id, status, expires_at, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.environmentId,
        input.releaseId,
        input.bindingId,
        input.toolId,
        input.accountId,
        input.opKey,
        JSON.stringify(input.params),
        input.paramsHash,
        input.reconcileToolId,
        input.status,
        input.expiresAt,
        at,
        at,
      );
    return { ...input, id, createdAt: at, updatedAt: at };
  }

  get(id: string): ActionRecord | null {
    const row = this.db.prepare("select * from actions where id = ?").get(id) as Row | undefined;
    return row ? mapAction(row) : null;
  }

  findByOpKey(projectId: string, environmentId: string, opKey: string): ActionRecord | null {
    const row = this.db
      .prepare("select * from actions where project_id = ? and environment_id = ? and op_key = ?")
      .get(projectId, environmentId, opKey) as Row | undefined;
    return row ? mapAction(row) : null;
  }

  listByProject(projectId: string, limit = 50): ActionRecord[] {
    return (this.db.prepare("select * from actions where project_id = ? order by created_at desc limit ?").all(projectId, limit) as Row[]).map(mapAction);
  }

  setStatus(id: string, to: ActionStatus, from?: ActionStatus[]): boolean {
    const at = iso(Date.now());
    if (from && from.length > 0) {
      const placeholders = from.map(() => "?").join(",");
      const result = this.db
        .prepare(`update actions set status = ?, updated_at = ? where id = ? and status in (${placeholders})`)
        .run(to, at, id, ...from);
      return Number(result.changes) === 1;
    }
    const result = this.db.prepare("update actions set status = ?, updated_at = ? where id = ?").run(to, at, id);
    return Number(result.changes) === 1;
  }

  /** 原子消费：只有 authorized 且未过期的动作能被推入 dispatching。 */
  claim(id: string): boolean {
    const at = iso(Date.now());
    const result = this.db
      .prepare("update actions set status = 'dispatching', updated_at = ? where id = ? and status = 'authorized' and expires_at > ?")
      .run(at, id, at);
    return Number(result.changes) === 1;
  }

  addApproval(input: Omit<ApprovalRecord, "id" | "createdAt" | "consumedAt">): ApprovalRecord {
    const id = crypto.randomUUID();
    const at = iso(Date.now());
    this.db
      .prepare(
        `insert into approvals (id, action_id, account_id, role, params_hash, release_id, policy_version, decision, expires_at, consumed_at, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)`,
      )
      .run(id, input.actionId, input.accountId, input.role, input.paramsHash, input.releaseId, input.policyVersion, input.decision, input.expiresAt, at);
    return { ...input, id, createdAt: at, consumedAt: null };
  }

  approvals(actionId: string): ApprovalRecord[] {
    return (this.db.prepare("select * from approvals where action_id = ? order by created_at").all(actionId) as Row[]).map(mapApproval);
  }

  addDispatch(actionId: string, attempt: number): string {
    const id = crypto.randomUUID();
    this.db
      .prepare("insert into dispatches (id, action_id, attempt, status, started_at) values (?, ?, ?, 'started', ?)")
      .run(id, actionId, attempt, iso(Date.now()));
    return id;
  }

  finishDispatch(id: string, status: "succeeded" | "failed" | "unknown", code: string | null): void {
    this.db.prepare("update dispatches set status = ?, code = ?, finished_at = ? where id = ?").run(status, code, iso(Date.now()), id);
  }

  nextAttempt(actionId: string): number {
    const row = this.db.prepare("select coalesce(max(attempt), 0) as n from dispatches where action_id = ?").get(actionId) as Row;
    return Number(row["n"]) + 1;
  }

  dispatches(actionId: string): Array<{ id: string; status: string; code: string | null }> {
    return (this.db.prepare("select id, status, code from dispatches where action_id = ? order by attempt").all(actionId) as Row[]).map((row) => ({
      id: String(row["id"]),
      status: String(row["status"]),
      code: row["code"] === null ? null : String(row["code"]),
    }));
  }
}

export interface ActionServiceDeps {
  store: ProjectStore;
  service: ProjectService;
  gate: GateDeps;
  db: DatabaseSync;
}

export class ActionService {
  readonly actions: ActionsStore;
  private readonly deps: ActionServiceDeps;

  constructor(deps: ActionServiceDeps) {
    this.deps = deps;
    this.actions = new ActionsStore(deps.db);
  }

  /** 提议：前置校验通过后落库；同一业务键重放返回同一动作。 */
  propose(
    caller: Caller,
    input: { projectId: string; environmentId: string; toolId: string; args: Record<string, unknown>; opKey: string; ttlMs?: number },
  ): { ok: true; action: ActionRecord; prepared: PreparedCall } | { ok: false; decision: { stage: string; code: string; detail: string } } {
    const prepared = prepareCall(
      this.deps.gate,
      caller,
      { projectId: input.projectId, environmentId: input.environmentId, toolId: input.toolId, args: input.args, opKey: input.opKey },
      { requireApproval: false },
    );
    if (!prepared.ok) return { ok: false, decision: { stage: prepared.stage, code: prepared.code, detail: prepared.detail } };
    if (prepared.call.effect !== "write") {
      throw new ActionError("not_a_write", "只读工具不需要走动作生命周期");
    }

    const paramsHash = contentHash(input.args);
    const existing = this.actions.findByOpKey(input.projectId, input.environmentId, input.opKey);
    if (existing) {
      if (existing.paramsHash !== paramsHash) throw new ActionError("idempotency_conflict", "同一业务操作键提交了不同参数");
      return { ok: true, action: existing, prepared: prepared.call };
    }

    const ttl = input.ttlMs ?? TTL_MS;
    const status: ActionStatus = prepared.call.approvalPolicy === "none" ? "authorized" : "awaiting_approval";
    const action = this.actions.insert({
      projectId: input.projectId,
      environmentId: input.environmentId,
      releaseId: prepared.call.releaseId,
      bindingId: prepared.call.bindingId,
      toolId: prepared.call.toolId,
      accountId: caller.userId,
      opKey: input.opKey,
      params: input.args,
      paramsHash,
      reconcileToolId: this.reconcileToolOf(prepared.call.projectId, prepared.call.bindingId, prepared.call.toolId),
      status,
      expiresAt: iso(Date.now() + ttl),
    });
    return { ok: true, action, prepared: prepared.call };
  }

  approve(
    caller: Caller,
    actionId: string,
    decision: "approve" | "deny",
    policyVersion?: string,
  ): { ok: true; action: ActionRecord } | { ok: false; code: string; detail: string } {
    const action = this.actions.get(actionId);
    if (!action) return { ok: false, code: "not_found", detail: "动作不存在" };
    if (action.status !== "awaiting_approval") return { ok: false, code: "not_pending", detail: `当前状态 ${action.status}` };
    if (Date.parse(action.expiresAt) <= Date.now()) {
      this.actions.setStatus(actionId, "expired", ["awaiting_approval"]);
      return { ok: false, code: "expired", detail: "确认已过期" };
    }

    const fresh = this.revalidate(caller, action);
    if (!fresh.ok) {
      this.actions.setStatus(actionId, "invalidated", ["awaiting_approval"]);
      return { ok: false, code: fresh.code, detail: fresh.detail };
    }

    try {
      this.actions.addApproval({
        actionId,
        accountId: caller.userId,
        role: caller.roles[0] ?? "member",
        paramsHash: action.paramsHash,
        releaseId: action.releaseId,
        policyVersion: policyVersion ?? fresh.catalogHash,
        decision,
        expiresAt: action.expiresAt,
      });
    } catch {
      return { ok: false, code: "already_voted", detail: "该身份已经对这次动作做出决定" };
    }

    if (decision === "deny") {
      this.actions.setStatus(actionId, "denied", ["awaiting_approval"]);
      return { ok: true, action: this.actions.get(actionId) as ActionRecord };
    }

    const needed = REQUIRED[fresh.preparation.approvalPolicy] ?? 1;
    const approved = this.actions.approvals(actionId).filter((item) => item.decision === "approve").length;
    if (approved >= needed) this.actions.setStatus(actionId, "authorized", ["awaiting_approval"]);
    return { ok: true, action: this.actions.get(actionId) as ActionRecord };
  }

  /** 消费：先复核发布与工具仍有效，再用条件更新抢占。 */
  claim(actionId: string, caller: Caller): { ok: true; action: ActionRecord; prepared: PreparedCall } | { ok: false; code: string; detail: string } {
    const action = this.actions.get(actionId);
    if (!action) return { ok: false, code: "not_found", detail: "动作不存在" };
    if (action.status === "dispatching") return { ok: false, code: "already_claimed", detail: "动作已被消费" };
    if (action.status !== "authorized") return { ok: false, code: "not_authorized", detail: `当前状态 ${action.status}` };

    const fresh = this.revalidate(caller, action);
    if (!fresh.ok) {
      this.actions.setStatus(actionId, "invalidated", ["authorized"]);
      return { ok: false, code: fresh.code, detail: fresh.detail };
    }
    if (!this.actions.claim(actionId)) {
      const latest = this.actions.get(actionId);
      return { ok: false, code: "claim_rejected", detail: `抢占失败，当前状态 ${latest?.status ?? "unknown"}` };
    }
    return { ok: true, action: this.actions.get(actionId) as ActionRecord, prepared: fresh.preparation };
  }

  async execute(actionId: string, caller: Caller): Promise<{ ok: true; action: ActionRecord; result: ExecutionResult } | { ok: false; code: string; detail: string }> {
    const action = this.actions.get(actionId);
    if (!action) return { ok: false, code: "not_found", detail: "动作不存在" };
    if (action.status !== "dispatching") return { ok: false, code: "not_dispatching", detail: `当前状态 ${action.status}` };

    const prepared = prepareCall(
      this.deps.gate,
      caller,
      { projectId: action.projectId, environmentId: action.environmentId, bindingId: action.bindingId, toolId: action.toolId, args: action.params, opKey: action.opKey },
      { requireApproval: false },
    );
    if (!prepared.ok) {
      this.actions.setStatus(actionId, "invalidated", ["dispatching"]);
      return { ok: false, code: prepared.code, detail: prepared.detail };
    }

    const attempt = this.actions.nextAttempt(actionId);
    const dispatchId = this.actions.addDispatch(actionId, attempt);
    const result = await executeCall(this.deps.gate, caller, prepared.call);

    let status: ActionStatus;
    if (result.ok) {
      status = "succeeded";
    } else if (
      result.stage === "dispatch" &&
      // 5xx、断流、坏响应都可能已经提交；4xx 是业务拒绝，确定没有副作用。
      (result.code === "dispatch_failed" || result.code === "invalid_json" || result.code === "redirect_rejected" || /^http_5/.test(result.code))
    ) {
      status = "unknown";
    } else {
      status = "failed";
    }

    this.actions.setStatus(actionId, status, ["dispatching"]);
    this.actions.finishDispatch(dispatchId, status === "succeeded" ? "succeeded" : status === "unknown" ? "unknown" : "failed", result.ok ? null : result.code);
    return { ok: true, action: this.actions.get(actionId) as ActionRecord, result };
  }

  /** 结果未知时按业务操作键只读核对；不重发写入。 */
  async reconcile(actionId: string, caller: Caller): Promise<{ ok: true; action: ActionRecord } | { ok: false; code: string; detail: string }> {
    const action = this.actions.get(actionId);
    if (!action) return { ok: false, code: "not_found", detail: "动作不存在" };
    if (action.status !== "unknown") return { ok: false, code: "not_unknown", detail: `当前状态 ${action.status}` };
    if (!action.reconcileToolId) return { ok: false, code: "no_reconcile_tool", detail: "该工具没有声明核对方式" };

    const prepared = prepareCall(
      this.deps.gate,
      caller,
      { projectId: action.projectId, environmentId: action.environmentId, bindingId: action.bindingId, toolId: action.reconcileToolId, args: { op_key: action.opKey } },
      { requireApproval: false },
    );
    if (!prepared.ok) return { ok: false, code: prepared.code, detail: prepared.detail };

    const result = await executeCall(this.deps.gate, caller, prepared.call);
    if (!result.ok) return { ok: false, code: result.code, detail: result.detail };

    const found = result.body !== null && typeof result.body === "object" && Object.keys(result.body as Record<string, unknown>).length > 0;
    this.actions.setStatus(actionId, found ? "succeeded" : "failed", ["unknown"]);
    return { ok: true, action: this.actions.get(actionId) as ActionRecord };
  }

  private revalidate(caller: Caller, action: ActionRecord):
    | { ok: true; preparation: PreparedCall; catalogHash: string }
    | { ok: false; code: string; detail: string } {
    const resolved = this.deps.service.resolveRelease(action.projectId, action.environmentId);
    if (!resolved || resolved.release.id !== action.releaseId) {
      return { ok: false, code: "stale_release", detail: "发布版本已变化，旧动作失效" };
    }
    if (contentHash(action.params) !== action.paramsHash) {
      return { ok: false, code: "params_changed", detail: "参数与落库时不一致" };
    }
    const prepared = prepareCall(
      this.deps.gate,
      caller,
      { projectId: action.projectId, environmentId: action.environmentId, bindingId: action.bindingId, toolId: action.toolId, args: action.params, opKey: action.opKey },
      { requireApproval: false },
    );
    if (!prepared.ok) return { ok: false, code: prepared.code, detail: prepared.detail };
    if (prepared.call.releaseId !== action.releaseId || prepared.call.bindingId !== action.bindingId) {
      return { ok: false, code: "stale_binding", detail: "工具绑定已变化" };
    }
    return { ok: true, preparation: prepared.call, catalogHash: resolved.release.catalogHash };
  }

  private reconcileToolOf(projectId: string, bindingId: string, toolId: string): string | null {
    const binding = this.deps.store.getBinding(bindingId);
    if (!binding) return null;
    const record = this.deps.store.getDomainPackage(binding.domainPackageId);
    if (!record) return null;
    const pkg = record.payload as unknown as DomainPackage;
    const tool = pkg.tools.find((candidate) => candidate.id === toolId);
    void projectId;
    return tool?.reconcile_tool_id ?? null;
  }
}
