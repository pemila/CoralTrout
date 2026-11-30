/**
 * 授权候选与业务对象匹配。
 *
 * 这里替代原型里的关键词 `routeIntent()`：可用的能力来自**当前身份能用的已发布配置**，
 * 不是代码里写死的三个域。匹配只在授权集合内进行；匹配不到就拒绝，匹配到多个就问业务对象。
 */
import type { DomainPackage } from "../contracts/domain-package.ts";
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
}

export interface RoutingResult {
  outcome: "matched" | "ambiguous" | "denied";
  /** 当前身份可用的全部候选（已按发布与成员关系过滤） */
  candidates: CandidateTool[];
  matched: CandidateTool[];
  businessObject: { kind: "order" | "service" | "request" | "invoice"; id: string } | null;
  question: string | null;
  reason: string | null;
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
        });
      }
    }
  }
  return out;
}

const DOMAIN_HINTS: Array<{ domain: string; pattern: RegExp }> = [
  { domain: "commerce", pattern: /订单|物流|快递|退款|退货|售后|破损|杯子/ },
  { domain: "operations", pattern: /告警|服务|静默|发布|回滚|重启|摘流|运维/ },
  { domain: "procurement", pattern: /报销|发票|采购|申请单|审批|预算/ },
];

export function extractBusinessObject(intent: string): RoutingResult["businessObject"] {
  const order = /SO[- ]?(\d{3})/i.exec(intent);
  if (order) return { kind: "order", id: `SO-${order[1]}` };
  const request = /\b((?:R|BX)-\d{2,6})\b/i.exec(intent);
  if (request) return { kind: "request", id: (request[1] as string).toUpperCase() };
  const service = /\b([a-z][a-z0-9-]*-api)\b/i.exec(intent);
  if (service) return { kind: "service", id: (service[1] as string).toLowerCase() };
  const invoice = /\b(FP-[0-9]+(?:-[0-9]+)*)\b/i.exec(intent);
  if (invoice) return { kind: "invoice", id: (invoice[1] as string).toUpperCase() };
  return null;
}

export function routeIntent(intent: string, candidates: CandidateTool[]): RoutingResult {
  const businessObject = extractBusinessObject(intent);
  if (candidates.length === 0) {
    return { outcome: "denied", candidates, matched: [], businessObject, question: null, reason: "当前身份没有任何已发布且已启用的能力" };
  }

  const hinted = DOMAIN_HINTS.filter((hint) => hint.pattern.test(intent)).map((hint) => hint.domain);
  const inScope = hinted.length === 0 ? candidates : candidates.filter((candidate) => hinted.includes(candidate.domainId));

  if (inScope.length === 0) {
    return {
      outcome: "denied",
      candidates,
      matched: [],
      businessObject,
      question: null,
      reason: `已授权的能力里没有与该请求相关的业务域（提到：${hinted.join(" / ") || "无"}）`,
    };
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
