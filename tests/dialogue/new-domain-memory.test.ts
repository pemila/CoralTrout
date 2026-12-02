import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Account } from "../../src/auth/accounts.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";
import { ActionService } from "../../src/execution/actions.ts";
import { DialogueService } from "../../src/dialogue/service.ts";
import { ProjectService } from "../../src/projects/service.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { buildServer as buildBookingMock } from "../../examples/mock-backends/booking/server.ts";
import { listen } from "../../src/http/json-server.ts";
import { attributed } from "../support/dialogue.ts";
import { startFakeModel, type FakeReply } from "../support/fake-model.ts";

/**
 * 新增业务域是否需要改代码才「有记忆」？
 *
 * 用测试固定结论：记忆、轮次、续办、澄清都是控制平面的通用机制，
 * 域包一导入绑定就自动生效；`routing` 只影响「认不认得出对象和说法」。
 */
const booking = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "booking.json"), "utf8"),
) as DomainPackage;

let mock: Server;
let mockBase = "";

before(async () => {
  mock = buildBookingMock();
  mockBase = `http://127.0.0.1:${await listen(mock, 0)}`;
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

const owner: Account = { id: "u-1", username: "u-1", displayName: "张老师", role: "owner", createdAt: "" };

function cancelReplies(): FakeReply[] {
  return [
    {
      message: {
        content: null,
        tool_calls: [{ id: "c1", function: { name: "cancel_reservation", arguments: '{"reservation_id":"BK-0001"}' } }],
      },
    },
    { message: { content: "好的，保留原预约" } },
  ];
}

function setup(modelBase: string, pkg: DomainPackage) {
  const db = openDatabase(":memory:");
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const project = store.createProject({ tenantId: "t-a", name: "会议", ownerId: owner.id });
  const environment = store.listEnvironments(project.id)[0]!;
  const connection = store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: `${pkg.domain_id}-mock`,
    endpoint: mockBase,
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const saved = service.saveDomainPackage(pkg);
  const binding = store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: saved.id, connectionId: connection.id });
  assert.equal(service.publish({ projectId: project.id, environmentId: environment.id, publisher: owner.id }).ok, true);
  const gate = { store, service };
  const actions = new ActionService({ store, service, gate, db });
  const dialogue = new DialogueService({ db, store, service, actions, gate, model: config(modelBase), tenantId: "t-a" });
  return { db, binding, dialogue };
}

test("新域导入后自动使用记忆：对象、执行范围与修订号都落库", async () => {
  const fake = await startFakeModel(cancelReplies());
  // 全新导入：域名不在任何样例或代码里出现过。
  const imported: DomainPackage = { ...booking, domain_id: "booking-memory-demo", version: "0.1.0" };
  const rig = setup(fake.base, imported);
  try {
    const conversation = rig.dialogue.createConversation(owner);
    const first = attributed(await rig.dialogue.submit(owner, conversation.id, "取消预约 BK-0001"));
    assert.equal(first.task.stage, "approval");

    const memory = rig.dialogue.conversations.getMemory(first.task.id);
    assert.equal(memory?.revision, 2, "新建时写一次、本轮提交再写一次");
    assert.deepEqual(memory?.businessObject, { kind: "reservation", id: "BK-0001", label: "预约" });
    assert.equal(memory?.scope?.bindingId, rig.binding.id, "执行范围跟着动作所属绑定");

    // 第二句话没有对象号，靠「只有一笔待办」续办，记忆继续累加而不是重建。
    const second = attributed(await rig.dialogue.submit(owner, conversation.id, "先不取消了"));
    assert.equal(second.task.id, first.task.id);
    assert.equal(rig.dialogue.conversations.getMemory(first.task.id)?.revision, 3);
    assert.deepEqual(rig.dialogue.conversations.getMemory(first.task.id)?.businessObject, {
      kind: "reservation",
      id: "BK-0001",
      label: "预约",
    });
  } finally {
    await fake.close();
    rig.db.close();
  }
});

test("不声明 routing 的新域同样有记忆，只是认不出对象号", async () => {
  const fake = await startFakeModel(cancelReplies());
  const { routing: _routing, ...rest } = booking;
  const plain = { ...rest, domain_id: "booking-memory-plain", version: "0.1.0" } as DomainPackage;
  const rig = setup(fake.base, plain);
  try {
    const conversation = rig.dialogue.createConversation(owner);
    const first = attributed(await rig.dialogue.submit(owner, conversation.id, "取消预约 BK-0001"));
    assert.equal(first.task.stage, "approval");

    const memory = rig.dialogue.conversations.getMemory(first.task.id);
    assert.equal(memory?.businessObject, null, "没有对象声明就不猜字段名");
    assert.equal(memory?.scope?.bindingId, rig.binding.id, "执行范围与域声明无关");
    assert.equal(memory?.revision, 2);

    const second = attributed(await rig.dialogue.submit(owner, conversation.id, "先不取消了"));
    assert.equal(second.task.id, first.task.id, "没有 routing 也能续办");
    assert.equal(rig.dialogue.conversations.getMemory(first.task.id)?.revision, 3);
  } finally {
    await fake.close();
    rig.db.close();
  }
});
