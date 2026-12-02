import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  authorizedCandidates,
  domainHintsFromStore,
  extractObjectReference,
  objectSpecsOf,
  routeIntent,
  routingVocabularyFromStore,
} from "../../src/routing/catalog.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { ProjectService } from "../../src/projects/service.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

const load = (name: string): DomainPackage =>
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", `${name}.json`), "utf8")) as DomainPackage;

const commerce = load("commerce");
const operations = load("operations");
const procurement = load("procurement");

function project(store: ProjectStore, service: ProjectService, name: string, owner: string, packages: DomainPackage[] = [commerce]) {
  const created = store.createProject({ tenantId: "t-a", name, ownerId: owner });
  const environment = store.listEnvironments(created.id)[0]!;
  for (const pkg of packages) {
    const connection = store.addConnection({
      projectId: created.id,
      environmentId: environment.id,
      externalProject: `${pkg.domain_id}-mock`,
      endpoint: "http://127.0.0.1:4101",
      identityMode: "user_passthrough",
      credentialRef: null,
    });
    const saved = service.saveDomainPackage(pkg);
    store.bindDomain({ projectId: created.id, environmentId: environment.id, domainPackageId: saved.id, connectionId: connection.id });
  }
  const published = service.publish({ projectId: created.id, environmentId: environment.id, publisher: owner });
  assert.equal(published.ok, true, published.reason ?? "");
  return created;
}

function rig(mode: "commerce" | "all") {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const created = project(store, service, "店铺 A", "u-1", mode === "all" ? [commerce, operations, procurement] : [commerce]);
  return { db, store, service, created };
}

test("授权候选只包含身份可见、已发布且已启用的能力", () => {
  const { db, store, service, created } = rig("commerce");

  const candidates = authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" });
  assert.equal(candidates.length, commerce.tools.length);
  assert.equal(candidates.every((candidate) => candidate.projectId === created.id), true);

  // 没加入项目的人看不到任何能力
  assert.deepEqual(authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-other" }), []);

  // 暂停后能力消失
  service.pause(created.id, store.listEnvironments(created.id)[0]!.id);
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
  const routing = routeIntent("查订单 SO-001 的物流", candidates, domainHintsFromStore(store));
  assert.equal(routing.outcome, "ambiguous");
  assert.match(routing.question ?? "", /哪个项目或店铺/);
  assert.equal(routing.businessObject?.id, "SO-001");
  db.close();
});

test("单项目内匹配成功，业务对象按业务域声明识别", () => {
  const { db, store, service } = rig("commerce");

  const candidates = authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" });
  const routing = routeIntent("查询订单 SO-002 的物流", candidates, domainHintsFromStore(store));
  assert.equal(routing.outcome, "matched");
  assert.ok(routing.matched.some((candidate) => candidate.toolId === "get_order"));
  assert.deepEqual(routing.businessObject, { kind: "order", id: "SO-002", label: "订单" });
  db.close();
});

test("请求的业务域不在授权范围时直接拒绝，词表来自域目录而不是代码", () => {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  project(store, service, "店铺 A", "u-1");
  // 采购域只进了目录，没有绑定到任何项目
  service.saveDomainPackage(procurement);

  const candidates = authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" });
  const routing = routeIntent("帮我提交报销单 BX-017", candidates, domainHintsFromStore(store));
  assert.equal(routing.outcome, "denied");
  assert.match(routing.reason ?? "", /没有与该请求相关的业务域/);
  db.close();
});

test("同一个域可以声明多个业务对象", () => {
  const { db, store, service } = rig("all");
  const candidates = authorizedCandidates({ store, service, tenantId: "t-a", userId: "u-1" });
  const specs = objectSpecsOf(candidates);

  assert.deepEqual(extractObjectReference("查 SO-003 的物流", specs), { kind: "order", id: "SO-003", label: "订单" });
  assert.deepEqual(extractObjectReference("checkout-api 告警看一下", specs), { kind: "service", id: "checkout-api", label: "服务" });
  assert.deepEqual(extractObjectReference("核对 BX-017", specs), { kind: "request", id: "BX-017", label: "申请单" });
  // 没有工具消费的对象形态不声明：识别出来的对象也就无法使用，宁可不认。
  assert.equal(extractObjectReference("发票 FP-2026-001 对账", specs), null);
  assert.equal(extractObjectReference("帮我看看今天的情况", specs), null);
  db.close();
});

test("同一个域有多版本时，路由词表与对象都用最新那一版", () => {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const versioned = (version: string, keywords: string[], actionWords: string[]) => ({
    ...commerce,
    domain_id: "versioned-demo",
    version,
    routing: { keywords, actions: [{ key: "book", keywords: actionWords }], objects: [] },
  });
  store.saveDomainPackage(versioned("0.1.0", ["旧词"], ["旧说法"]));
  store.saveDomainPackage(versioned("0.2.0", ["新词"], ["新说法"]));

  const hint = domainHintsFromStore(store).find((item) => item.domainId === "versioned-demo");
  assert.deepEqual(hint?.keywords, ["新词", "新说法"]);
  const vocabulary = routingVocabularyFromStore(store);
  assert.deepEqual(vocabulary.actions.find((action) => action.key === "book")?.keywords, ["新说法"]);
  db.close();
});
