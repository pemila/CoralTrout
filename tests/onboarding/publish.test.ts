import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { InvalidDomainPackage, ProjectService } from "../../src/projects/service.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

const commerce = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "commerce.json"), "utf8"),
) as DomainPackage;

function setup() {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const project = store.createProject({ tenantId: "t-a", name: "商城售后", ownerId: "u-1" });
  const environment = store.listEnvironments(project.id)[0]!;
  return { db, store, service, project, environment };
}

function withConnection(store: ProjectStore, projectId: string, environmentId: string) {
  return store.addConnection({
    projectId,
    environmentId,
    externalProject: "commerce-mock",
    endpoint: "http://127.0.0.1:4101",
    identityMode: "user_passthrough",
    credentialRef: null,
  });
}

test("新建项目：自带测试环境与 owner 角色", () => {
  const { store, project } = setup();
  const environments = store.listEnvironments(project.id);
  assert.equal(environments.length, 1);
  assert.equal(environments[0]?.kind, "test");
  assert.equal(store.memberRole(project.id, "u-1"), "owner");
  assert.equal(store.memberRole(project.id, "u-2"), null);
});

test("域定义版本不可原地修改", () => {
  const { service } = setup();
  const saved = service.saveDomainPackage(commerce);
  const again = service.saveDomainPackage(commerce);
  assert.equal(again.id, saved.id, "同内容重复保存应幂等");

  const changed = { ...commerce, title: "改过的标题" };
  assert.throws(() => service.saveDomainPackage(changed), /版本必须递增/);
});

test("非法域配置包不允许进入目录", () => {
  const { service } = setup();
  const broken = structuredClone(commerce) as unknown as { tools: Array<Record<string, unknown>> };
  delete broken.tools[0]!["counterexample"];
  assert.throws(() => service.saveDomainPackage(broken as unknown as DomainPackage), InvalidDomainPackage);
});

test("绑定校验：连接存在、schema 通过、写工具具备幂等与核对", () => {
  const { store, service, project, environment } = setup();
  const pkg = service.saveDomainPackage(commerce);
  const connection = withConnection(store, project.id, environment.id);
  const binding = store.bindDomain({
    projectId: project.id,
    environmentId: environment.id,
    domainPackageId: pkg.id,
    connectionId: connection.id,
  });

  const report = service.validateBinding(binding);
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.ok(report.checks.some((c) => c.name === "写入约束" && c.ok));
});

test("发布：启用绑定、冻结快照、只有一个 active 版本", () => {
  const { store, service, project, environment } = setup();
  const pkg = service.saveDomainPackage(commerce);
  const connection = withConnection(store, project.id, environment.id);
  store.bindDomain({
    projectId: project.id,
    environmentId: environment.id,
    domainPackageId: pkg.id,
    connectionId: connection.id,
  });

  assert.equal(service.resolveRelease(project.id, environment.id), null, "发布前不可执行");

  const result = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(result.ok, true, result.reason ?? "");
  assert.equal(result.release?.seq, 1);
  assert.equal(result.release?.snapshot.bindings[0]?.tools.length, 14);
  assert.equal(result.release?.catalogHash.length, 64);

  const resolved = service.resolveRelease(project.id, environment.id);
  assert.ok(resolved);
  assert.equal(resolved.bindings.length, 1);

  const releases = store.listReleases(project.id, environment.id);
  assert.equal(releases.filter((r) => r.active).length, 1);
});

test("再次发布：seq 递增、旧版本停用、parent 指向旧版", () => {
  const { store, service, project, environment } = setup();
  const pkg = service.saveDomainPackage(commerce);
  const connection = withConnection(store, project.id, environment.id);
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: pkg.id, connectionId: connection.id });

  const first = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  const second = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });

  assert.equal(first.release?.seq, 1);
  assert.equal(second.release?.seq, 2);
  assert.equal(second.release?.parentId, first.release?.id);

  const releases = store.listReleases(project.id, environment.id);
  assert.deepEqual(releases.map((r) => [r.seq, r.active]), [[2, true], [1, false]]);
});

test("暂停阻止新调用，重新启用要求绑定在发布快照内", () => {
  const { store, service, project, environment } = setup();
  const pkg = service.saveDomainPackage(commerce);
  const connection = withConnection(store, project.id, environment.id);
  const binding = store.bindDomain({
    projectId: project.id,
    environmentId: environment.id,
    domainPackageId: pkg.id,
    connectionId: connection.id,
  });
  service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.ok(service.resolveRelease(project.id, environment.id));

  service.pause(project.id, environment.id);
  assert.equal(service.resolveRelease(project.id, environment.id), null);

  service.enable(binding.id);
  assert.ok(service.resolveRelease(project.id, environment.id));

  // 未发布的绑定不能被启用：换一个域版本，得到一份不在当前发布快照里的新绑定
  const nextVersion = { ...commerce, version: "0.1.1" };
  const pkg2 = service.saveDomainPackage(nextVersion);
  const draft = store.bindDomain({
    projectId: project.id,
    environmentId: environment.id,
    domainPackageId: pkg2.id,
    connectionId: connection.id,
  });
  assert.throws(() => service.enable(draft.id), /不在当前发布版本/);
});

test("校验失败：整批不发布，且不产生发布记录", () => {
  const { store, service, project, environment } = setup();
  const pkg = service.saveDomainPackage(commerce);
  // 连接存在但地址不合法：外键能过，业务校验必须拦住
  const bad = store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "broken",
    endpoint: "not-a-url",
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  store.bindDomain({
    projectId: project.id,
    environmentId: environment.id,
    domainPackageId: pkg.id,
    connectionId: bad.id,
  });

  const result = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(result.ok, false);
  assert.equal(result.release, null);
  assert.equal(store.listReleases(project.id, environment.id).length, 0);
  assert.ok(result.reports[0]?.checks.some((c) => !c.ok));
});

test("空项目发布被拒，不留下空版本", () => {
  const { store, service, project, environment } = setup();
  const result = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "没有可发布的绑定");
  assert.equal(store.listReleases(project.id, environment.id).length, 0);
});
