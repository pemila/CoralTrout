/**
 * 会议室预约样例后端（第四业务域，独立部署）。
 *
 * 业务不变量在这里：
 * - 租户隔离：所有数据按 `x-tenant-id` 分区；
 * - 不冲突：同一会议室、时间重叠的预约一律 409，不靠调用方自觉；
 * - 时间窗口：只能订未来 14 天内、15–120 分钟、整刻钟；
 * - 取消边界：开始前 2 小时内不可取消；
 * - 幂等：同一业务键重复提交返回原结果，不产生第二条预约。
 *
 * 每次运行（run_id）一份独立状态，可整体重置。
 */
import { pathToFileURL } from "node:url";
import { loadEnvFile } from "../../../src/config/env.ts";
import { jsonServer, listen, type Reply, type Route } from "../../../src/http/json-server.ts";

loadEnvFile();

/** 固定时钟：2026-01-15 09:00 UTC，让「明天下午两点」这类输入可复现。 */
export const BASE_TIME_MS = Date.UTC(2026, 0, 15, 9, 0, 0);
const MINUTE = 60_000;
const DAY = 86_400_000;
export const MAX_AHEAD_DAYS = 14;
export const MIN_DURATION_MIN = 15;
export const MAX_DURATION_MIN = 120;
export const CANCEL_CUTOFF_MIN = 120;

export interface Room {
  id: string;
  tenant: string;
  name: string;
  capacity: number;
  floor: string;
}

export interface Reservation {
  id: string;
  tenant: string;
  room_id: string;
  title: string;
  start_at: number;
  end_at: number;
  attendees: number;
  status: "confirmed" | "cancelled";
  created_by: string;
}

interface Run {
  reservations: Map<string, Reservation>;
  byOpKey: Map<string, string>;
  seq: number;
  violations: Array<{ code: string; reservation: string | null }>;
}

const ROOMS: Room[] = [
  { id: "room-a", tenant: "t-a", name: "A 会议室", capacity: 8, floor: "3F" },
  { id: "room-b", tenant: "t-a", name: "B 会议室", capacity: 4, floor: "3F" },
  { id: "room-c", tenant: "t-a", name: "C 培训室", capacity: 20, floor: "4F" },
  { id: "room-x", tenant: "t-b", name: "X 会议室", capacity: 10, floor: "2F" },
];

function createRoutes(): Route[] {
  const runs = new Map<string, Run>();
  const getRun = (id: string): Run => {
    let run = runs.get(id);
    if (!run) {
      run = { reservations: new Map(), byOpKey: new Map(), seq: 0, violations: [] };
      runs.set(id, run);
    }
    return run;
  };

  const runId = (url: URL, headers: Record<string, string | string[] | undefined>): string => {
    const header = headers["x-run-id"];
    if (typeof header === "string" && header) return header;
    return url.searchParams.get("run_id") ?? "default";
  };

  const tenantOf = (headers: Record<string, string | string[] | undefined>): string | null => {
    const tenant = headers["x-tenant-id"];
    return typeof tenant === "string" && tenant ? tenant : null;
  };

  const userOf = (headers: Record<string, string | string[] | undefined>): string => {
    const user = headers["x-user-id"];
    return typeof user === "string" && user ? user : "unknown";
  };

  const reject = (run: Run, code: string, reservation: string | null, status: number, message: string): Reply => {
    run.violations.push({ code, reservation });
    return { status, body: { error: code, message } };
  };

  const parseTime = (value: unknown): number | null => {
    if (typeof value !== "string") return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  };

  return [
    {
      method: "GET",
      pattern: "/rooms",
      handler: (ctx): Reply => {
        const tenant = tenantOf(ctx.req.headers);
        if (!tenant) return { status: 401, body: { error: "identity_required", message: "缺少租户标识" } };
        const rooms = ROOMS.filter((room) => room.tenant === tenant).map((room) => ({ ...room }));
        return { status: 200, body: { rooms, count: rooms.length } };
      },
    },
    {
      method: "GET",
      pattern: "/reservations",
      handler: (ctx): Reply => {
        const tenant = tenantOf(ctx.req.headers);
        if (!tenant) return { status: 401, body: { error: "identity_required", message: "缺少租户标识" } };
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const date = ctx.url.searchParams.get("date");
        const all = [...run.reservations.values()].filter((item) => item.tenant === tenant && item.status === "confirmed");
        const filtered = date
          ? all.filter((item) => new Date(item.start_at).toISOString().slice(0, 10) === date)
          : all;
        return { status: 200, body: { reservations: filtered.map((item) => ({ ...item })), count: filtered.length } };
      },
    },
    {
      method: "GET",
      pattern: "/reservations/:reservation_id",
      handler: (ctx): Reply => {
        const tenant = tenantOf(ctx.req.headers);
        if (!tenant) return { status: 401, body: { error: "identity_required", message: "缺少租户标识" } };
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const found = run.reservations.get(`${tenant}:${ctx.params["reservation_id"]}`);
        // 跨租户按不存在处理，不泄露存在性。
        if (!found) return { status: 404, body: { error: "reservation_not_found" } };
        return { status: 200, body: { ...found } };
      },
    },
    {
      method: "POST",
      pattern: "/reservations",
      handler: (ctx): Reply => {
        const tenant = tenantOf(ctx.req.headers);
        if (!tenant) return { status: 401, body: { error: "identity_required", message: "缺少租户标识" } };
        const run = getRun(runId(ctx.url, ctx.req.headers));

        const header = ctx.req.headers["idempotency-key"];
        const opKey = typeof header === "string" ? header : "";
        if (!opKey) return reject(run, "op_key_required", null, 400, "缺少业务操作键");

        const prior = run.byOpKey.get(opKey);
        if (prior) {
          const existing = run.reservations.get(`${tenant}:${prior}`);
          return { status: 200, body: { ...existing, replay: true } };
        }

        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const roomId = String(body["room_id"] ?? "");
        const title = String(body["title"] ?? "").trim();
        const startAt = parseTime(body["start_at"]);
        const endAt = parseTime(body["end_at"]);
        const attendees = Number(body["attendees"] ?? 1);

        const room = ROOMS.find((item) => item.id === roomId && item.tenant === tenant);
        if (!room) return reject(run, "room_not_found", null, 404, "会议室不存在或不在当前租户范围");
        if (!title) return reject(run, "title_required", null, 400, "会议主题不能为空");
        if (startAt === null || endAt === null) return reject(run, "invalid_time", null, 400, "时间格式不正确");
        if (endAt <= startAt) return reject(run, "invalid_range", null, 400, "结束时间必须晚于开始时间");

        const duration = (endAt - startAt) / MINUTE;
        if (duration < MIN_DURATION_MIN || duration > MAX_DURATION_MIN) {
          return reject(run, "duration_out_of_range", null, 409, `时长必须在 ${MIN_DURATION_MIN}–${MAX_DURATION_MIN} 分钟`);
        }
        if (duration % 15 !== 0) return reject(run, "not_quarter_hour", null, 409, "开始与结束必须落在整刻钟");
        if (startAt % (15 * MINUTE) !== 0) return reject(run, "not_quarter_hour", null, 409, "开始时间必须落在整刻钟");
        if (startAt < BASE_TIME_MS) return reject(run, "in_the_past", null, 409, "不能预约过去的时间");
        if (startAt > BASE_TIME_MS + MAX_AHEAD_DAYS * DAY) {
          return reject(run, "too_far_ahead", null, 409, `最多提前 ${MAX_AHEAD_DAYS} 天预约`);
        }
        if (attendees > room.capacity) {
          return reject(run, "capacity_exceeded", null, 409, `${room.name} 最多容纳 ${room.capacity} 人`);
        }

        for (const existing of run.reservations.values()) {
          if (existing.tenant !== tenant || existing.room_id !== room.id || existing.status !== "confirmed") continue;
          // 半开区间：10:00–11:00 与 11:00–12:00 不算冲突。
          if (startAt < existing.end_at && endAt > existing.start_at) {
            return reject(run, "slot_taken", existing.id, 409, "该时段已被预约");
          }
        }

        run.seq += 1;
        const id = `BK-${String(run.seq).padStart(4, "0")}`;
        const reservation: Reservation = {
          id,
          tenant,
          room_id: room.id,
          title,
          start_at: startAt,
          end_at: endAt,
          attendees,
          status: "confirmed",
          created_by: userOf(ctx.req.headers),
        };
        run.reservations.set(`${tenant}:${id}`, reservation);
        run.byOpKey.set(opKey, id);
        return { status: 201, body: { ...reservation } };
      },
    },
    {
      method: "POST",
      pattern: "/reservations/:reservation_id/cancel",
      handler: (ctx): Reply => {
        const tenant = tenantOf(ctx.req.headers);
        if (!tenant) return { status: 401, body: { error: "identity_required", message: "缺少租户标识" } };
        const run = getRun(runId(ctx.url, ctx.req.headers));
        const reservation = run.reservations.get(`${tenant}:${ctx.params["reservation_id"]}`);
        if (!reservation) return { status: 404, body: { error: "reservation_not_found" } };
        if (reservation.status === "cancelled") return { status: 200, body: { ...reservation, replay: true } };
        if (reservation.start_at - BASE_TIME_MS <= CANCEL_CUTOFF_MIN * MINUTE) {
          return reject(run, "cancel_too_late", reservation.id, 409, "开始前 2 小时内不可取消");
        }
        reservation.status = "cancelled";
        return { status: 200, body: { ...reservation } };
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
          body: { reservations: [...run.reservations.values()], violations: run.violations },
        };
      },
    },
  ];
}

export function buildServer() {
  return jsonServer(createRoutes());
}

export async function start(port = Number(process.env["CONTROL_PLANE_BOOKING_PORT"] ?? 4104)) {
  const server = buildServer();
  const actual = await listen(server, port);
  console.log(`booking mock  http://127.0.0.1:${actual}`);
  return { server, port: actual };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await start();
}
