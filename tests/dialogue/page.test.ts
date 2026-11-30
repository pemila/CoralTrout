import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentApp, type AgentApp } from "../../apps/agent-workspace/server.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";
import { fetchCommits, resetMock, startMock } from "../../experiments/harness/environment.ts";
import { startFakeModel, type FakeReply } from "../support/fake-model.ts";

const commerce = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "commerce.json"), "utf8"),
) as DomainPackage;

let mock: Server;
let mockBase = "";

before(async () => {
  const started = await startMock();
  mock = started.server;
  mockBase = started.base;
});

after(async () => {
  await new Promise<void>((resolve) => mock.close(() => resolve()));
});

function config(baseUrl: string): ModelConfig {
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

interface PageHarness {
  app: AgentApp;
  base: string;
  cookie: string;
  close(): Promise<void>;
}

async function startApp(modelBase: string): Promise<PageHarness> {
  const app = createAgentApp({ dbFile: ":memory:", model: config(modelBase) });
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const account = app.accounts.create({ username: "u-1", displayName: "张老师", password: "password123", role: "owner" });
  const token = app.sessions.create(account.id);

  const project = app.store.createProject({ tenantId: "t-a", name: "shop-17-test", ownerId: account.id });
  const environment = app.store.listEnvironments(project.id)[0]!;
  const connection = app.store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "commerce-mock",
    endpoint: mockBase,
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const pkg = app.service.saveDomainPackage(commerce);
  app.store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: pkg.id, connectionId: connection.id });
  app.service.publish({ projectId: project.id, environmentId: environment.id, publisher: account.id });

  return {
    app,
    base,
    cookie: `grouper_session=${encodeURIComponent(token)}`,
    close: () => new Promise<void>((resolve) => app.server.close(() => resolve())),
  };
}

async function get(harness: PageHarness, path: string, cookie = harness.cookie): Promise<{ status: number; html: string; location: string | null }> {
  const response = await fetch(`${harness.base}${path}`, { redirect: "manual", headers: cookie ? { cookie } : {} });
  return { status: response.status, html: await response.text(), location: response.headers.get("location") };
}

async function post(harness: PageHarness, path: string, fields: Record<string, string>): Promise<{ status: number; location: string | null }> {
  const response = await fetch(`${harness.base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: harness.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, location: response.headers.get("location") };
}

const readReplies: FakeReply[] = [
  { message: { content: null, tool_calls: [{ id: "c1", function: { name: "get_order", arguments: '{"order_id":"SO-001"}' } }] } },
  { message: { content: "订单 SO-001 已签收" } },
];

test("未登录访问页面跳转登录", async () => {
  const fake = await startFakeModel([]);
  const harness = await startApp(fake.base);
  try {
    const page = await get(harness, "/", "");
    assert.equal(page.status, 303);
    assert.match(page.location ?? "", /^\/login\?next=/);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test("页面：发消息后服务端渲染对话与进度", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel(readReplies);
  const harness = await startApp(fake.base);
  try {
    const created = await post(harness, "/conversations/new", { text: "查询订单 SO-001 的物流" });
    assert.equal(created.status, 303);
    const page = await get(harness, created.location ?? "/");
    assert.equal(page.status, 200);
    assert.match(page.html, /查询订单 SO-001 的物流/);
    assert.match(page.html, /订单 SO-001 已签收/);
    assert.match(page.html, /已完成/);
    assert.match(page.html, /事件/);
    assert.match(page.html, /最近对话/);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test("页面：写操作显示确认卡片，确认后变为已完成", async () => {
  await resetMock(mockBase);
  const quoteResponse = await fetch(`${mockBase}/refunds/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-id": "t-a" },
    body: JSON.stringify({ order_id: "SO-001", item_id: "cup-1" }),
  });
  const quoted = (await quoteResponse.json()) as { id: string; amount_minor: number; order_version: number };

  const fake = await startFakeModel([
    {
      message: {
        content: null,
        tool_calls: [
          {
            id: "c1",
            function: {
              name: "create_refund",
              arguments: JSON.stringify({
                quote_id: quoted.id,
                amount_minor: quoted.amount_minor,
                currency: "CNY",
                refund_method: "original_channel",
                expected_order_version: quoted.order_version,
              }),
            },
          },
        ],
      },
    },
    { message: { content: "请确认这笔退款" } },
  ]);
  const harness = await startApp(fake.base);
  try {
    const created = await post(harness, "/conversations/new", { text: "订单 SO-001 的杯子碎了，退掉这只" });
    const page = await get(harness, created.location ?? "/");
    assert.match(page.html, /等待确认/);
    assert.match(page.html, /确认执行/);
    assert.match(page.html, /¥129\.00/);
    assert.equal((await fetchCommits(mockBase)).length, 0);

    const taskId = /\/t\/([0-9a-f-]+)\/decision/.exec(page.html)?.[1];
    assert.ok(taskId, "页面应提供确认表单");

    const decided = await post(harness, `/t/${taskId}/decision`, { decision: "approve" });
    assert.equal(decided.status, 303);
    const after = await get(harness, decided.location ?? "/");
    assert.match(after.html, /已完成/);
    assert.equal((await fetchCommits(mockBase)).length, 1);
  } finally {
    await harness.close();
    await fake.close();
  }
});
