/**
 * 发布版本之间的差异。
 *
 * 只比较可核对的结构：工具增删、绑定里的域版本与连接版本变化。
 * 不比较策略内部字段的自由文本，避免「看起来变了但没人能读」。
 */
import type { ProjectRelease } from "../contracts/project.ts";

export interface ReleaseDiff {
  addedTools: string[];
  removedTools: string[];
  changedBindings: Array<{ domainId: string; field: "domainVersion" | "connectionVersion"; from: string; to: string }>;
  addedDomains: string[];
  removedDomains: string[];
}

export function diffReleases(previous: ProjectRelease | null, current: ProjectRelease): ReleaseDiff {
  const before = previous?.snapshot.bindings ?? [];
  const after = current.snapshot.bindings;

  const toolsOf = (bindings: ProjectRelease["snapshot"]["bindings"]): Set<string> =>
    new Set(bindings.flatMap((binding) => binding.tools));
  const beforeTools = toolsOf(before);
  const afterTools = toolsOf(after);

  const beforeDomains = new Map(before.map((binding) => [binding.domainId, binding]));
  const afterDomains = new Map(after.map((binding) => [binding.domainId, binding]));

  const changedBindings: ReleaseDiff["changedBindings"] = [];
  for (const [domainId, next] of afterDomains) {
    const prev = beforeDomains.get(domainId);
    if (!prev) continue;
    if (prev.domainVersion !== next.domainVersion) {
      changedBindings.push({ domainId, field: "domainVersion", from: prev.domainVersion, to: next.domainVersion });
    }
    if (prev.connectionVersion !== next.connectionVersion) {
      changedBindings.push({
        domainId,
        field: "connectionVersion",
        from: String(prev.connectionVersion),
        to: String(next.connectionVersion),
      });
    }
  }

  return {
    addedTools: [...afterTools].filter((tool) => !beforeTools.has(tool)).sort(),
    removedTools: [...beforeTools].filter((tool) => !afterTools.has(tool)).sort(),
    changedBindings,
    addedDomains: [...afterDomains.keys()].filter((id) => !beforeDomains.has(id)).sort(),
    removedDomains: [...beforeDomains.keys()].filter((id) => !afterDomains.has(id)).sort(),
  };
}

export function summarizeDiff(diff: ReleaseDiff): string {
  const parts: string[] = [];
  if (diff.addedDomains.length > 0) parts.push(`+域 ${diff.addedDomains.join("、")}`);
  if (diff.removedDomains.length > 0) parts.push(`-域 ${diff.removedDomains.join("、")}`);
  if (diff.addedTools.length > 0) parts.push(`+工具 ${diff.addedTools.length}`);
  if (diff.removedTools.length > 0) parts.push(`-工具 ${diff.removedTools.length}`);
  for (const change of diff.changedBindings) {
    parts.push(`${change.domainId} ${change.field === "domainVersion" ? "域版本" : "连接版本"} ${change.from}→${change.to}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "与上一版一致";
}
