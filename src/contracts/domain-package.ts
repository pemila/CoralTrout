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

/**
 * 业务对象声明：**对象怎么从用户话里认出来、从哪个入参核实**由业务域定义，
 * 控制平面只按声明通用地使用，不内置任何具体域的 ID 形态或字段名。
 */
export interface DomainObjectSpec {
  /** 业务域自定义的对象类型，例如 order */
  kind: string;
  /** 展示用名称，例如 订单 */
  label: string;
  /** 工具入参里承载对象标识的字段名，按优先级排列 */
  id_params: string[];
  /** 从用户消息里识别对象引用的正则；捕获组 1 是 ID，没有捕获组时取整个匹配 */
  mention?: string;
  /** 用捕获组拼出规范 ID，例如 SO-{1}；省略时用捕获组 1 或整个匹配 */
  id_template?: string;
  /** ID 规范化方式 */
  normalize?: "upper" | "lower" | "none";
}

/** 同一业务域内不同动作的说法，用于判断「是不是另一项独立请求」。 */
export interface DomainActionSpec {
  key: string;
  keywords: string[];
}

/** 业务域自带的路由声明：关键词、动作词与业务对象。 */
export interface DomainRoutingSpec {
  /** 这条消息像不像本域的事 */
  keywords?: string[];
  actions?: DomainActionSpec[];
  /** 一个业务域可以有多个业务对象，例如申请单与发票 */
  objects?: DomainObjectSpec[];
}

/** 任务记忆与路由里引用的业务对象；label 来自业务域声明。 */
export interface BusinessObjectRef {
  kind: string;
  id: string;
  label?: string;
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
  /** 路由声明由业务域提供，控制平面不内置具体域的词表 */
  routing?: DomainRoutingSpec;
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

const objectSchema: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "label", "id_params"],
  properties: {
    kind: { type: "string", pattern: "^[a-z][a-z0-9_]{1,31}$" },
    label: { type: "string", minLength: 1 },
    id_params: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    mention: { type: "string", minLength: 1 },
    id_template: { type: "string", minLength: 1 },
    normalize: { enum: ["upper", "lower", "none"] },
  },
};

const routingSchema: SchemaObject = {
  type: "object",
  additionalProperties: false,
  properties: {
    keywords: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    actions: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "keywords"],
        properties: {
          key: { type: "string", pattern: "^[a-z][a-z0-9_]{1,31}$" },
          keywords: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
        },
      },
    },
    objects: { type: "array", minItems: 1, items: { $ref: "#/definitions/object" } },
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
    routing: { $ref: "#/definitions/routing" },
    tools: { type: "array", minItems: 1, items: { $ref: "#/definitions/tool" } },
  },
  definitions: { tool: toolSchema, routing: routingSchema, object: objectSchema },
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
  problems.push(...routingProblems(pkg));
  return problems;
}

/**
 * 路由声明的自洽性：正则要能编译，对象字段名要真的出现在某个工具的入参里。
 * 这里只检查「声明是否可用」，不检查任何具体业务域的词。
 */
function routingProblems(pkg: DomainPackage): string[] {
  const routing = pkg.routing;
  if (!routing) return [];
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const action of routing.actions ?? []) {
    if (keys.has(action.key)) problems.push(`routing.actions 重复的 key：${action.key}`);
    keys.add(action.key);
    if (action.keywords.length === 0) problems.push(`routing.actions.${action.key}：至少需要一个关键词`);
  }
  const declared = new Set<string>();
  for (const tool of pkg.tools) {
    const properties = tool.input_schema?.["properties"];
    if (properties && typeof properties === "object") {
      for (const name of Object.keys(properties as Record<string, unknown>)) declared.add(name);
    }
  }
  const kinds = new Set<string>();
  for (const object of routing.objects ?? []) {
    if (kinds.has(object.kind)) problems.push(`routing.objects 重复的 kind：${object.kind}`);
    kinds.add(object.kind);
    if (object.mention) {
      try {
        new RegExp(object.mention);
      } catch {
        problems.push(`routing.objects.${object.kind}.mention 不是合法的正则：${object.mention}`);
      }
    }
    if (object.id_template && !/\{\d+\}/.test(object.id_template)) {
      problems.push(`routing.objects.${object.kind}.id_template 需要用 {1} 这样的捕获组占位`);
    }
    for (const param of object.id_params) {
      if (!declared.has(param)) problems.push(`routing.objects.${object.kind}.id_params 里的 ${param} 没有任何工具入参使用`);
    }
  }
  return problems;
}
