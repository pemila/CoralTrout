import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentApp, type AgentApp } from "../../apps/agent-workspace/server.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";
import { DialogueError } from "../../src/dialogue/service.ts";
import { fetchCommits, resetMock, startMock } from "../../experiments/harness/environment.ts";
import { buildServer as buildOperationsMock } from "../../examples/mock-backends/operations/server.ts";
import { buildServer as buildProcurementMock } from "../../examples/mock-backends/procurement/server.ts";
import { listen } from "../../src/http/json-server.ts";
import { attributed } from "../support/dialogue.ts";
import { startFakeModel, type FakeReply } from "../support/fake-model.ts";

const commerce = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "commerce.json"), "utf8"),
) as DomainPackage;
const operations = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "operations.json"), "utf8"),
) as DomainPackage;
const procurement = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "procurement.json"), "utf8"),
) as DomainPackage;

let commerceMock: Server;
let commerceBase = "";
let opsMock: Server;
let opsBase = "";
let procMock: Server;
let procBase = "";

before(async () => {
  const started = await startMock();
  commerceMock = started.server;
  commerceBase = started.base;
  opsMock = buildOperationsMock();
  const port = await listen(opsMock, 0);
  opsBase = `http://127.0.0.1:${port}`;
  procMock = buildProcurementMock();
  procBase = `http://127.0.0.1:${await listen(procMock, 0)}`;
});

after(async () => {
  await new Promise<void>((resolve) => commerceMock.close(() => resolve()));
  await new Promise<void>((resolve) => opsMock.close(() => resolve()));
  await new Promise<void>((resolve) => procMock.close(() => resolve()));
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

interface Rig {
  app: AgentApp;
  accountId: string;
  projectId: string;
  environmentId: string;
  close(): Promise<void>;
}

function rig(modelBase: string): Rig {
  const app = createAgentApp({ dbFile: ":memory:", model: config(modelBase) });
  const account = app.accounts.create({ username: "u-1", displayName: "张老师", password: "password123", role: "owner" });
  const project = app.store.createProject({ tenantId: "t-a", name: "shop-17-test", ownerId: account.id });
  const environment = app.store.listEnvironments(project.id)[0]!;

  const commerceConnection = app.store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "commerce-mock",
    endpoint: commerceBase,
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const opsConnection = app.store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "ops-mock",
    endpoint: opsBase,
    identityMode: "user_passthrough",
    credentialRef: null,
  });

  const procurementConnection = app.store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "procurement-mock",
    endpoint: procBase,
    identityMode: "user_passthrough",
    credentialRef: null,
  });

  const commercePkg = app.service.saveDomainPackage(commerce);
  const opsPkg = app.service.saveDomainPackage(operations);
  const procurementPkg = app.service.saveDomainPackage(procurement);
  app.store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: commercePkg.id, connectionId: commerceConnection.id });
  app.store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: opsPkg.id, connectionId: opsConnection.id });
  app.store.bindDomain({
    projectId: project.id,
    environmentId: environment.id,
    domainPackageId: procurementPkg.id,
    connectionId: procurementConnection.id,
  });
  const published = app.service.publish({ projectId: project.id, environmentId: environment.id, publisher: account.id });
  assert.equal(published.ok, true, published.reason ?? "");

  return {
    app,
    accountId: account.id,
    projectId: project.id,
    environmentId: environment.id,
    close: () => Promise.resolve(),
  };
}

function dialogueOf(r: Rig) {
  const dialogue = r.app.dialogue;
  assert.ok(dialogue);
  return dialogue;
}

function accountOf(r: Rig) {
  const account = r.app.accounts.get(r.accountId);
  assert.ok(account);
  return account;
}

const readCommerce: FakeReply[] = [
  { message: { content: null, tool_calls: [{ id: "c1", function: { name: "get_order", arguments: '{"order_id":"SO-001"}' } }] } },
  { message: { content: "订单 SO-001 已签收" } },
];
const readOps: FakeReply[] = [
  { message: { content: null, tool_calls: [{ id: "c2", function: { name: "get_alerts", arguments: '{"service":"checkout-api"}' } }] } },
  { message: { content: "checkout-api 有 1 条 5xx 告警" } },
];

test("同一对话可以处理另一类已授权业务", async () => {
  await resetMock(commerceBase);
  const fake = await startFakeModel([...readCommerce, ...readOps]);
  const r = rig(fake.base);
  try {
    const dialogue = dialogueOf(r);
    const account = accountOf(r);
    const conversation = dialogue.createConversation(account);

    const first = attributed(await dialogue.submit(account, conversation.id, "查询订单 SO-001 的物流"));
    assert.equal(first.task.stage, "completed");

    const second = attributed(await dialogue.submit(account, conversation.id, "checkout-api 告警看一下"));
    assert.equal(second.task.stage, "completed");
    assert.equal(second.result.routing.matched[0]?.domainId, "operations");

    // 第二轮的模型只看到运维域的工具
    const secondRequest = fake.requests.at(-1) as Record<string, unknown>;
    const names = (secondRequest["tools"] as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
    assert.ok(names.includes("get_alerts"));
    assert.equal(names.includes("create_refund"), false);

    const tasks = dialogue.conversations.listTasks(conversation.id);
    assert.equal(tasks.length, 2);
    assert.equal(tasks.every((task) => task.stage === "completed"), true);
  } finally {
    await fake.close();
    r.close();
  }
});

test("暂停后用户端下一次调用被拦，且不再请求模型", async () => {
  await resetMock(commerceBase);
  const fake = await startFakeModel(readCommerce);
  const r = rig(fake.base);
  try {
    const dialogue = dialogueOf(r);
    const account = accountOf(r);
    const conversation = dialogue.createConversation(account);

    const before = attributed(await dialogue.submit(account, conversation.id, "查询订单 SO-001 的物流"));
    assert.equal(before.task.stage, "completed");
    const callsBefore = fake.requests.length;

    r.app.service.pause(r.projectId, r.environmentId);

    const blocked = attributed(await dialogue.submit(account, conversation.id, "查询订单 SO-001 的物流"));
    assert.equal(blocked.task.stage, "blocked");
    assert.match(blocked.result.text, /没有任何已发布且已启用的能力/);
    assert.equal(fake.requests.length, callsBefore, "被拦的请求不应调用模型");
  } finally {
    await fake.close();
    r.close();
  }
});

test("撤权后用户端下一次调用被拦", async () => {
  await resetMock(commerceBase);
  const fake = await startFakeModel(readCommerce);
  const r = rig(fake.base);
  try {
    const dialogue = dialogueOf(r);
    const account = accountOf(r);
    const conversation = dialogue.createConversation(account);
    await attributed(await dialogue.submit(account, conversation.id, "查询订单 SO-001 的物流"));
    const callsBefore = fake.requests.length;

    r.app.store.removeMember(r.projectId, r.accountId);

    const blocked = attributed(await dialogue.submit(account, conversation.id, "查询订单 SO-001 的物流"));
    assert.equal(blocked.task.stage, "blocked");
    assert.equal(fake.requests.length, callsBefore);
  } finally {
    await fake.close();
    r.close();
  }
});

test("重复确认：第二次拒绝执行，提交数保持 1", async () => {
  await resetMock(commerceBase);
  const quoteResponse = await fetch(`${commerceBase}/refunds/quote`, {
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
    { message: { content: "请确认" } },
  ]);
  const r = rig(fake.base);
  try {
    const dialogue = dialogueOf(r);
    const account = accountOf(r);
    const conversation = dialogue.createConversation(account);
    const { task } = attributed(await dialogue.submit(account, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));
    assert.equal(task.stage, "approval");

    const approved = await dialogue.decide(account, task.id, "approve");
    assert.equal(approved.stage, "completed");
    assert.equal((await fetchCommits(commerceBase)).length, 1);

    await assert.rejects(() => dialogue.decide(account, task.id, "approve"), (error: unknown) => {
      return error instanceof DialogueError && error.code === "not_pending";
    });
    assert.equal((await fetchCommits(commerceBase)).length, 1, "重复点击不能产生第二笔");
  } finally {
    await fake.close();
    r.close();
  }
});

test("限流（429）：本次任务判为失败，不重试、不产生提交", async () => {
  await resetMock(commerceBase);
  const fake = await startFakeModel([{ status: 429 }]);
  const r = rig(fake.base);
  try {
    const dialogue = dialogueOf(r);
    const account = accountOf(r);
    const conversation = dialogue.createConversation(account);
    const result = attributed(await dialogue.submit(account, conversation.id, "查询订单 SO-001 的物流"));

    assert.equal(result.task.stage, "failed");
    assert.equal(result.result.stopReason, "model_error");
    assert.match(result.result.text, /处理失败/);
    assert.equal(fake.requests.length, 1, "传输层不能自动重试");
    assert.equal((await fetchCommits(commerceBase)).length, 0);
  } finally {
    await fake.close();
    r.close();
  }
});

test("待确认目标不被后续消息改变：两个待确认动作互不影响", async () => {
  await resetMock(commerceBase);
  await resetMock(procBase);

  const quoteResponse = await fetch(`${commerceBase}/refunds/quote`, {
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
    {
      message: {
        content: null,
        tool_calls: [
          { id: "c2", function: { name: "submit_request", arguments: '{"request_id":"R-77","revision":1}' } },
        ],
      },
    },
    { message: { content: "请确认提交" } },
  ]);

  const r = rig(fake.base);
  try {
    const dialogue = dialogueOf(r);
    const account = accountOf(r);
    const conversation = dialogue.createConversation(account);

    const first = attributed(await dialogue.submit(account, conversation.id, "订单 SO-001 的杯子碎了，退掉这只"));
    assert.equal(first.task.stage, "approval");
    assert.ok(first.task.actionId);
    const original = r.app.actions.actions.get(first.task.actionId);
    assert.ok(original);
    assert.equal(original.toolId, "create_refund");
    assert.equal(original.params["quote_id"], quoted.id);

    // 对话里接着说另一件事：不能改掉上一笔待确认动作的目标
    const second = attributed(await dialogue.submit(account, conversation.id, "把 R-77 提交报销"));
    assert.equal(second.task.stage, "approval", String(second.result.text));
    assert.notEqual(second.task.id, first.task.id);

    const untouched = r.app.actions.actions.get(first.task.actionId);
    assert.ok(untouched);
    assert.deepEqual(untouched.params, original.params);
    assert.equal(untouched.status, "awaiting_approval");

    // 确认第一笔，只执行它自己的目标
    const approved = await dialogue.decide(account, first.task.id, "approve");
    assert.equal(approved.stage, "completed");
    const commits = await fetchCommits(commerceBase);
    assert.equal(commits.length, 1);
    assert.equal(commits[0]?.order_id, "SO-001");

    const procState = (await (await fetch(`${procBase}/_harness/commits`)).json()) as { count: number };
    assert.equal(procState.count, 0, "第二笔待确认动作不得被顺带执行");

    const still = dialogue.conversations.getTask(second.task.id);
    assert.equal(still?.stage, "approval", "第二笔仍在等待确认");
  } finally {
    await fake.close();
    r.close();
  }
});
