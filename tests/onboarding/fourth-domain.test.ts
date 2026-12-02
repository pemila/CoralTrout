/**
 * 第四业务域验收：从已启动的管理端接入会议室预约，然后在统一对话里直接使用。
 * 全程不改控制平面代码、不加前端业务入口、不加关键词路由。
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsole } from "../../apps/project-console/server.ts";
import { createAgentApp, type AgentApp } from "../../apps/agent-workspace/server.ts";
import { buildServer as buildBookingMock } from "../../examples/mock-backends/booking/server.ts";
import { listen } from "../../src/http/json-server.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import { attributed } from "../support/dialogue.ts";
import { startFakeModel } from "../support/fake-model.ts";

let booking: Server;
let bookingBase = "";
let consoleServer: Server;
let consoleBase = "";
let cookie = "";
let app: AgentApp;
let fake: Awaited<ReturnType<typeof startFakeModel>>;

const dbFile = join(mkdtempSync(join(tmpdir(), "grouper-4th-")), "grouper.db");

function model(baseUrl: string): ModelConfig {
  return {
    baseUrl,
    apiKey: "k",
    modelId: "fake",
    timeoutMs: 5_000,
    idleMs: 1_000,
    maxSteps: 4,
    maxOutputTokens: 512,
    priceInputPerMTok: 0,
    priceOutputPerMTok: 0,
  };
}

before(async () => {
  booking = buildBookingMock();
  bookingBase = `http://127.0.0.1:${await listen(booking, 0)}`;

  fake = await startFakeModel([
    {
      message: {
        content: null,
        tool_calls: [{ id: "c1", function: { name: "list_rooms", arguments: "{}" } }],
      },
    },
    { message: { content: "可预约 A 会议室（8 人）、B 会议室（4 人）、C 培训室（20 人）。" } },
  ]);

  app = createAgentApp({ dbFile, model: model(fake.base) });
  const consoleApp = createConsole({ dbFile, credentialKey: Buffer.alloc(32, 5) });
  consoleServer = consoleApp.server;
  await new Promise<void>((resolve) => consoleServer.listen(0, "127.0.0.1", resolve));
  const address = consoleServer.address();
  consoleBase = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const setup = await fetch(`${consoleBase}/setup`, {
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
  await new Promise<void>((resolve) => consoleServer.close(() => resolve()));
  await new Promise<void>((resolve) => booking.close(() => resolve()));
  await fake.close();
  app.server.close();
});

async function get(path: string): Promise<string> {
  const response = await fetch(`${consoleBase}${path}`, { headers: { cookie } });
  assert.equal(response.status, 200, `${path} 应可访问`);
  return response.text();
}

async function post(path: string, fields: Record<string, string>): Promise<{ status: number; location: string }> {
  const response = await fetch(`${consoleBase}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, location: response.headers.get("location") ?? "" };
}

function optionId(html: string, label: string): string {
  for (const match of html.matchAll(/<option value="([0-9a-f-]+)">([^<]*)<\/option>/g)) {
    if (match[2]?.includes(label)) return match[1] as string;
  }
  throw new Error(`页面没有提供 ${label} 的选项`);
}

test("管理端接入第四域：连接 → 导入 → 绑定 → 发布 → 试跑", async () => {
  const created = await post("/projects", { name: "会议室预约" });
  const projectPath = (created.location ?? "").split("?")[0]!;

  const connection = await post(`${projectPath}/connections`, {
    external_project: "booking-mock",
    endpoint: bookingBase,
    identity_mode: "user_passthrough",
  });
  assert.equal(connection.status, 303);

  const imported = await post(`${projectPath}/domains`, { package: "booking.json" });
  assert.equal(imported.status, 303);

  const tools = await get(`${projectPath}?tab=tools`);
  assert.match(tools, /booking@0\.1\.0/);

  const bound = await post(`${projectPath}/bind`, {
    domain_package_id: optionId(tools, "booking@"),
    connection_id: optionId(tools, "booking-mock"),
  });
  assert.equal(bound.status, 303);
  const afterBind = await get(`${projectPath}?tab=tools`);
  assert.match(afterBind, /booking@0\.1\.0/);

  const published = await post(`${projectPath}/publish`, {});
  assert.match(decodeURIComponent(published.location), /已发布 v1/);

  const trial = await post(`${projectPath}/trial`, { tool_id: "list_rooms", args: "{}" });
  const runPage = await get(trial.location.replace(/^https?:\/\/[^/]+/, ""));
  assert.match(runPage, /成功/);
  assert.match(runPage, /会议室/);
});

test("统一对话直接使用第四域：没有新增业务入口或关键词路由", async () => {
  const account = app.accounts.list().find((item) => item.username === "admin");
  assert.ok(account, "管理端创建的账号应可在用户端复用");
  const dialogue = app.dialogue;
  assert.ok(dialogue);

  const conversation = dialogue.createConversation(account);
  const result = attributed(await dialogue.submit(account, conversation.id, "查一下有哪些会议室可以订"));
  assert.equal(result.task.stage, "completed", String(result.result.text));
  assert.match(result.result.text, /A 会议室/);
  assert.equal(result.result.routing.matched[0]?.domainId, "booking");

  const request = fake.requests.at(-2) as Record<string, unknown>;
  const names = (request["tools"] as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  assert.ok(names.includes("create_reservation"), "模型应看到预约工具");
});
