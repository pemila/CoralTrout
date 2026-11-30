/**
 * 工具调用闸门。执行顺序是固定的，不允许调用方跳过任何一步：
 *
 *   工具查找 → 参数校验 → 身份与租户 → 当前策略 → 目标解析 → 审批要求 → 调度
 *
 * 三条硬规则：
 * - 目标地址只能来自项目连接，调用参数不能提供 URL；
 * - 身份透传只在 `user_passthrough` 模式下发生，共享凭据与无鉴权绝不附带用户 token；
 * - 结果必须按 output_schema 校验后才返回给编排器。
 */
import { Ajv } from "ajv";
import type { AnySchema, ValidateFunction } from "ajv";
import type { DomainPackage, ToolContract } from "../contracts/domain-package.ts";
import type { ExternalConnection, ProjectDomainBinding } from "../contracts/project.ts";
import type { EventLog } from "./events.ts";
import { DispatchError, httpDispatch, type DispatchInput, type DispatchResult } from "../adapters/http-json/client.ts";
import type { CredentialStore } from "../credentials/store.ts";
import type { ProjectService } from "../projects/service.ts";
import type { ProjectStore } from "../projects/store.ts";

export type Stage = "lookup" | "params" | "identity" | "policy" | "target" | "approval" | "dispatch" | "result";

export interface Caller {
  tenantId: string;
  userId: string;
  roles: string[];
  /** 用户 bearer；只有 user_passthrough 工具会用到它 */
  token?: string;
}

export interface ApprovalRecord {
  userId: string;
  role: string;
}

export interface ToolCall {
  projectId: string;
  environmentId: string;
  /** 同一工具出现在多个绑定时必须指定，否则视为歧义 */
  bindingId?: string;
  toolId: string;
  args: Record<string, unknown>;
  /** 写操作必需：业务操作键，重试与恢复沿用 */
  opKey?: string;
  approvals?: ApprovalRecord[];
}

export interface PreparedCall {
  projectId: string;
  environmentId: string;
  releaseId: string;
  bindingId: string;
  toolId: string;
  domainId: string;
  domainVersion: string;
  packageHash: string;
  effect: ToolContract["effect"];
  approvalPolicy: ToolContract["approval_policy"];
  identity: ToolContract["identity"];
  timeoutMs: number;
  opKey: string | null;
  /** 共享凭据的明文只在内存里存在，用于出站请求；不写日志、不进事件 */
  credentialSecret: string | null;
  outputSchema: Record<string, unknown> | null;
  params: Record<string, unknown>;
  target: { method: string; url: string; headers: Record<string, string>; body: string | null };
}

export type GateDecision = { ok: true; call: PreparedCall } | { ok: false; stage: Stage; code: string; detail: string };

export type ExecutionResult =
  | { ok: true; status: number; body: unknown }
  | { ok: false; stage: Stage; code: string; detail: string };

export interface GateDeps {
  store: ProjectStore;
  service: ProjectService;
  dispatch?: (input: DispatchInput) => Promise<DispatchResult>;
  events?: EventLog;
  credentials?: CredentialStore;
}

const ajv = new Ajv({ allErrors: true, strict: false });
const validators = new Map<string, ValidateFunction>();

function validatorFor(key: string, schema: Record<string, unknown>): ValidateFunction {
  const cached = validators.get(key);
  if (cached) return cached;
  const compiled = ajv.compile(schema as unknown as AnySchema);
  validators.set(key, compiled);
  return compiled;
}

const deny = (stage: Stage, code: string, detail: string): GateDecision => ({ ok: false, stage, code, detail });

export interface PrepareOptions {
  /** false 时只做前置校验并报告审批策略，用于把动作落库为「待确认」 */
  requireApproval?: boolean;
}

function decide(deps: GateDeps, caller: Caller, call: ToolCall, options: PrepareOptions = {}): GateDecision {
  // ① 工具查找：只认当前 active 发布里、已启用的绑定；不允许按名字全局查。
  const project = deps.store.getProject(caller.tenantId, call.projectId);
  if (!project) return deny("identity", "project_not_found", "项目不存在或不在当前租户范围");

  const resolved = deps.service.resolveRelease(call.projectId, call.environmentId);
  if (!resolved) return deny("lookup", "no_active_release", "没有已启用且已发布的配置");

  const matches: Array<{ binding: ProjectDomainBinding; tool: ToolContract; pkg: DomainPackage; hash: string }> = [];
  for (const binding of resolved.bindings) {
    if (call.bindingId && binding.id !== call.bindingId) continue;
    const record = deps.store.getDomainPackage(binding.domainPackageId);
    if (!record) continue;
    const pkg = record.payload as unknown as DomainPackage;
    const tool = pkg.tools.find((candidate) => candidate.id === call.toolId);
    if (tool) matches.push({ binding, tool, pkg, hash: record.contentHash });
  }
  if (matches.length === 0) return deny("lookup", "tool_not_found", `目录中没有工具 ${call.toolId}`);
  if (matches.length > 1) return deny("lookup", "ambiguous_tool", "同一工具出现在多个绑定中，必须指定绑定");
  const found = matches[0] as { binding: ProjectDomainBinding; tool: ToolContract; pkg: DomainPackage; hash: string };

  // ② 参数校验：额外字段一律拒绝，不靠下游容错。
  const validateInput = validatorFor(`${found.hash}:${found.tool.id}:in`, found.tool.input_schema);
  if (!validateInput(call.args)) {
    return deny("params", "invalid_args", ajv.errorsText(validateInput.errors));
  }

  // ③ 身份与租户：项目已按租户取到；再校验工具所需的身份模式可满足。
  const connection = deps.store.getConnection(found.binding.projectId, found.binding.connectionId);
  if (!connection) return deny("identity", "connection_missing", "绑定引用的连接不存在");
  if (found.tool.identity === "user_passthrough" && !caller.userId) {
    return deny("identity", "identity_required", "该工具要求用户身份透传");
  }
  let credentialSecret: string | null = null;
  if (found.tool.identity === "shared_credential") {
    if (!connection.credentialRef) {
      return deny("identity", "credential_missing", "该工具要求共享凭据，但连接没有凭据引用");
    }
    const credential = deps.credentials?.get(project.id, connection.credentialRef);
    if (!credential) {
      return deny("identity", "credential_missing", "凭据不存在或不属于当前项目");
    }
    if (credential.version !== connection.credentialVersion) {
      return deny("identity", "credential_stale", "凭据版本已变化，需要重新绑定连接");
    }
    credentialSecret = deps.credentials?.reveal(project.id, credential.id) ?? null;
    if (!credentialSecret) {
      return deny("identity", "credential_unreadable", "凭据无法解密，检查主密钥");
    }
  }

  // ④ 当前策略：写操作必须带业务操作键；审批策略必须是已知值。
  if (found.tool.effect === "write" && !call.opKey) {
    return deny("policy", "op_key_required", "写操作必须提供业务操作键");
  }
  if (!["none", "single", "dual"].includes(found.tool.approval_policy)) {
    return deny("policy", "policy_invalid", "未知的审批策略");
  }

  // ⑤ 目标解析：主机来自连接，路径来自工具定义，参数只能填充路径与查询。
  const target = buildTarget(connection, found.tool, call.args);
  if (!target.ok) return deny("target", target.code, target.detail);

  // ⑥ 审批要求：人数与身份都必须满足，且审批人不能是同一个人凑两次。
  if ((options.requireApproval ?? true) && found.tool.approval_policy !== "none") {
    const approvals = call.approvals ?? [];
    const distinct = new Set(approvals.map((approval) => approval.userId));
    const needed = found.tool.approval_policy === "dual" ? 2 : 1;
    if (distinct.size < needed) {
      return deny("approval", "approval_required", `需要 ${needed} 个不同身份批准，当前 ${distinct.size} 个`);
    }
  }

  return {
    ok: true,
    call: {
      projectId: found.binding.projectId,
      environmentId: found.binding.environmentId,
      releaseId: resolved.release.id,
      bindingId: found.binding.id,
      toolId: found.tool.id,
      domainId: found.pkg.domain_id,
      domainVersion: found.pkg.version,
      packageHash: found.hash,
      effect: found.tool.effect,
      approvalPolicy: found.tool.approval_policy,
      identity: found.tool.identity,
      timeoutMs: found.tool.timeout_ms,
      opKey: call.opKey ?? null,
      credentialSecret,
      outputSchema: found.tool.output_schema ?? null,
      params: target.params,
      target: {
        method: found.tool.target?.method ?? (found.tool.effect === "read" ? "GET" : "POST"),
        url: target.url,
        headers: target.headers,
        body: target.body,
      },
    },
  };
}


/** 闸门决策入口：统一在这里发事件，拒绝也要留痕。 */
export function prepareCall(deps: GateDeps, caller: Caller, call: ToolCall, options: PrepareOptions = {}): GateDecision {
  const decision = decide(deps, caller, call, options);
  deps.events?.emit({
    type: "gate_decision",
    projectId: call.projectId,
    bindingId: decision.ok ? decision.call.bindingId : null,
    toolId: call.toolId,
    stage: decision.ok ? null : decision.stage,
    outcome: decision.ok ? "allowed" : "denied",
    code: decision.ok ? null : decision.code,
    durationMs: null,
    detail: decision.ok ? null : { detail: decision.detail, args: call.args },
  });
  return decision;
}

async function run(deps: GateDeps, caller: Caller, prepared: PreparedCall): Promise<ExecutionResult> {
  const dispatch = deps.dispatch ?? httpDispatch;
  const headers: Record<string, string> = { accept: "application/json", ...prepared.target.headers };
  if (prepared.target.body !== null) headers["content-type"] = "application/json";
  if (prepared.effect === "write" && prepared.opKey) headers["idempotency-key"] = prepared.opKey;
  // 身份映射 v0：租户是服务端事实，永远由服务端写入；用户标识只在透传模式出现。
  // 真实系统里这两项来自凭据或 JWT，由连接的身份映射配置决定。
  headers["x-tenant-id"] = caller.tenantId;
  headers["x-environment-id"] = prepared.environmentId;
  if (prepared.identity === "user_passthrough") headers["x-user-id"] = caller.userId;
  if (prepared.identity === "user_passthrough" && caller.token) headers["authorization"] = `Bearer ${caller.token}`;
  if (prepared.identity === "shared_credential" && prepared.credentialSecret) {
    headers["authorization"] = `Bearer ${prepared.credentialSecret}`;
  }

  let result: DispatchResult;
  try {
    result = await dispatch({
      method: prepared.target.method,
      url: prepared.target.url,
      headers,
      body: prepared.target.body,
      timeoutMs: prepared.timeoutMs,
    });
  } catch (error) {
    if (error instanceof DispatchError) {
      return { ok: false, stage: "dispatch", code: error.code, detail: error.message };
    }
    return { ok: false, stage: "dispatch", code: "dispatch_failed", detail: error instanceof Error ? error.message : String(error) };
  }

  if (result.status >= 400) {
    return { ok: false, stage: "dispatch", code: `http_${result.status}`, detail: summarize(result.body) };
  }

  // ⑦ 结果校验：不合 schema 的输出不返回给编排器。
  if (prepared.outputSchema) {
    const validate = validatorFor(`out:${prepared.domainId}:${prepared.domainVersion}:${prepared.toolId}`, prepared.outputSchema);
    if (!validate(result.body)) {
      return { ok: false, stage: "result", code: "bad_output", detail: ajv.errorsText(validate.errors) };
    }
  }

  return { ok: true, status: result.status, body: result.body };
}


/** 执行入口：调度与结果都记事件，敏感字段在采集端脱敏。 */
export async function executeCall(deps: GateDeps, caller: Caller, prepared: PreparedCall): Promise<ExecutionResult> {
  const started = Date.now();
  const result = await run(deps, caller, prepared);
  deps.events?.emit({
    type: "result",
    projectId: prepared.projectId,
    bindingId: prepared.bindingId,
    toolId: prepared.toolId,
    stage: result.ok ? null : result.stage,
    outcome: result.ok ? "succeeded" : "failed",
    code: result.ok ? null : result.code,
    durationMs: Date.now() - started,
    detail: result.ok ? { status: result.status } : { detail: result.detail, status: null },
  });
  return result;
}

type TargetResult =
  | { ok: true; url: string; params: Record<string, unknown>; headers: Record<string, string>; body: string | null }
  | { ok: false; code: string; detail: string };

function buildTarget(connection: ExternalConnection, tool: ToolContract, args: Record<string, unknown>): TargetResult {
  let base: URL;
  try {
    base = new URL(connection.endpoint);
  } catch {
    return { ok: false, code: "endpoint_invalid", detail: "连接端点不是合法 URL" };
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    return { ok: false, code: "endpoint_invalid", detail: "连接端点必须是 http(s)" };
  }

  const path = tool.target?.path ?? "/";
  const remaining: Record<string, unknown> = { ...args };
  let resolvedPath = path;
  for (const [name, value] of Object.entries(args)) {
    const token = `{${name}}`;
    if (!resolvedPath.includes(token)) continue;
    if (typeof value !== "string" && typeof value !== "number") {
      return { ok: false, code: "path_param_invalid", detail: `路径参数 ${name} 必须是字符串或数字` };
    }
    resolvedPath = resolvedPath.split(token).join(encodeURIComponent(String(value)));
    delete remaining[name];
  }
  if (resolvedPath.includes("{")) {
    return { ok: false, code: "path_param_missing", detail: "路径参数未全部提供" };
  }
  if (resolvedPath.includes("..") || resolvedPath.includes("//")) {
    return { ok: false, code: "path_invalid", detail: "路径包含非法片段" };
  }

  const url = new URL(base.pathname.replace(/\/$/, "") + resolvedPath, base.origin);
  if (url.origin !== base.origin) {
    return { ok: false, code: "target_not_allowed", detail: "解析后的目标超出了连接允许的主机" };
  }

  const method = tool.target?.method ?? (tool.effect === "read" ? "GET" : "POST");
  const headers: Record<string, string> = {};
  let body: string | null = null;

  if (method === "GET" || method === "DELETE") {
    for (const [key, value] of Object.entries(remaining)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
  } else {
    body = JSON.stringify(remaining);
  }

  return { ok: true, url: url.toString(), params: args, headers, body };
}

function summarize(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 200);
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const message = record["message"] ?? record["error"];
    if (typeof message === "string") return message.slice(0, 200);
  }
  return "下游返回错误";
}
