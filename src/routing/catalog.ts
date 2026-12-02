/**
 * 授权候选与业务对象匹配。
 *
 * 三条边界：
 * - 控制平面只知道「候选来自哪份已发布配置」，不认识具体业务域；
 * - 消息属于哪个域、对象长什么样、有哪些动作词，全部来自业务域配置包的 `routing` 声明；
 * - 匹配只在授权集合内进行；匹配不到就拒绝，匹配到多个就问业务对象。
 */
import type { BusinessObjectRef, DomainActionSpec, DomainObjectSpec, DomainPackage, DomainRoutingSpec } from "../contracts/domain-package.ts";
import type { ProjectService } from "../projects/service.ts";
import type { ProjectStore } from "../projects/store.ts";

export interface CandidateTool {
  projectId: string;
  projectName: string;
  environmentId: string;
  releaseId: string;
  bindingId: string;
  domainId: string;
  toolId: string;
  effect: "read" | "write";
  intent: string;
  counterexample: string;
  /** 工具的输入 JSON Schema，直接作为模型工具定义 */
  parameters: Record<string, unknown>;
  /** 业务域自带的路由声明；旧配置包可能没有 */
  routing: DomainRoutingSpec | null;
}

export interface RoutingResult {
  outcome: "matched" | "ambiguous" | "denied";
  /** 当前身份可用的全部候选（已按发布与成员关系过滤） */
  candidates: CandidateTool[];
  matched: CandidateTool[];
  businessObject: BusinessObjectRef | null;
  question: string | null;
  reason: string | null;
}

/** 某个业务域声明过的路由信息；用于判断「这句话是不是别的域的事」。 */
export interface DomainHint {
  domainId: string;
  title: string;
  keywords: string[];
}

/** 只读取「身份可用 + 已发布 + 已启用」的能力。 */
export function authorizedCandidates(input: {
  store: ProjectStore;
  service: ProjectService;
  tenantId: string;
  userId: string;
}): CandidateTool[] {
  const out: CandidateTool[] = [];
  for (const project of input.store.listProjects(input.tenantId)) {
    if (input.store.memberRole(project.id, input.userId) === null) continue;
    const environment = input.store.listEnvironments(project.id).find((env) => env.kind === "test");
    if (!environment) continue;
    const resolved = input.service.resolveRelease(project.id, environment.id);
    if (!resolved) continue;
    for (const binding of resolved.bindings) {
      const record = input.store.getDomainPackage(binding.domainPackageId);
      if (!record) continue;
      const pkg = record.payload as unknown as DomainPackage;
      for (const tool of pkg.tools) {
        out.push({
          projectId: project.id,
          projectName: project.name,
          environmentId: environment.id,
          releaseId: resolved.release.id,
          bindingId: binding.id,
          domainId: pkg.domain_id,
          toolId: tool.id,
          effect: tool.effect,
          intent: tool.intent,
          counterexample: tool.counterexample,
          parameters: tool.input_schema,
          routing: pkg.routing ?? null,
        });
      }
    }
  }
  return out;
}

/**
 * 已保存的业务域目录：用于「这个请求是不是本平台某个域的事」。
 * 只取声明了 routing 的包，每个域取一份（同域多版本时取关键字最全的一份）。
 */
export function domainHintsFromStore(store: ProjectStore): DomainHint[] {
  return domainHints(
    store.listDomainPackages().map((record) => ({
      domainId: record.domainId,
      title: String((record.payload as { title?: unknown }).title ?? record.domainId),
      version: record.version,
      routing: (record.payload as { routing?: DomainRoutingSpec }).routing ?? null,
    })),
  );
}

/** 版本比较只用于「同一域取最新定义」，比较 x.y.z 的数字段。 */
function versionRank(version: string): number {
  return version.split(".").reduce((acc, part) => acc * 1000 + (Number.parseInt(part, 10) || 0), 0);
}

/** 同一域有多个版本时只取最新那一版：新版本改词表就应当生效。 */
function latestByDomain<T extends { domainId: string; version: string }>(records: T[]): T[] {
  const latest = new Map<string, T>();
  for (const record of records) {
    const current = latest.get(record.domainId);
    if (!current || versionRank(record.version) > versionRank(current.version)) latest.set(record.domainId, record);
  }
  return [...latest.values()];
}

export function domainHints(
  records: Array<{ domainId: string; title: string; version: string; routing: DomainRoutingSpec | null }>,
): DomainHint[] {
  const hints: DomainHint[] = [];
  for (const record of latestByDomain(records)) {
    // 域关键词 + 动作词都算「这句话像不像本域的事」；动作词本来就只在本域内使用。
    const keywords = [...(record.routing?.keywords ?? []), ...(record.routing?.actions ?? []).flatMap((action) => action.keywords)];
    if (keywords.length === 0) continue;
    hints.push({ domainId: record.domainId, title: record.title, keywords });
  }
  return hints;
}

/**
 * 归属判定用的词表：来自**域目录**而不是授权候选。
 * 语言理解与授权是两件事——用户没有权限时，也要先认出「他在说哪个域/对象」，再由闸门拒绝。
 */
export function routingVocabularyFromStore(store: ProjectStore): { actions: DomainActionSpec[]; objects: DomainObjectSpec[] } {
  const actions = new Map<string, DomainActionSpec>();
  const objects = new Map<string, DomainObjectSpec>();
  for (const record of latestByDomain(store.listDomainPackages())) {
    const routing = (record.payload as { routing?: DomainRoutingSpec }).routing ?? null;
    for (const action of routing?.actions ?? []) if (!actions.has(action.key)) actions.set(action.key, action);
    for (const spec of routing?.objects ?? []) if (!objects.has(spec.kind)) objects.set(spec.kind, spec);
  }
  return { actions: [...actions.values()], objects: [...objects.values()] };
}

/** 候选里声明过的业务对象规格，去重后按声明顺序返回。 */
export function objectSpecsOf(candidates: CandidateTool[]): DomainObjectSpec[] {
  const byKind = new Map<string, DomainObjectSpec>();
  for (const candidate of candidates) {
    for (const spec of candidate.routing?.objects ?? []) {
      if (!byKind.has(spec.kind)) byKind.set(spec.kind, spec);
    }
  }
  return [...byKind.values()];
}

export function normalizeObjectId(id: string, normalize: DomainObjectSpec["normalize"]): string {
  const trimmed = id.trim();
  if (normalize === "lower") return trimmed.toLowerCase();
  if (normalize === "none") return trimmed;
  return trimmed.toUpperCase();
}

/**
 * 从用户话里识别业务对象引用。
 * 只认业务域声明的 mention 正则，不内置任何 ID 形态。
 */
export function extractObjectReference(text: string, specs: DomainObjectSpec[]): BusinessObjectRef | null {
  for (const spec of specs) {
    if (!spec.mention) continue;
    const match = new RegExp(spec.mention).exec(text);
    if (!match) continue;
    const raw = spec.id_template ? applyTemplate(spec.id_template, match) : (match[1] ?? match[0]);
    if (!raw) continue;
    return { kind: spec.kind, id: normalizeObjectId(raw, spec.normalize), label: spec.label };
  }
  return null;
}

/** 用捕获组拼出规范 ID：模板里的 {1}、{2} 对应正则的捕获组。 */
function applyTemplate(template: string, match: RegExpExecArray): string {
  return template.replace(/\{(\d+)\}/g, (_all, index: string) => match[Number(index)] ?? "");
}

/** 关键词命中：只做子串匹配，不做分词，避免把语言知识塞进控制平面。 */
export function matchedKeywords(text: string, keywords: string[]): string[] {
  return keywords.filter((keyword) => keyword.length > 0 && text.includes(keyword));
}

export function routeIntent(intent: string, candidates: CandidateTool[], hints: DomainHint[] = []): RoutingResult {
  const businessObject = extractObjectReference(intent, objectSpecsOf(candidates));
  if (candidates.length === 0) {
    return { outcome: "denied", candidates, matched: [], businessObject, question: null, reason: "当前身份没有任何已发布且已启用的能力" };
  }

  // 先看这句话命中了哪些业务域；命中的域一个都没授权时，直接拒绝而不是硬套。
  const hinted = hints
    .map((hint) => ({ hint, keywords: matchedKeywords(intent, hint.keywords) }))
    .filter((entry) => entry.keywords.length > 0);
  let inScope = candidates;
  if (hinted.length > 0) {
    const domains = new Set(hinted.map((entry) => entry.hint.domainId));
    inScope = candidates.filter((candidate) => domains.has(candidate.domainId));
    if (inScope.length === 0) {
      const titles = hinted.map((entry) => entry.hint.title).join(" / ");
      const words = [...new Set(hinted.flatMap((entry) => entry.keywords))].join(" / ");
      return {
        outcome: "denied",
        candidates,
        matched: [],
        businessObject,
        question: null,
        reason: `已授权的能力里没有与该请求相关的业务域（${titles}；提到：${words}）`,
      };
    }
  }

  const projects = new Map<string, CandidateTool[]>();
  for (const candidate of inScope) {
    const list = projects.get(candidate.projectId) ?? [];
    list.push(candidate);
    projects.set(candidate.projectId, list);
  }

  if (projects.size > 1) {
    return {
      outcome: "ambiguous",
      candidates,
      matched: inScope,
      businessObject,
      question: `这次请求涉及 ${projects.size} 个有授权的项目，请说明是哪个项目或店铺的业务`,
      reason: "多个项目都有匹配能力",
    };
  }

  return { outcome: "matched", candidates, matched: inScope, businessObject, question: null, reason: null };
}
