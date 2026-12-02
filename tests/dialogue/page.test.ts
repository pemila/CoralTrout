import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentApp, type AgentApp } from "../../apps/agent-workspace/server.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";
import { fetchCommits, resetMock, startMock } from "../../experiments/harness/environment.ts";
import { newMemory } from "../../src/dialogue/memory.ts";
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

test("页面：待澄清时列出候选，选择后按原消息续办", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([{ message: { content: "周六有 10 点与 14 点两个时段" } }]);
  const harness = await startApp(fake.base);
  try {
    const dialogue = harness.app.dialogue;
    assert.ok(dialogue);
    const account = harness.app.accounts.findByUsername("u-1");
    assert.ok(account);
    const conversation = dialogue.createConversation(account);
    for (const order of ["SO-005", "SO-006"]) {
      const intent = `把 ${order} 改到周六配送`;
      const task = dialogue.conversations.createTask({ conversationId: conversation.id, intent });
      dialogue.conversations.insertMemory({
        taskId: task.id,
        ...newMemory(intent, new Date().toISOString()),
        businessObject: { kind: "order", id: order },
        pendingField: { key: "delivery_day", toolId: "reschedule_delivery", property: "slot_id", schema: {}, question: "哪一天？", constraints: [] },
      });
    }

    const sent = await post(harness, `/c/${conversation.id}/messages`, { text: "那周六呢？", clientMessageId: "page-m-1" });
    assert.equal(sent.status, 303);
    const page = await get(harness, `/c/${conversation.id}`);
    assert.match(page.html, /要处理哪一笔/);
    assert.match(page.html, /选择：/);

    const replyPath = /action="(\/c\/[^"]+\/turns\/[^"]+\/reply)"/.exec(page.html)?.[1];
    assert.ok(replyPath, "页面应提供澄清选项表单");
    const taskId = /name="taskId" value="([0-9a-f-]+)"/.exec(page.html)?.[1];
    assert.ok(taskId);

    const chosen = await post(harness, replyPath as string, { taskId, text: "选择：SO-005", clientMessageId: "page-m-2" });
    assert.equal(chosen.status, 303);
    const after = await get(harness, `/c/${conversation.id}`);
    assert.match(after.html, /周六有 10 点与 14 点两个时段/);
    assert.match(after.html, /选择：SO-005/);
    assert.equal(dialogue.conversations.getMemory(taskId as string)?.conditions.length, 1);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test("页面：确认卡片带 actionId，服务端拒绝旧卡片", async () => {
  await resetMock(mockBase);
  const quoteResponse = await fetch(`${mockBase}/refunds/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-id": "t-a" },
    body: JSON.stringify({ order_id: "SO-001", item_id: "cup-1" }),
  });
  const quoted = (await quoteResponse.json()) as { id: string; amount_minor: number; order_version: number };
  const args = (method: string) =>
    JSON.stringify({
      quote_id: quoted.id,
      amount_minor: quoted.amount_minor,
      currency: "CNY",
      refund_method: method,
      expected_order_version: quoted.order_version,
    });
  const fake = await startFakeModel([
    { message: { content: null, tool_calls: [{ id: "c1", function: { name: "create_refund", arguments: args("original_channel") } }] } },
    { message: { content: null, tool_calls: [{ id: "c2", function: { name: "create_refund", arguments: args("balance") } }] } },
  ]);
  const harness = await startApp(fake.base);
  try {
    const created = await post(harness, "/conversations/new", { text: "订单 SO-001 的杯子碎了，退掉这只" });
    const first = await get(harness, created.location ?? "/");
    const oldActionId = /name="actionId" value="([0-9a-f-]+)"/.exec(first.html)?.[1];
    const taskId = /\/t\/([0-9a-f-]+)\/decision/.exec(first.html)?.[1];
    assert.ok(oldActionId);
    assert.ok(taskId);

    const changed = await post(harness, `/c/${(created.location ?? "/").replace("/c/", "")}/messages`, { text: "改成退到余额", clientMessageId: "page-m-3" });
    assert.equal(changed.status, 303);
    const second = await get(harness, (created.location ?? "/") as string);
    assert.match(second.html, /退款方式/);
    assert.match(second.html, /退到余额/);

    const stale = await post(harness, `/t/${taskId}/decision`, { decision: "approve", actionId: oldActionId });
    assert.equal(stale.status, 303);
    const after = await get(harness, stale.location ?? "/");
    assert.match(after.html, /新的提议/);
    assert.equal((await fetchCommits(mockBase)).length, 0, "旧卡片不能产生写入");
  } finally {
    await harness.close();
    await fake.close();
  }
});
