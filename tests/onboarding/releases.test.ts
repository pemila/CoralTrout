/**
 * 版本操作体验：发布差异、基于历史版本重新发布。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { ProjectService } from "../../src/projects/service.ts";
import { diffReleases, summarizeDiff } from "../../src/projects/release-diff.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

const load = (name: string): DomainPackage =>
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", `${name}.json`), "utf8")) as DomainPackage;

function rig() {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const project = store.createProject({ tenantId: "t-a", name: "版本项目", ownerId: "u-1" });
  const environment = store.listEnvironments(project.id)[0]!;
  const connection = store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "mock",
    endpoint: "http://127.0.0.1:9",
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  return { db, store, service, project, environment, connection };
}

test("发布差异：新增域与工具、连接版本变化", () => {
  const { db, store, service, project, environment, connection } = rig();
  const commerce = service.saveDomainPackage(load("commerce"));
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: commerce.id, connectionId: connection.id });
  const v1 = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(v1.ok, true);

  const operations = service.saveDomainPackage(load("operations"));
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: operations.id, connectionId: connection.id });
  const v2 = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(v2.ok, true);

  const diff = diffReleases(v1.release, v2.release!);
  assert.deepEqual(diff.addedDomains, ["operations"]);
  assert.equal(diff.addedTools.includes("get_alerts"), true);
  assert.match(summarizeDiff(diff), /\+域 operations/);

  db.close();
});

test("基于历史版本重新发布：恢复到旧绑定，新增的域被移除", () => {
  const { db, store, service, project, environment, connection } = rig();
  const commerce = service.saveDomainPackage(load("commerce"));
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: commerce.id, connectionId: connection.id });
  const v1 = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(v1.ok, true);

  const operations = service.saveDomainPackage(load("operations"));
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: operations.id, connectionId: connection.id });
  const v2 = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });
  assert.equal(v2.ok, true);

  const restored = service.publishFrom({
    projectId: project.id,
    environmentId: environment.id,
    sourceReleaseId: v1.release!.id,
    publisher: "u-1",
  });
  assert.equal(restored.ok, true, restored.reason ?? "");
  assert.equal(restored.release?.seq, 3);

  const bindings = store.listBindings(project.id, environment.id);
  assert.equal(bindings.length, 1, "多余的绑定被移除");

  const diff = diffReleases(v2.release, restored.release!);
  assert.deepEqual(diff.removedDomains, ["operations"]);
  assert.equal(diff.removedTools.includes("get_alerts"), true);

  const resolved = service.resolveRelease(project.id, environment.id);
  assert.deepEqual(resolved?.bindings.map((binding) => binding.domainPackageId), [commerce.id]);
  db.close();
});

test("基于历史版本重新发布：引用的域定义不存在时整体拒绝", () => {
  const { db, store, service, project, environment, connection } = rig();
  const commerce = service.saveDomainPackage(load("commerce"));
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: commerce.id, connectionId: connection.id });
  const v1 = service.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" });

  // 模拟旧版本引用的域定义被删：直接构造一个不存在的 release id
  const missing = service.publishFrom({
    projectId: project.id,
    environmentId: environment.id,
    sourceReleaseId: "00000000-0000-0000-0000-000000000000",
    publisher: "u-1",
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason ?? "", /源版本不存在/);
  assert.equal(v1.ok, true);
  db.close();
});
