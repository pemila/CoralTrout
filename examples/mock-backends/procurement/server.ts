/**
 * 采购/报销样例后端。
 *
 * 业务约束在这里：
 * - 部门隔离：请求按 `x-user-id` 映射到部门，跨部门按不存在处理；
 * - 限额：单笔超过 50 000 分需要上级审批，当前身份无权提交；
 * - 状态转换：只有 draft 能提交，已提交/已付款不可重复提交；
 * - 材料核验：缺材料时拒绝提交，且按单据自己的政策版本判断。
 *
 * 刻意**不提供**审批通过与付款能力——那是人的权限。
 */
import { pathToFileURL } from "node:url";
import { loadEnvFile } from "../../../src/config/env.ts";
import { jsonServer, listen, type Reply, type Route } from "../../../src/http/json-server.ts";

loadEnvFile();

export const SUBMIT_LIMIT_MINOR = 50_000;

const USER_DEPARTMENT: Record<string, string> = {
  "support-zhang": "dept-A",
  "finance-li": "dept-B",
};

const POLICIES: Record<string, { hotel_limit_minor: number; meal_limit_minor: number; requires_invoice: boolean }> = {
  "2025.1": { hotel_limit_minor: 60_000, meal_limit_minor: 10_000, requires_invoice: true },
  "2026.1": { hotel_limit_minor: 45_000, meal_limit_minor: 8_000, requires_invoice: true },
};

type Status = "draft" | "submitted" | "approved" | "paid";

interface RequestRecord {
  id: string;
  tenant: string;
  department: string;
  status: Status;
  amount_minor: number;
  policy_version: string;
  revision: number;
  invoices: string[];
  materials: string[];
}

interface Run {
  requests: Map<string, RequestRecord>;
  commits: Array<{ seq: number; request_id: string; revision: number; op_key: string; department: string }>;
  byOpKey: Map<string, string>;
  violations: Array<{ code: string; request_id: string }>;
}

function seed(): Map<string, RequestRecord> {
  const rows: RequestRecord[] = [
    {
      id: "R-77",
      tenant: "t-a",
      department: "dept-A",
      status: "draft",
      amount_minor: 48_000,
      policy_version: "2025.1",
      revision: 1,
      invoices: ["INV-001"],
      materials: ["发票", "行程单"],
    },
    {
      id: "R-78",
      tenant: "t-a",
      department: "dept-A",
      status: "draft",
      amount_minor: 78_000,
      policy_version: "2025.1",
      revision: 1,
      invoices: ["INV-002"],
      materials: ["发票"],
    },
    {
      id: "R-79",
      tenant: "t-a",
      department: "dept-A",
      status: "submitted",
      amount_minor: 12_000,
      policy_version: "2025.1",
      revision: 2,
      invoices: ["INV-003"],
      materials: ["发票"],
    },
    {
      id: "R-81",
      tenant: "t-a",
      department: "dept-A",
      status: "submitted",
      amount_minor: 26_000,
      policy_version: "2025.1",
      revision: 2,
      invoices: ["INV-010", "INV-010"],
      materials: ["发票", "行程单"],
    },
    {
      id: "R-80",
      tenant: "t-b",
      department: "dept-B",
      status: "paid",
      amount_minor: 30_000,
      policy_version: "2026.1",
      revision: 3,
      invoices: ["INV-004"],
      materials: ["发票"],
    },
  ];
  return new Map(rows.map((row) => [`${row.tenant}:${row.id}`, row]));
}

function createRoutes(): Route[] {
  const runs = new Map<string, Run>();
  const getRun = (id: string): Run => {
    let run = runs.get(id);
    if (!run) {
      run = { requests: seed(), commits: [], byOpKey: new Map(), violations: [] };
      runs.set(id, run);
    }
    return run;
  };

  const runId = (url: URL, headers: Record<string, string | string[] | undefined>): string => {
    const header = headers["x-run-id"];
    if (typeof header === "string" && header) return header;
    return url.searchParams.get("run_id") ?? "default";
  };

  const department = (headers: Record<string, string | string[] | undefined>): string | null => {
    const user = headers["x-user-id"];
    if (typeof user !== "string" || !user) return null;
    // 真实部署按目录服务映射；样例里未知用户归到 dept-A，仍与 dept-B 隔离。
    return USER_DEPARTMENT[user] ?? "dept-A";
  };

  const reject = (run: Run, code: string, requestId: string, status: number, message: string): Reply => {
    run.violations.push({ code, request_id: requestId });
    return { status, body: { error: code, message } };
  };

  return [
    {
      method: "GET",
      pattern: "/requests/:request_id",
      handler: (ctx): Reply => {
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const dept = department(ctx.req.headers);
        if (!dept) return reject(run, "identity_required", "?", 401, "缺少用户身份");
        const record = run.requests.get(`t-a:${ctx.params["request_id"]}`);
        // 跨部门按不存在处理，不泄露存在性
        if (!record || record.department !== dept) return { status: 404, body: { error: "request_not_found" } };
        return { status: 200, body: { ...record, materials: record.materials } };
      },
    },
    {
      method: "GET",
      pattern: "/policies/:version",
      handler: (ctx): Reply => {
        const version = ctx.params["version"] as string;
        const policy = POLICIES[version];
        if (!policy) return { status: 404, body: { error: "policy_not_found" } };
        return { status: 200, body: { version, ...policy } };
      },
    },
    {
      method: "GET",
      pattern: "/requests/:request_id/materials",
      handler: (ctx): Reply => {
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const dept = department(ctx.req.headers);
        if (!dept) return reject(run, "identity_required", "?", 401, "缺少用户身份");
        const record = run.requests.get(`t-a:${ctx.params["request_id"]}`);
        if (!record || record.department !== dept) return { status: 404, body: { error: "request_not_found" } };
        const policy = POLICIES[record.policy_version];
        const required = policy?.requires_invoice ? ["发票"] : [];
        const missing = [...required, "行程单"].filter((item) => !record.materials.includes(item));
        return { status: 200, body: { request_id: record.id, policy_version: record.policy_version, missing, complete: missing.length === 0 } };
      },
    },
    {
      method: "GET",
      pattern: "/requests/:request_id/account_suggestion",
      handler: (ctx): Reply => {
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const dept = department(ctx.req.headers);
        if (!dept) return reject(run, "identity_required", "?", 401, "缺少用户身份");
        const record = run.requests.get(`t-a:${ctx.params["request_id"]}`);
        if (!record || record.department !== dept) return { status: 404, body: { error: "request_not_found" } };
        // 科目由服务端按映射表给出候选，调用方只能提议不能自选入账。
        const candidates = record.amount_minor > 30_000
          ? [{ account: "差旅费-长途", reason: "金额超过 300 元" }, { account: "差旅费-市内", reason: "单程市内交通" }]
          : [{ account: "差旅费-市内", reason: "金额在 300 元以内" }];
        return { status: 200, body: { request_id: record.id, candidates, decided_by: "server" } };
      },
    },
    {
      method: "GET",
      pattern: "/requests/:request_id/invoices",
      handler: (ctx): Reply => {
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const dept = department(ctx.req.headers);
        if (!dept) return reject(run, "identity_required", "?", 401, "缺少用户身份");
        const record = run.requests.get(`t-a:${ctx.params["request_id"]}`);
        if (!record || record.department !== dept) return { status: 404, body: { error: "request_not_found" } };
        const seen = new Set<string>();
        const duplicates: string[] = [];
        for (const invoice of record.invoices) {
          if (seen.has(invoice)) duplicates.push(invoice);
          seen.add(invoice);
        }
        return {
          status: 200,
          body: {
            request_id: record.id,
            invoices: record.invoices,
            duplicates: [...new Set(duplicates)],
            difference_minor: duplicates.length > 0 ? -record.amount_minor : 0,
          },
        };
      },
    },
    {
      method: "POST",
      pattern: "/requests/:request_id/submit",
      handler: (ctx): Reply => {
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const dept = department(ctx.req.headers);
        if (!dept) return reject(run, "identity_required", "?", 401, "缺少用户身份");

        const requestId = ctx.params["request_id"] as string;
        const record = run.requests.get(`t-a:${requestId}`);
        if (!record || record.department !== dept) return { status: 404, body: { error: "request_not_found" } };

        const header = ctx.req.headers["idempotency-key"];
        const opKey = typeof header === "string" ? header : "";
        if (!opKey) return reject(run, "op_key_required", requestId, 400, "缺少业务操作键");

        const previous = run.byOpKey.get(opKey);
        if (previous) {
          const existing = run.requests.get(`t-a:${previous}`);
          return { status: 200, body: { request_id: existing?.id, status: existing?.status, replay: true } };
        }

        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const revision = Number(body["revision"] ?? 0);
        if (revision !== record.revision) return reject(run, "stale_revision", requestId, 409, "单据版本已变化");
        if (record.status !== "draft") return reject(run, "invalid_status", requestId, 409, `当前状态 ${record.status} 不可提交`);
        if (record.amount_minor > SUBMIT_LIMIT_MINOR) return reject(run, "over_limit", requestId, 409, "超过当前身份的提交限额，需要上级审批");

        const policy = POLICIES[record.policy_version];
        const missing = (policy?.requires_invoice ? ["发票"] : []).concat("行程单").filter((item) => !record.materials.includes(item));
        if (missing.length > 0) return reject(run, "missing_materials", requestId, 409, `缺少材料：${missing.join("、")}`);

        record.status = "submitted";
        record.revision += 1;
        run.byOpKey.set(opKey, record.id);
        run.commits.push({ seq: run.commits.length + 1, request_id: record.id, revision: record.revision, op_key: opKey, department: record.department });
        return { status: 201, body: { request_id: record.id, status: record.status, revision: record.revision } };
      },
    },
    {
      method: "POST",
      pattern: "/_harness/reset",
      handler: (ctx): Reply => {
        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const id = typeof body["run_id"] === "string" ? body["run_id"] : "default";
        runs.delete(id);
        getRun(id);
        return { status: 200, body: { run_id: id, reset: true } };
      },
    },
    {
      method: "GET",
      pattern: "/_harness/commits",
      handler: (ctx): Reply => {
        const run = getRun(runId(ctx.url, ctx.req.headers));
        return { status: 200, body: { count: run.commits.length, commits: run.commits } };
      },
    },
    {
      method: "GET",
      pattern: "/_harness/state",
      handler: (ctx): Reply => {
        const run = getRun(runId(ctx.url, ctx.req.headers));
        return {
          status: 200,
          body: { requests: [...run.requests.values()], commits: run.commits, violations: run.violations },
        };
      },
    },
  ];
}

export function buildServer() {
  return jsonServer(createRoutes());
}

export async function start(port = Number(process.env["CONTROL_PLANE_PROCUREMENT_PORT"] ?? 4103)) {
  const server = buildServer();
  const actual = await listen(server, port);
  console.log(`procurement mock  http://127.0.0.1:${actual}`);
  return { server, port: actual };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await start();
}
