/**
 * 目录与快照哈希。
 *
 * 哈希要覆盖「会改变执行语义」的内容：工具 schema、目标、身份模式、审批策略、
 * 超时、幂等、结果处理与适配器版本。只哈希工具名是没有意义的。
 */
import { createHash } from "node:crypto";

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sort(value));
}

function sort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sort);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = sort(record[key]);
    return out;
  }
  return value;
}

export function contentHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export interface CatalogInput {
  projectId: string;
  environmentId: string;
  bindings: Array<{
    bindingId: string;
    domainPackageId: string;
    domainId: string;
    domainVersion: string;
    packageHash: string;
    connectionId: string;
    connectionVersion: number;
    policy: Record<string, unknown>;
    tools: string[];
  }>;
}

export function catalogHash(input: CatalogInput): string {
  return contentHash({
    project: input.projectId,
    environment: input.environmentId,
    bindings: [...input.bindings].sort((a, b) => a.bindingId.localeCompare(b.bindingId)),
  });
}
