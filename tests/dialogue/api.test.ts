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

interface Harness {
  api: AgentApp;
  base: string;
  cookie: string;
  accountId: string;
  close(): Promise<void>;
}

async function startApi(modelBase: string): Promise<Harness> {
  const api = createAgentApp({ dbFile: ":memory:", model: config(modelBase) });
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const address = api.server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const account = api.accounts.create({ username: "u-1", displayName: "张老师", password: "password123", role: "owner" });
  const token = api.sessions.create(account.id);

  const project = api.store.createProject({ tenantId: "t-a", name: "shop-17-test", ownerId: account.id });
  const environment = api.store.listEnvironments(project.id)[0]!;
  const connection = api.store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "commerce-mock",
    endpoint: mockBase,
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const pkg = api.service.saveDomainPackage(commerce);
  api.store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: pkg.id, connectionId: connection.id });
  api.service.publish({ projectId: project.id, environmentId: environment.id, publisher: account.id });

  return {
    api,
    base,
    cookie: `grouper_session=${encodeURIComponent(token)}`,
    accountId: account.id,
    close: () => new Promise<void>((resolve) => api.server.close(() => resolve())),
  };
}

async function call(
  harness: Harness,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  cookie = harness.cookie,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const init: RequestInit = { method, headers: { cookie, "content-type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${harness.base}${path}`, init);
  const text = await response.text();
  return { status: response.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

const readReplies: FakeReply[] = [
  { message: { content: null, tool_calls: [{ id: "c1", function: { name: "get_order", arguments: '{"order_id":"SO-001"}' } }] } },
  { message: { content: "订单 SO-001 已签收" } },
];

test("未登录一律 401", async () => {
  const fake = await startFakeModel([]);
  const harness = await startApi(fake.base);
  try {
    const reply = await call(harness, "GET", "/api/conversations", undefined, "");
    assert.equal(reply.status, 401);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test("对话 API：建会话 → 发消息 → 读任务与事件", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel(readReplies);
  const harness = await startApi(fake.base);
  try {
    const created = await call(harness, "POST", "/api/conversations", { title: "售后咨询" });
    assert.equal(created.status, 201);
    const conversation = created.json["conversation"] as Record<string, unknown>;

    const sent = await call(harness, "POST", `/api/conversations/${String(conversation["id"])}/messages`, { text: "查询订单 SO-001 的物流" });
    assert.equal(sent.status, 200);
    assert.equal(sent.json["outcome"], "answered");

    const detail = await call(harness, "GET", `/api/conversations/${String(conversation["id"])}`);
    assert.equal(detail.status, 200);
    const messages = detail.json["messages"] as Array<Record<string, unknown>>;
    assert.deepEqual(messages.map((message) => message["role"]), ["user", "assistant"]);
    const tasks = detail.json["tasks"] as Array<Record<string, unknown>>;
    assert.equal(tasks[0]?.["stage"], "completed");

    const events = await call(harness, "GET", `/api/tasks/${String(tasks[0]?.["id"])}/events`);
    const list = events.json["events"] as Array<Record<string, unknown>>;
    assert.equal(list.length >= 3, true);
    assert.deepEqual(list.map((event) => event["seq"]), list.map((_, index) => index + 1));
  } finally {
    await harness.close();
    await fake.close();
  }
});

test("对话 API：写操作确认后提交，拒绝则不提交", async () => {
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
    { message: { content: "请确认退款" } },
  ]);
  const harness = await startApi(fake.base);
  try {
    const created = await call(harness, "POST", "/api/conversations", {});
    const conversationId = String((created.json["conversation"] as Record<string, unknown>)["id"]);
    const sent = await call(harness, "POST", `/api/conversations/${conversationId}/messages`, {
      text: "订单 SO-001 的杯子碎了，退到原路",
    });
    assert.equal(sent.json["outcome"], "approval_required");
    const task = sent.json["task"] as Record<string, unknown>;
    assert.equal(task["stage"], "approval");
    assert.equal((await fetchCommits(mockBase)).length, 0);

    const decided = await call(harness, "POST", `/api/tasks/${String(task["id"])}/decision`, { decision: "approve" });
    assert.equal(decided.status, 200);
    assert.equal((decided.json["task"] as Record<string, unknown>)["stage"], "completed");
    assert.equal((await fetchCommits(mockBase)).length, 1);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test("对话 API：别的账号读不到我的会话", async () => {
  const fake = await startFakeModel([]);
  const harness = await startApi(fake.base);
  try {
    const created = await call(harness, "POST", "/api/conversations", {});
    const conversationId = String((created.json["conversation"] as Record<string, unknown>)["id"]);

    const other = harness.api.accounts.create({ username: "u-2", displayName: "外人", password: "password123", role: "member" });
    const otherToken = harness.api.sessions.create(other.id);
    const reply = await call(harness, "GET", `/api/conversations/${conversationId}`, undefined, `grouper_session=${encodeURIComponent(otherToken)}`);
    assert.equal(reply.status, 403);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test("对话 API：归属待澄清时返回空任务与候选，重试回放同一轮", async () => {
  await resetMock(mockBase);
  const fake = await startFakeModel([]);
  const harness = await startApi(fake.base);
  try {
    const created = await call(harness, "POST", "/api/conversations", {});
    const conversationId = String((created.json["conversation"] as Record<string, unknown>)["id"]);
    const dialogue = harness.api.dialogue;
    assert.ok(dialogue);
    for (const order of ["SO-005", "SO-006"]) {
      const intent = `把 ${order} 改到周六配送`;
      const task = dialogue.conversations.createTask({ conversationId, intent });
      dialogue.conversations.insertMemory({
        taskId: task.id,
        ...newMemory(intent, new Date().toISOString()),
        businessObject: { kind: "order", id: order },
        pendingField: { key: "delivery_day", toolId: "reschedule_delivery", property: "slot_id", schema: {}, question: "哪一天？", constraints: [] },
      });
    }

    const sent = await call(harness, "POST", `/api/conversations/${conversationId}/messages`, {
      text: "那周六呢？",
      clientMessageId: "api-m-1",
    });
    assert.equal(sent.json["kind"], "asked");
    assert.equal(sent.json["task"], null);
    assert.equal((sent.json["candidates"] as unknown[]).length, 2);
    assert.match(String(sent.json["question"]), /哪一笔/);

    const replay = await call(harness, "POST", `/api/conversations/${conversationId}/messages`, {
      text: "那周六呢？",
      clientMessageId: "api-m-1",
    });
    assert.equal(replay.json["turnId"], sent.json["turnId"]);
    assert.equal(replay.json["kind"], "asked");

    const conflict = await call(harness, "POST", `/api/conversations/${conversationId}/messages`, {
      text: "换一句话",
      clientMessageId: "api-m-1",
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json["error"], "idempotency_conflict");
  } finally {
    await harness.close();
    await fake.close();
  }
});
