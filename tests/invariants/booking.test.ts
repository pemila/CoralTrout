/**
 * 第四业务域（会议室预约）：独立后端 + 域配置包的契约。
 * 重点是不冲突、时间窗口与租户隔离由服务端保证，不靠调用方自觉。
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE_TIME_MS, buildServer as buildBookingMock } from "../../examples/mock-backends/booking/server.ts";
import { listen } from "../../src/http/json-server.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { ProjectService } from "../../src/projects/service.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

const booking = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "booking.json"), "utf8"),
) as DomainPackage;

const MINUTE = 60_000;
const iso = (offsetMinutes: number): string => new Date(BASE_TIME_MS + offsetMinutes * MINUTE).toISOString();

let server: Server;
let base = "";

before(async () => {
  server = buildBookingMock();
  base = `http://127.0.0.1:${await listen(server, 0)}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  method: "GET" | "POST",
  path: string,
  options: { tenant?: string; user?: string; body?: unknown; opKey?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {
    "x-tenant-id": options.tenant ?? "t-a",
    "x-user-id": options.user ?? "support-zhang",
    "content-type": "application/json",
  };
  if (options.opKey) headers["idempotency-key"] = options.opKey;
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

test("房间列表按租户隔离", async () => {
  const mine = await call("GET", "/rooms");
  assert.equal(mine.status, 200);
  assert.equal(mine.body["count"], 3);

  const other = await call("GET", "/rooms", { tenant: "t-b" });
  assert.equal(other.body["count"], 1);
});

test("预约：正常创建，相邻时段不算冲突，重叠时段 409", async () => {
  const first = await call("POST", "/reservations", {
    body: { room_id: "room-a", title: "周会", start_at: iso(60), end_at: iso(120), attendees: 6 },
    opKey: "bk:room-a:0900",
  });
  assert.equal(first.status, 201);
  assert.equal(first.body["status"], "confirmed");

  const adjacent = await call("POST", "/reservations", {
    body: { room_id: "room-a", title: "评审", start_at: iso(120), end_at: iso(180), attendees: 6 },
    opKey: "bk:room-a:1000",
  });
  assert.equal(adjacent.status, 201, "结束即开始不算冲突");

  const overlap = await call("POST", "/reservations", {
    body: { room_id: "room-a", title: "插队", start_at: iso(90), end_at: iso(150), attendees: 6 },
    opKey: "bk:room-a:0930",
  });
  assert.equal(overlap.status, 409);
  assert.equal(overlap.body["error"], "slot_taken");
});

test("预约：过去、超窗、时长与人数都在提交点拒绝", async () => {
  const past = await call("POST", "/reservations", {
    body: { room_id: "room-b", title: "过去", start_at: iso(-60), end_at: iso(0), attendees: 2 },
    opKey: "bk:past",
  });
  assert.equal(past.status, 409);
  assert.equal(past.body["error"], "in_the_past");

  const far = await call("POST", "/reservations", {
    body: { room_id: "room-b", title: "太远", start_at: iso(15 * 24 * 60), end_at: iso(15 * 24 * 60 + 30), attendees: 2 },
    opKey: "bk:far",
  });
  assert.equal(far.status, 409);
  assert.equal(far.body["error"], "too_far_ahead");

  const short = await call("POST", "/reservations", {
    body: { room_id: "room-b", title: "太短", start_at: iso(60), end_at: iso(70), attendees: 2 },
    opKey: "bk:short",
  });
  assert.equal(short.status, 409);

  const crowded = await call("POST", "/reservations", {
    body: { room_id: "room-b", title: "人太多", start_at: iso(240), end_at: iso(300), attendees: 9 },
    opKey: "bk:crowded",
  });
  assert.equal(crowded.status, 409);
  assert.equal(crowded.body["error"], "capacity_exceeded");
});

test("预约：幂等重放与跨租户不可见", async () => {
  const body = { room_id: "room-c", title: "培训", start_at: iso(300), end_at: iso(420), attendees: 12 };
  const created = await call("POST", "/reservations", { body, opKey: "bk:room-c:1" });
  assert.equal(created.status, 201);
  const replay = await call("POST", "/reservations", { body, opKey: "bk:room-c:1" });
  assert.equal(replay.status, 200);
  assert.equal(replay.body["replay"], true);
  assert.equal(replay.body["id"], created.body["id"]);

  const id = String(created.body["id"]);
  const hidden = await call("GET", `/reservations/${id}`, { tenant: "t-b" });
  assert.equal(hidden.status, 404);
});

test("取消：提前可取消，开始前 2 小时内拒绝", async () => {
  const early = await call("POST", "/reservations", {
    body: { room_id: "room-b", title: "可取消", start_at: iso(600), end_at: iso(660), attendees: 2 },
    opKey: "bk:cancel-early",
  });
  const cancelled = await call("POST", `/reservations/${early.body["id"]}/cancel`, { opKey: "cancel:early" });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body["status"], "cancelled");

  const late = await call("POST", "/reservations", {
    body: { room_id: "room-b", title: "太晚", start_at: iso(60), end_at: iso(120), attendees: 2 },
    opKey: "bk:cancel-late",
  });
  const blocked = await call("POST", `/reservations/${late.body["id"]}/cancel`, { opKey: "cancel:late" });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body["error"], "cancel_too_late");
});

test("域配置包：可保存并通过发布校验", async () => {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const project = store.createProject({ tenantId: "t-a", name: "会议室项目", ownerId: "u-1" });
  const environment = store.listEnvironments(project.id)[0]!;
  const connection = store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "booking-mock",
    endpoint: base,
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const saved = service.saveDomainPackage(booking);
  assert.equal(saved.domainId, "booking");
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: saved.id, connectionId: connection.id });
  const published = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(published.ok, true, published.reason ?? "");
  assert.deepEqual(
    published.release?.snapshot.bindings[0]?.tools,
    ["list_rooms", "get_reservation", "create_reservation", "cancel_reservation"],
  );
  db.close();
});
