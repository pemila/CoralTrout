/**
 * 业务域配置包（DomainPackageVersion）的校验契约。
 *
 * 一份配置包描述「某个业务域在某个版本下有哪些能力」，不含真实凭据与目标地址——
 * 目标与凭据属于项目绑定（见 project.ts）。发布前必须通过本 schema。
 */
import type { SchemaObject } from "ajv";

export type Effect = "read" | "write";
export type Reversibility = "reversible" | "compensable" | "irreversible";
export type Impact = "single_record" | "batch" | "service_wide";
export type ApprovalPolicy = "none" | "single" | "dual";
export type IdentityMode = "user_passthrough" | "shared_credential" | "none";

export interface ToolContract {
  id: string;
  /** 何时该选它：一句人话 */
  intent: string;
  /** 选错了会怎样：用于设计断言，也用于判断它是否真的值得交给 Agent */
  counterexample: string;
  effect: Effect;
  reversibility: Reversibility;
  impact: Impact;
  approval_policy: ApprovalPolicy;
  identity: IdentityMode;
  timeout_ms: number;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  idempotency?: { mode: "none" | "business_key"; key_fields?: string[] };
  /** 结果未知时的只读核对方式，写工具必填（人类可读说明） */
  reconciliation?: string;
  /** 结果未知时实际调用的只读工具 ID，必须是本域内的 read 工具 */
  reconcile_tool_id?: string;
  target?: { method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; path: string };
}

export interface ConnectionSlot {
  name: string;
  protocol: "http-json";
  required: boolean;
}

export interface DomainPackage {
  domain_id: string;
  version: string;
  title: string;
  description?: string;
  connection_slots: ConnectionSlot[];
  policy_defaults?: Record<string, unknown>;
  tools: ToolContract[];
}

const toolSchema: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "intent",
    "counterexample",
    "effect",
    "reversibility",
    "impact",
    "approval_policy",
    "identity",
    "timeout_ms",
    "input_schema",
  ],
  properties: {
    id: { type: "string", pattern: "^[a-z][a-z0-9_]{2,47}$" },
    intent: { type: "string", minLength: 8 },
    counterexample: { type: "string", minLength: 8 },
    effect: { enum: ["read", "write"] },
    reversibility: { enum: ["reversible", "compensable", "irreversible"] },
    impact: { enum: ["single_record", "batch", "service_wide"] },
    approval_policy: { enum: ["none", "single", "dual"] },
    identity: { enum: ["user_passthrough", "shared_credential", "none"] },
    timeout_ms: { type: "integer", minimum: 100, maximum: 60000 },
    input_schema: { type: "object" },
    output_schema: { type: "object" },
    idempotency: {
      type: "object",
      additionalProperties: false,
      required: ["mode"],
      properties: {
        mode: { enum: ["none", "business_key"] },
        key_fields: { type: "array", minItems: 1, items: { type: "string" } },
      },
    },
    reconciliation: { type: "string", minLength: 4 },
    reconcile_tool_id: { type: "string", pattern: "^[a-z][a-z0-9_]{2,47}$" },
    target: {
      type: "object",
      additionalProperties: false,
      required: ["method", "path"],
      properties: {
        method: { enum: ["GET", "POST", "PATCH", "PUT", "DELETE"] },
        path: { type: "string", pattern: "^/" },
      },
    },
  },
};

export const domainPackageSchema: SchemaObject = {
  $id: "https://grouper.local/schemas/domain-package.json",
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  additionalProperties: false,
  required: ["domain_id", "version", "title", "connection_slots", "tools"],
  properties: {
    domain_id: { type: "string", pattern: "^[a-z][a-z0-9-]{2,31}$" },
    version: { type: "string", pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+$" },
    title: { type: "string", minLength: 1 },
    description: { type: "string" },
    connection_slots: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "protocol", "required"],
        properties: {
          name: { type: "string", pattern: "^[a-z][a-z0-9_]{2,31}$" },
          protocol: { enum: ["http-json"] },
          required: { type: "boolean" },
        },
      },
    },
    policy_defaults: { type: "object" },
    tools: { type: "array", minItems: 1, items: { $ref: "#/definitions/tool" } },
  },
  definitions: { tool: toolSchema },
};

/**
 * 配置包的业务规则（schema 表达不了的）：
 * 写工具必须声明业务键幂等与核对方式，否则不允许发布启用。
 */
export function domainPackageProblems(pkg: DomainPackage): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const tool of pkg.tools) {
    if (ids.has(tool.id)) problems.push(`工具 ID 重复：${tool.id}`);
    ids.add(tool.id);
    if (tool.effect === "write") {
      if (tool.idempotency?.mode !== "business_key") {
        problems.push(`${tool.id}：写工具必须声明 idempotency.mode = business_key`);
      }
      if (!tool.reconciliation) problems.push(`${tool.id}：写工具必须声明 reconciliation`);
      if (tool.approval_policy === "none") problems.push(`${tool.id}：写工具不允许 approval_policy = none`);
    }
    if (tool.effect === "read" && tool.approval_policy === "dual") {
      problems.push(`${tool.id}：读工具不应要求双人确认`);
    }
  }
  return problems;
}
