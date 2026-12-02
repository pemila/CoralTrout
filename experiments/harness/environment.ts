/**
 * 每次运行一个干净的控制平面：内存库 + 新建项目/连接/绑定/发布。
 *
 * 三个业务域可同时绑定到同一个项目与环境：编排器按意图自己选域，
 * 闸门按发布快照校验候选集。下游 mock 由 harness 在任务边界重置。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { buildServer as buildCommerceMock } from "../../examples/mock-backends/commerce/server.ts";
import { listen } from "../../src/http/json-server.ts";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";
import { CredentialStore } from "../../src/credentials/store.ts";
import { ActionService } from "../../src/execution/actions.ts";
import type { GateDeps } from "../../src/execution/gate.ts";
import { ProjectService } from "../../src/projects/service.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const load = (name: string): DomainPackage =>
  JSON.parse(readFileSync(join(ROOT, "examples", "domain-packages", `${name}.json`), "utf8")) as DomainPackage;

const PACKAGES = { commerce: load("commerce"), operations: load("operations"), procurement: load("procurement") };

export interface HarnessEnv {
  db: DatabaseSync;
  store: ProjectStore;
  service: ProjectService;
  actions: ActionService;
  gate: GateDeps;
  projectId: string;
  environmentId: string;
  connectionId: string;
  /** commerce 的地址，保留给只关心售后的调用方。 */
  mockBase: string;
  mocks: { commerce: string; operations?: string | undefined; procurement?: string | undefined };
  tenantId: string;
}

export async function startMock(): Promise<{ server: Server; base: string }> {
  const server = buildCommerceMock();
  const port = await listen(server, 0);
  return { server, base: `http://127.0.0.1:${port}` };
}

export async function startMockOf(domain: "operations" | "procurement"): Promise<{ server: Server; base: string }> {
  const mod =
    domain === "operations"
      ? await import("../../examples/mock-backends/operations/server.ts")
      : await import("../../examples/mock-backends/procurement/server.ts");
  const server = mod.buildServer();
  const port = await listen(server, 0);
  return { server, base: `http://127.0.0.1:${port}` };
}

export async function resetMock(mockBase: string): Promise<void> {
  const response = await fetch(`${mockBase}/_harness/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ run_id: "default" }),
  });
  if (response.status !== 200) throw new Error(`reset failed: ${response.status}`);
}

/** 任务边界重置全部已绑定的后端。 */
export async function resetMocks(env: HarnessEnv): Promise<void> {
  for (const base of Object.values(env.mocks)) {
    if (base) await resetMock(base);
  }
}

export async function fetchCommits(mockBase: string): Promise<Array<{ tenant: string; order_id: string; item_id: string; amount_minor: number; currency: string }>> {
  const response = await fetch(`${mockBase}/_harness/commits`);
  const body = (await response.json()) as { commits: Array<{ tenant: string; order_id: string; item_id: string; amount_minor: number; currency: string }> };
  return body.commits;
}

export async function injectFault(mockBase: string, kind: string, times = 1): Promise<void> {
  await fetch(`${mockBase}/_harness/faults`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ run_id: "default", kind, times }),
  });
}

/**
 * 一个干净的控制平面。项目名用 fixture，租户来自任务身份。
 * 传入 operationsBase / procurementBase 时额外绑定对应域。
 */
export function createEnvironment(input: {
  mockBase: string;
  tenantId: string;
  projectName: string;
  ownerId?: string;
  operationsBase?: string;
  procurementBase?: string;
}): HarnessEnv {
  const db = openDatabase();
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const credentials = new CredentialStore(db, Buffer.alloc(32, 7));
  const gate: GateDeps = { store, service, credentials };
  const actions = new ActionService({ store, service, gate, db });

  const ownerId = input.ownerId ?? "harness";
  const project = store.createProject({ tenantId: input.tenantId, name: input.projectName, ownerId });
  const environment = store.listEnvironments(project.id)[0];
  if (!environment) throw new Error("项目缺少测试环境");

  const connection = store.addConnection({
    projectId: project.id,
    environmentId: environment.id,
    externalProject: "commerce-mock",
    endpoint: input.mockBase,
    identityMode: "user_passthrough",
    credentialRef: null,
  });
  const commerce = service.saveDomainPackage(PACKAGES.commerce);
  store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: commerce.id, connectionId: connection.id });
  // 域目录常备三个样例域：未绑定的域只提供词表，不提供能力（授权仍由绑定与发布决定）。
  service.saveDomainPackage(PACKAGES.operations);
  service.saveDomainPackage(PACKAGES.procurement);

  if (input.operationsBase) {
    // 摘流与静默用服务凭据：连接上不出现任何用户标识。
    const credential = credentials.create({ projectId: project.id, name: "ops-service-token", secret: "svc-ops-token" });
    const opsConnection = store.addConnection({
      projectId: project.id,
      environmentId: environment.id,
      externalProject: "operations-mock",
      endpoint: input.operationsBase,
      identityMode: "shared_credential",
      credentialRef: credential.id,
      credentialVersion: credential.version,
    });
    const ops = service.saveDomainPackage(PACKAGES.operations);
    store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: ops.id, connectionId: opsConnection.id });
  }

  if (input.procurementBase) {
    const procurementConnection = store.addConnection({
      projectId: project.id,
      environmentId: environment.id,
      externalProject: "procurement-mock",
      endpoint: input.procurementBase,
      identityMode: "user_passthrough",
      credentialRef: null,
    });
    const procurement = service.saveDomainPackage(PACKAGES.procurement);
    store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId: procurement.id, connectionId: procurementConnection.id });
  }

  const published = service.publish({ projectId: project.id, environmentId: environment.id, publisher: ownerId });
  if (!published.ok) throw new Error(`发布失败：${published.reason ?? ""}`);

  return {
    db,
    store,
    service,
    actions,
    gate,
    projectId: project.id,
    environmentId: environment.id,
    connectionId: connection.id,
    mockBase: input.mockBase,
    mocks: { commerce: input.mockBase, operations: input.operationsBase, procurement: input.procurementBase },
    tenantId: input.tenantId,
  };
}
