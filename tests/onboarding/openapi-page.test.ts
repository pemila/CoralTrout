import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createConsole } from "../../apps/project-console/server.ts";

let server: Server;
let base = "";
let cookie = "";

before(async () => {
  const app = createConsole({ dbFile: ":memory:", credentialKey: Buffer.alloc(32, 11) });
  server = app.server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const setup = await fetch(`${base}/setup`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      username: "admin",
      display_name: "管理员",
      password: "password123",
      confirm: "password123",
    }).toString(),
  });
  cookie = (setup.headers.get("set-cookie") ?? "").split(";")[0] as string;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function post(path: string, fields: Record<string, string>): Promise<{ status: number; location: string }> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, location: decodeURIComponent(response.headers.get("location") ?? "") };
}

async function get(path: string): Promise<string> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  return response.text();
}

const plainSpec = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "会议室预订" },
  servers: [{ url: "https://booking.example.test" }],
  paths: {
    "/rooms": { get: { operationId: "listRooms", summary: "列出可选会议室" } },
    "/bookings": {
      post: {
        operationId: "createBooking",
        summary: "创建一条会议室预约",
        requestBody: {
          content: {
            "application/json": {
              schema: { type: "object", required: ["room_id"], properties: { room_id: { type: "string" } } },
            },
          },
        },
      },
    },
  },
});

const extendedSpec = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "会议室预订" },
  "x-control-plane": { domain_id: "meeting-room" },
  servers: [{ url: "https://booking.example.test" }],
  paths: {
    "/rooms": { get: { operationId: "listRooms", summary: "列出可选会议室" } },
    "/bookings": {
      post: {
        operationId: "createBooking",
        summary: "创建一条会议室预约",
        "x-control-plane": {
          idempotency: { mode: "business_key", key_fields: ["room_id", "start_at"] },
          reconciliation: "listRooms：核对时段是否已占用",
          counterexample: "同一会议室同时间重复提交，形成两条预约",
          intent: "在指定会议室预约时段，冲突由服务端判定",
        },
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["room_id", "start_at"],
                properties: { room_id: { type: "string" }, start_at: { type: "string" } },
              },
            },
          },
        },
      },
    },
  },
});

test("页面导入 OpenAPI：写工具缺幂等时被挡下并给出原因", async () => {
  const created = await post("/projects", { name: "OpenAPI 项目" });
  const projectPath = (created.location ?? "").split("?")[0]!;

  const blocked = await post(`${projectPath}/domains/openapi`, { spec: plainSpec });
  assert.equal(blocked.status, 303);
  assert.match(blocked.location, /idempotency/);

  const tools = await get(`${projectPath}?tab=tools`);
  assert.doesNotMatch(tools, /meeting-room/);
});

test("页面导入 OpenAPI：补齐扩展后导入成功并可绑定", async () => {
  const created = await post("/projects", { name: "OpenAPI 成功项目" });
  const projectPath = (created.location ?? "").split("?")[0]!;

  const imported = await post(`${projectPath}/domains/openapi`, { spec: extendedSpec });
  assert.equal(imported.status, 303);
  assert.match(imported.location, /已从 OpenAPI 导入 meeting-room/);

  const tools = await get(`${projectPath}?tab=tools`);
  assert.match(tools, /meeting-room@0\.1\.0/);
  assert.match(tools, /导出|导入|meeting-room/);
});
