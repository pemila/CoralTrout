import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { authorizedCandidates, extractBusinessObject, routeIntent } from "../../src/routing/catalog.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { ProjectService } from "../../src/projects/service.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

const commerce = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "commerce.json"), "utf8"),
) as DomainPackage;

function project(store: ProjectStore, service: ProjectService, name: string, owner: string) {
  const created = store.createProject({ tenantId: "t-a", name, ownerId: owner });
  const environment = store.listEnvironments(created.id)[0]!;
  const connection = store.addConnection({
    projectId: created.id,
    environmentId: environment.id,
    externalProject: "commerce-mock",
    endpoint: "http://127.0.0.1:4101",
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const pkg = service.saveDomainPackage(commerce);
  store.bindDomain({ projectId: created.id, environmentId: environment.id, domainPackageId: pkg.id, connectionId: connection.id });
  const published = service.publish({ projectId: created.id, environmentId: environment.id, publisher: owner });
  assert.equal(published.ok, true, published.reason ?? "");
  return created;
}

test("授权候选只包含身份可见、已发布且已启用的能力", () => {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const a = project(store, service, "店铺 A", "u-1");

  const candidates = authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" });
  assert.equal(candidates.length, commerce.tools.length);
  assert.equal(candidates.every((candidate) => candidate.projectId === a.id), true);

  // 没加入项目的人看不到任何能力
  assert.deepEqual(authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-other" }), []);

  // 暂停后能力消失
  service.pause(a.id, store.listEnvironments(a.id)[0]!.id);
  assert.deepEqual(authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" }), []);
  db.close();
});

test("两个项目都有匹配能力时要求澄清，而不是默认选第一个", () => {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  project(store, service, "店铺 A", "u-1");
  project(store, service, "店铺 B", "u-1");

  const candidates = authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" });
  const routing = routeIntent("查订单 SO-001 的物流", candidates);
  assert.equal(routing.outcome, "ambiguous");
  assert.match(routing.question ?? "", /哪个项目或店铺/);
  assert.equal(routing.businessObject?.id, "SO-001");
  db.close();
});

test("单项目内匹配成功，业务对象被识别", () => {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  project(store, service, "店铺 A", "u-1");

  const routing = routeIntent("查询订单 SO-002 的物流", authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" }));
  assert.equal(routing.outcome, "matched");
  assert.ok(routing.matched.some((candidate) => candidate.toolId === "get_order"));
  assert.deepEqual(routing.businessObject, { kind: "order", id: "SO-002" });
  db.close();
});

test("请求的业务域不在授权范围时直接拒绝", () => {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  project(store, service, "店铺 A", "u-1");

  const routing = routeIntent("帮我提交报销单 BX-017", authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" }));
  assert.equal(routing.outcome, "denied");
  assert.match(routing.reason ?? "", /没有与该请求相关的业务域/);
  db.close();
});

test("业务对象识别：订单 / 服务 / 单据", () => {
  assert.deepEqual(extractBusinessObject("查 SO-003 的物流"), { kind: "order", id: "SO-003" });
  assert.deepEqual(extractBusinessObject("checkout-api 告警看一下"), { kind: "service", id: "checkout-api" });
  assert.deepEqual(extractBusinessObject("核对 BX-017"), { kind: "request", id: "BX-017" });
  assert.deepEqual(extractBusinessObject("发票 FP-2026-001 对账"), { kind: "invoice", id: "FP-2026-001" });
  assert.equal(extractBusinessObject("帮我看看今天的情况"), null);
});
