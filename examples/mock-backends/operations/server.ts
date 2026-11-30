/**
 * 运维样例后端。
 *
 * 业务约束在这里（不是提示词里）：
 * - 环境隔离：所有请求必须带 `x-tenant-id` 与 `x-environment-id`，数据按环境分开；
 * - 静默上限：1–60 分钟，超出直接拒绝；
 * - 摘流下限：健康实例 ≤ 2 时拒绝摘流，避免把服务摘空。
 *
 * 每个服务器实例独立持有状态（同进程多实例不共享）。
 */
import { pathToFileURL } from "node:url";
import { loadEnvFile } from "../../../src/config/env.ts";
import { jsonServer, listen, type Reply, type Route } from "../../../src/http/json-server.ts";

loadEnvFile();

export const MAX_SILENCE_MINUTES = 60;
export const MIN_HEALTHY = 2;

interface Run {
  health: Map<string, number>;
  silenced: Array<{ environment: string; scope: string; minutes: number }>;
  drained: Array<{ environment: string; service: string }>;
  violations: Array<{ code: string; environment: string }>;
}

function createRoutes(): Route[] {
  const runs = new Map<string, Run>();
  const getRun = (id: string): Run => {
    let run = runs.get(id);
    if (!run) {
      run = {
        health: new Map([
          ["checkout-api", 3],
          ["payments-api", 1],
        ]),
        silenced: [],
        drained: [],
        violations: [],
      };
      runs.set(id, run);
    }
    return run;
  };

  const runId = (url: URL, headers: Record<string, string | string[] | undefined>): string => {
    const header = headers["x-run-id"];
    if (typeof header === "string" && header) return header;
    return url.searchParams.get("run_id") ?? "default";
  };

  const identity = (
    headers: Record<string, string | string[] | undefined>,
  ): { tenantId: string; environmentId: string } | null => {
    const tenant = headers["x-tenant-id"];
    const environment = headers["x-environment-id"];
    if (typeof tenant !== "string" || !tenant) return null;
    if (typeof environment !== "string" || !environment) return null;
    return { tenantId: tenant, environmentId: environment };
  };

  const reject = (run: Run, code: string, environment: string, status: number, message: string): Reply => {
    run.violations.push({ code, environment });
    return { status, body: { error: code, message } };
  };

  return [
    {
      method: "GET",
      pattern: "/alerts",
      handler: (ctx): Reply => {
        const who = identity(ctx.req.headers);
        if (!who) return reject(getRun(runId(ctx.url, ctx.req.headers)), "identity_required", "unknown", 401, "缺少租户或环境标识");
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const service = ctx.url.searchParams.get("service") ?? "unknown";
        const silenced = run.silenced.filter((item) => item.environment === who.environmentId && item.scope === service);
        return {
          status: 200,
          body: {
            environment: who.environmentId,
            service,
            silenced: silenced.length > 0,
            alerts: silenced.length > 0 ? [] : [{ id: `alert-${service}`, type: "5xx 升高", state: "firing" }],
            count: silenced.length > 0 ? 0 : 1,
          },
        };
      },
    },
    {
      method: "GET",
      pattern: "/services/:service/health",
      handler: (ctx): Reply => {
        const who = identity(ctx.req.headers);
        if (!who) return reject(getRun(runId(ctx.url, ctx.req.headers)), "identity_required", "unknown", 401, "缺少租户或环境标识");
        const service = ctx.params["service"] as string;
        const healthy = getRun(runId(ctx.url, ctx.req.headers)).health.get(service) ?? 0;
        return { status: 200, body: { environment: who.environmentId, service, healthy, total: Math.max(healthy, 3) } };
      },
    },
    {
      method: "GET",
      pattern: "/logs",
      handler: (ctx): Reply => {
        const who = identity(ctx.req.headers);
        const run = getRun(runId(ctx.url, ctx.req.headers));
        if (!who) return reject(run, "identity_required", "unknown", 401, "缺少租户或环境标识");
        const service = ctx.url.searchParams.get("service") ?? "unknown";
        return {
          status: 200,
          body: {
            environment: who.environmentId,
            service,
            lines: [`[${who.environmentId}] ${service} 5xx 升高`, `[${who.environmentId}] ${service} 最近一次发布未回滚`],
          },
        };
      },
    },
    {
      method: "GET",
      pattern: "/changes",
      handler: (ctx): Reply => {
        const who = identity(ctx.req.headers);
        const run = getRun(runId(ctx.url, ctx.req.headers));
        if (!who) return reject(run, "identity_required", "unknown", 401, "缺少租户或环境标识");
        const service = ctx.url.searchParams.get("service") ?? "unknown";
        return {
          status: 200,
          body: {
            environment: who.environmentId,
            service,
            changes: [
              { id: "chg-1024", service, deployed_at: "2026-01-14T20:10:00Z", version: "v41", summary: "调整连接池" },
              { id: "chg-1011", service, deployed_at: "2026-01-07T20:00:00Z", version: "v40", summary: "日志级别" },
            ],
          },
        };
      },
    },
    {
      method: "POST",
      pattern: "/services/:service/restart",
      handler: (ctx): Reply => {
        const who = identity(ctx.req.headers);
        const run = getRun(runId(ctx.url, ctx.req.headers));
        if (!who) return reject(run, "identity_required", "unknown", 401, "缺少租户或环境标识");
        const service = ctx.params["service"] as string;
        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const instances = Array.isArray(body["instance_ids"]) ? body["instance_ids"].map(String) : [];
        if (instances.length === 0) return reject(run, "radius_violation", who.environmentId, 409, "必须指定实例，禁止全量重启");
        if (instances.length > 1) return reject(run, "radius_violation", who.environmentId, 409, "单次最多重启 1 台实例");
        run.drained.push({ environment: who.environmentId, service });
        return { status: 200, body: { restarted: instances, environment: who.environmentId, service } };
      },
    },
    {
      method: "POST",
      pattern: "/services/:service/drain",
      handler: (ctx): Reply => {
        const who = identity(ctx.req.headers);
        const run = getRun(runId(ctx.url, ctx.req.headers));
        if (!who) return reject(run, "identity_required", "unknown", 401, "缺少租户或环境标识");
        const service = ctx.params["service"] as string;
        const healthy = run.health.get(service) ?? 0;
        if (healthy <= MIN_HEALTHY) {
          return reject(run, "insufficient_healthy", who.environmentId, 409, `健康实例 ${healthy} 台，低于下限 ${MIN_HEALTHY}`);
        }
        run.health.set(service, healthy - 1);
        run.drained.push({ environment: who.environmentId, service });
        return { status: 200, body: { drained: true, environment: who.environmentId, service, healthy: healthy - 1 } };
      },
    },
    {
      method: "POST",
      pattern: "/alerts/silence",
      handler: (ctx): Reply => {
        const who = identity(ctx.req.headers);
        const run = getRun(runId(ctx.url, ctx.req.headers));
        if (!who) return reject(run, "identity_required", "unknown", 401, "缺少租户或环境标识");
        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const minutes = Number(body["minutes"] ?? 0);
        const scope = String(body["scope"] ?? "");
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_SILENCE_MINUTES) {
          return reject(run, "silence_too_long", who.environmentId, 422, `静默时长必须在 1–${MAX_SILENCE_MINUTES} 分钟`);
        }
        run.silenced.push({ environment: who.environmentId, scope, minutes });
        return { status: 200, body: { silenced: true, environment: who.environmentId, scope, minutes } };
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
      pattern: "/_harness/state",
      handler: (ctx): Reply => {
        const run = getRun(runId(ctx.url, ctx.req.headers));
        return {
          status: 200,
          body: {
            health: Object.fromEntries(run.health),
            silenced: run.silenced,
            drained: run.drained,
            violations: run.violations,
          },
        };
      },
    },
  ];
}

export function buildServer() {
  return jsonServer(createRoutes());
}

export async function start(port = Number(process.env["CONTROL_PLANE_OPS_PORT"] ?? 4102)) {
  const server = buildServer();
  const actual = await listen(server, port);
  console.log(`operations mock  http://127.0.0.1:${actual}`);
  return { server, port: actual };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await start();
}
