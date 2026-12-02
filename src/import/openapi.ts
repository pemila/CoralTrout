/**
 * OpenAPI 3（JSON）→ 域配置包草稿。
 *
 * 只做「机械翻译」，不做安全判断：
 * - 路径与方法 → 工具与目标；
 * - 参数与 requestBody → input_schema；
 * - 写工具缺 idempotency / reconciliation 时**不替人类编**，而是列入 problems，
 *   保存时会因域配置包校验失败而被拦下。
 *
 * 支持的扩展（写在 operation 或根节点 `x-control-plane` 下）：
 * - domain_id / version / title / description / routing（路由与业务对象声明）
 * - identity: user_passthrough | shared_credential | none
 * - approval: none | single | dual
 * - reversibility / impact
 * - idempotency: { mode: "business_key", key_fields: [...] }
 * - reconciliation: 人类可读说明
 * - reconcile_tool_id
 * - counterexample / intent
 */
import type { DomainPackage, ToolContract } from "../contracts/domain-package.ts";

export interface OpenApiImportResult {
  pkg: DomainPackage;
  problems: string[];
  endpoint: string | null;
}

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
type Method = (typeof METHODS)[number];
const CONTROL_PLANE_EXTENSION = "x-control-plane";

type Doc = Record<string, unknown>;
const obj = (value: unknown): Doc => (value && typeof value === "object" ? (value as Doc) : {});
const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function readControlPlaneExtension(node: Doc, location: string): Doc {
  if (Object.hasOwn(node, "x-grouper")) {
    throw new Error(`${location}：请将 x-grouper 改为 ${CONTROL_PLANE_EXTENSION}`);
  }
  return obj(node[CONTROL_PLANE_EXTENSION]);
}

/** 域标识用连字符（契约要求 ^[a-z][a-z0-9-]{2,31}$）。 */
function slug(value: string): string {
  return snake(value).replace(/_/g, "-").slice(0, 32).replace(/-+$/g, "");
}

function snake(value: string): string {
  return value
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/^_+|_+$/g, "")
    .replace(/_{2,}/g, "_");
}

/** 解析本地 $ref（#/components/schemas/X），带深度与环保护。 */
function resolveSchema(doc: Doc, schema: unknown, depth = 0): Record<string, unknown> {
  const raw = obj(schema);
  if (depth > 6) return { type: "object" };
  const ref = str(raw["$ref"]);
  if (!ref) return raw;
  const prefix = "#/components/schemas/";
  if (!ref.startsWith(prefix)) return raw;
  const name = ref.slice(prefix.length);
  const components = obj(obj(doc["components"])["schemas"]);
  return resolveSchema(doc, components[name], depth + 1);
}

function mergeParameters(doc: Doc, pathItem: Doc, operation: Doc): { schema: Record<string, unknown>; problems: string[] } {
  const problems: string[] = [];
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const all = [...(Array.isArray(pathItem["parameters"]) ? pathItem["parameters"] : []), ...(Array.isArray(operation["parameters"]) ? operation["parameters"] : [])];

  for (const entry of all) {
    const parameter = obj(entry);
    const name = str(parameter["name"]);
    const location = str(parameter["in"]);
    if (!name || !location) continue;
    if (!["path", "query"].includes(location)) continue;
    const schema = resolveSchema(doc, parameter["schema"]);
    properties[name] = { ...schema };
    if (location === "path" || parameter["required"] === true) required.push(name);
  }

  return {
    schema: {
      type: "object",
      additionalProperties: false,
      ...(required.length > 0 ? { required } : {}),
      properties,
    },
    problems,
  };
}

function bodySchema(doc: Doc, operation: Doc): { schema: Record<string, unknown> | null; required: string[] } {
  const body = obj(operation["requestBody"]);
  const content = obj(body["content"]);
  const media = obj(content["application/json"] ?? content["application/*+json"]);
  const schema = media["schema"];
  if (!schema) return { schema: null, required: [] };
  const resolved = resolveSchema(doc, schema);
  const required = Array.isArray(resolved["required"]) ? (resolved["required"] as string[]) : [];
  return { schema: resolved, required };
}

function mergeInput(parameters: Record<string, unknown>, body: { schema: Record<string, unknown> | null; required: string[] }): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    type: "object",
    additionalProperties: false,
    properties: { ...(obj(parameters["properties"]) as Record<string, unknown>) },
  };
  const required = new Set<string>(Array.isArray(parameters["required"]) ? (parameters["required"] as string[]) : []);
  if (body.schema) {
    for (const [key, value] of Object.entries(obj(body.schema["properties"]))) {
      (merged["properties"] as Record<string, unknown>)[key] = value;
    }
    for (const key of body.required) required.add(key);
  }
  if (required.size > 0) merged["required"] = [...required];
  return merged;
}

export function importOpenApi(input: unknown, options: { domainId?: string; version?: string } = {}): OpenApiImportResult {
  const doc = obj(input);
  const problems: string[] = [];
  const openapi = str(doc["openapi"]);
  if (!openapi || !openapi.startsWith("3.")) problems.push("只支持 OpenAPI 3.x（字段 openapi 缺失或版本不符）");

  const defaults = readControlPlaneExtension(doc, "OpenAPI 根节点");
  const info = obj(doc["info"]);
  const title = str(defaults["title"]) ?? str(info["title"]) ?? "未命名业务域";
  const rawDomainId = str(defaults["domain_id"]) ?? options.domainId ?? title;
  const domainId = slug(rawDomainId) || "domain";
  if (!slug(rawDomainId)) problems.push(`无法从标题推导 domain_id：请在 ${CONTROL_PLANE_EXTENSION}.domain_id 指定（小写字母开头，3–32 位）`);
  if (!/^[a-z][a-z0-9-]{2,31}$/.test(domainId)) problems.push(`domain_id 不合法：${domainId}（需小写字母开头，3–32 位）`);

  const servers = Array.isArray(doc["servers"]) ? doc["servers"] : [];
  const endpoint = servers.length > 0 ? str(obj(servers[0])["url"]) : null;
  if (!endpoint) problems.push("缺少 servers[0].url：连接地址需要人工填写");

  const tools: ToolContract[] = [];
  const paths = obj(doc["paths"]);

  for (const [path, rawPathItem] of Object.entries(paths)) {
    const pathItem = obj(rawPathItem);
    for (const method of METHODS) {
      const operation = obj(pathItem[method]);
      if (!operation || Object.keys(operation).length === 0) continue;

      const extension = readControlPlaneExtension(operation, `${method.toUpperCase()} ${path}`);
      const operationId = str(operation["operationId"]);
      const fallback = `${method}_${path}`;
      const toolId = snake(operationId ?? fallback).slice(0, 48);
      if (!operationId) problems.push(`${method.toUpperCase()} ${path}：缺 operationId，已按路径生成 ${toolId}，建议人工命名`);

      const effect = method === "get" ? "read" : "write";
      const parameters = mergeParameters(doc, pathItem, operation);
      const body = effect === "write" ? bodySchema(doc, operation) : { schema: null, required: [] };
      const inputSchema = mergeInput(parameters.schema, body);

      const identity = (str(extension["identity"]) ?? str(defaults["identity"]) ?? "user_passthrough") as ToolContract["identity"];
      const approval = (str(extension["approval"]) ?? (effect === "write" ? "single" : "none")) as ToolContract["approval_policy"];
      const reversibility = (str(extension["reversibility"]) ?? (effect === "write" ? "compensable" : "reversible")) as ToolContract["reversibility"];
      const impact = (str(extension["impact"]) ?? "single_record") as ToolContract["impact"];

      const idempotency = extension["idempotency"] as ToolContract["idempotency"] | undefined;
      const reconciliation = str(extension["reconciliation"]) ?? undefined;

      if (effect === "write") {
        if (!idempotency || idempotency.mode !== "business_key") {
          problems.push(`${toolId}：写工具缺 ${CONTROL_PLANE_EXTENSION}.idempotency（business_key），保存会被拦下`);
        }
        if (!reconciliation) problems.push(`${toolId}：写工具缺 ${CONTROL_PLANE_EXTENSION}.reconciliation，保存会被拦下`);
      }

      tools.push({
        id: toolId,
        intent:
          str(extension["intent"]) ??
          (str(operation["summary"]) && (str(operation["summary"]) as string).length >= 8
            ? (str(operation["summary"]) as string)
            : `${str(operation["summary"]) ?? "调用"}（${method.toUpperCase()} ${path}）`),
        counterexample: str(extension["counterexample"]) ?? `未填反例：${toolId} 选错时会请求错误的 ${method.toUpperCase()} 目标`,
        effect,
        reversibility,
        impact,
        approval_policy: approval,
        identity,
        timeout_ms: effect === "write" ? 8000 : 5000,
        input_schema: inputSchema,
        ...(idempotency && idempotency.mode === "business_key" ? { idempotency } : {}),
        ...(reconciliation ? { reconciliation } : {}),
        ...(str(extension["reconcile_tool_id"]) ? { reconcile_tool_id: str(extension["reconcile_tool_id"]) as string } : {}),
        target: { method: method.toUpperCase() as "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path },
      });
    }
  }

  if (tools.length === 0) problems.push("没有可转换的路径（paths 为空或方法不受支持）");

  // 路由声明由业务域自带；导入器只透传，不替业务域编词。
  const rawRouting = defaults["routing"];
  const routing =
    rawRouting && typeof rawRouting === "object" && !Array.isArray(rawRouting)
      ? (rawRouting as DomainPackage["routing"])
      : null;

  const pkg: DomainPackage = {
    domain_id: domainId,
    version: str(defaults["version"]) ?? options.version ?? "0.1.0",
    title,
    ...(str(info["description"]) ? { description: str(info["description"]) as string } : {}),
    connection_slots: [{ name: `${domainId.replace(/-/g, "_")}_api`.slice(0, 32), protocol: "http-json", required: true }],
    ...(routing ? { routing } : {}),
    tools,
  };

  return { pkg, problems, endpoint };
}

/** 供页面直接使用：解析文本，错误统一成可读消息。 */
export function importOpenApiText(text: string, options: { domainId?: string; version?: string } = {}): OpenApiImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`OpenAPI 文件必须是 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  return importOpenApi(parsed, options);
}
