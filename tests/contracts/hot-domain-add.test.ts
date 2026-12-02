import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";
import { ProjectService } from "../../src/projects/service.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { authorizedCandidates, domainHintsFromStore } from "../../src/routing/catalog.ts";

/**
 * 新增业务域不需要重启：控制平面没有域包缓存，每轮都从数据库读。
 * 这里用两个连接模拟「管理端进程」与「用户端进程」共用同一个 SQLite 文件。
 */
const booking = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "examples", "domain-packages", "booking.json"), "utf8"),
) as DomainPackage;

test("管理端写入新域后，用户端连接立即看到能力与词表，无需重启", () => {
  const dir = mkdtempSync(join(tmpdir(), "grouper-hot-domain-"));
  const file = join(dir, "control.db");

  // 用户端进程：先启动，此时还没有这个域
  const agentDb = openDatabase(file);
  const agentStore = new ProjectStore(agentDb);
  const agentService = new ProjectService(agentStore);
  const project = agentStore.createProject({ tenantId: "t-a", name: "会议", ownerId: "u-1" });
  const environment = agentStore.listEnvironments(project.id)[0]!;
  assert.deepEqual(authorizedCandidates({ store: agentStore, service: agentService, tenantId: "t-a", userId: "u-1" }), []);

  // 管理端进程：另一个连接，导入 → 绑定 → 发布
  const consoleDb = openDatabase(file);
  const consoleStore = new ProjectStore(consoleDb);
  const consoleService = new ProjectService(consoleStore);
  const connection = consoleStore.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "booking-mock",
    endpoint: "http://127.0.0.1:4104",
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const saved = consoleService.saveDomainPackage({ ...booking, domain_id: "booking-hot-demo", version: "0.1.0" });
  consoleStore.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: saved.id, connectionId: connection.id });
  assert.equal(consoleService.publish({ projectId: project.id, environmentId: environment.id, publisher: "u-1" }).ok, true);

  // 用户端不重启：同一个连接、同一个服务实例，下一次请求就能看到
  const candidates = authorizedCandidates({ store: agentStore, service: agentService, tenantId: "t-a", userId: "u-1" });
  assert.deepEqual(candidates.map((candidate) => candidate.toolId).sort(), booking.tools.map((tool) => tool.id).sort());
  const hint = domainHintsFromStore(agentStore).find((item) => item.domainId === "booking-hot-demo");
  assert.deepEqual(hint?.keywords?.length ? true : false, true);

  consoleDb.close();
  agentDb.close();
});
