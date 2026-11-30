/**
 * 运维与采购经**页面**接入：建项目、加连接（含共享凭据）、导入域、绑定、发布、试跑。
 * 这里不预置任何绑定——每个域都走用户在管理面点出来的那条路。
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createConsole } from "../../apps/project-console/server.ts";
import { listen } from "../../src/http/json-server.ts";
import { buildServer as buildOpsMock } from "../../examples/mock-backends/operations/server.ts";
import { buildServer as buildProcurementMock } from "../../examples/mock-backends/procurement/server.ts";

let consoleServer: Server;
let base = "";
let cookie = "";
let opsMock: Server;
let opsBase = "";
let procMock: Server;
let procBase = "";

before(async () => {
  opsMock = buildOpsMock();
  opsBase = `http://127.0.0.1:${await listen(opsMock, 0)}`;
  procMock = buildProcurementMock();
  procBase = `http://127.0.0.1:${await listen(procMock, 0)}`;

  const app = createConsole({ credentialKey: Buffer.alloc(32, 9) });
  consoleServer = app.server;
  await new Promise<void>((resolve) => consoleServer.listen(0, "127.0.0.1", resolve));
  const address = consoleServer.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const setup = await fetch(`${base}/setup`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      username: "admin",
      display_name: "管理员",
      password: "password123",
      confirm: "password123",
    }).toString(),
  });
  cookie = (setup.headers.get("set-cookie") ?? "").split(";")[0] as string;
});

after(async () => {
  await new Promise<void>((resolve) => consoleServer.close(() => resolve()));
  await new Promise<void>((resolve) => opsMock.close(() => resolve()));
  await new Promise<void>((resolve) => procMock.close(() => resolve()));
});

async function get(path: string): Promise<string> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  assert.equal(response.status, 200, `${path} 应可访问`);
  return response.text();
}

async function post(path: string, fields: Record<string, string>): Promise<{ status: number; location: string }> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, location: response.headers.get("location") ?? "" };
}

function pathOf(location: string): string {
  return location.replace(/^https?:\/\/[^/]+/, "");
}

function optionId(html: string, label: string): string {
  // 下拉选项由渲染层决定顺序，这里只按可见文本取 id
  for (const match of html.matchAll(/<option value="([0-9a-f-]+)">([^<]*)<\/option>/g)) {
    if (match[2]?.includes(label)) return match[1] as string;
  }
  throw new Error(`页面没有提供 ${label} 的选项`);
}

test("运维域：共享凭据连接 → 导入 → 绑定 → 发布 → 试跑查告警", async () => {
  const created = await post("/projects", { name: "运维值班" });
  const projectPath = (created.location ?? "").split("?")[0]!;

  const savedCredential = await post(`${projectPath}/credentials`, { name: "运维服务令牌", secret: "svc-ops-console" });
  assert.equal(savedCredential.status, 303);

  const connection = await post(`${projectPath}/connections`, {
    external_project: "ops-mock",
    endpoint: opsBase,
    identity_mode: "shared_credential",
    credential_id: optionId(await get(`${projectPath}?tab=connections`), "运维服务令牌"),
  });
  assert.equal(connection.status, 303);

  const imported = await post(`${projectPath}/domains`, { package: "operations.json" });
  assert.equal(imported.status, 303);

  const tools = await get(`${projectPath}?tab=tools`);
  assert.match(tools, /operations@0\.1\.0/);
  const bound = await post(`${projectPath}/bind`, {
    domain_package_id: optionId(tools, "operations@"),
    connection_id: optionId(tools, "ops-mock"),
  });
  assert.equal(bound.status, 303);

  const checks = await get(`${projectPath}?tab=checks`);
  assert.doesNotMatch(checks, /需修复/);

  const published = await post(`${projectPath}/publish`, {});
  assert.match(decodeURIComponent(published.location), /已发布 v1/);

  const trial = await post(`${projectPath}/trial`, { tool_id: "get_alerts", args: JSON.stringify({ service: "checkout-api" }) });
  assert.match(trial.location, /tab=checks&run=/);
  const runPage = await get(pathOf(trial.location));
  assert.match(runPage, /成功/);
  assert.match(runPage, /checkout-api/);
});

test("采购域：同一项目追加连接与域，发布 v2 后试跑材料核验", async () => {
  const created = await post("/projects", { name: "报销审核" });
  const projectPath = (created.location ?? "").split("?")[0]!;

  const connection = await post(`${projectPath}/connections`, {
    external_project: "procurement-mock",
    endpoint: procBase,
    identity_mode: "user_passthrough",
  });
  assert.equal(connection.status, 303);

  const imported = await post(`${projectPath}/domains`, { package: "procurement.json" });
  assert.equal(imported.status, 303);

  const tools = await get(`${projectPath}?tab=tools`);
  assert.match(tools, /procurement@0\.1\.0/);
  const bound = await post(`${projectPath}/bind`, {
    domain_package_id: optionId(tools, "procurement@"),
    connection_id: optionId(tools, "procurement-mock"),
  });
  assert.equal(bound.status, 303);

  const published = await post(`${projectPath}/publish`, {});
  assert.match(decodeURIComponent(published.location), /已发布 v1/);

  const trial = await post(`${projectPath}/trial`, { tool_id: "check_materials", args: JSON.stringify({ request_id: "R-77" }) });
  const runPage = await get(pathOf(trial.location));
  assert.match(runPage, /成功/);
  assert.match(runPage, /R-77/);

  // 第二个域绑定后重新发布，版本递增
  const opsImported = await post(`${projectPath}/domains`, { package: "operations.json" });
  assert.equal(opsImported.status, 303);
  await post(`${projectPath}/credentials`, { name: "运维令牌", secret: "svc-ops-console" });
  const credentialId = optionId(await get(`${projectPath}?tab=connections`), "运维令牌");
  const opsConnection = await post(`${projectPath}/connections`, {
    external_project: "ops-mock",
    endpoint: opsBase,
    identity_mode: "shared_credential",
    credential_id: credentialId,
  });
  assert.equal(opsConnection.status, 303);

  const toolsPage = await get(`${projectPath}?tab=tools`);
  await post(`${projectPath}/bind`, {
    domain_package_id: optionId(toolsPage, "operations@"),
    connection_id: optionId(toolsPage, "ops-mock"),
  });
  const again = await post(`${projectPath}/publish`, {});
  assert.match(decodeURIComponent(again.location), /已发布 v2/);
});

test("发布记录：显示相对上一版的差异，并支持基于历史版本发布", async () => {
  const created = await post("/projects", { name: "版本对比项目" });
  const projectPath = (created.location ?? "").split("?")[0]!;

  const connection = await post(`${projectPath}/connections`, {
    external_project: "commerce-mock",
    endpoint: opsBase,
    identity_mode: "user_passthrough",
  });
  assert.equal(connection.status, 303);

  await post(`${projectPath}/domains`, { package: "commerce.json" });
  let tools = await get(`${projectPath}?tab=tools`);
  await post(`${projectPath}/bind`, {
    domain_package_id: optionId(tools, "commerce@"),
    connection_id: optionId(tools, "commerce-mock"),
  });
  const first = await post(`${projectPath}/publish`, {});
  assert.match(decodeURIComponent(first.location), /已发布 v1/);

  await post(`${projectPath}/credentials`, { name: "运维令牌", secret: "svc-ops" });
  const credentialId = optionId(await get(`${projectPath}?tab=connections`), "运维令牌");
  const opsConnection = await post(`${projectPath}/connections`, {
    external_project: "ops-mock",
    endpoint: opsBase,
    identity_mode: "shared_credential",
    credential_id: credentialId,
  });
  assert.equal(opsConnection.status, 303);

  await post(`${projectPath}/domains`, { package: "operations.json" });
  tools = await get(`${projectPath}?tab=tools`);
  await post(`${projectPath}/bind`, {
    domain_package_id: optionId(tools, "operations@"),
    connection_id: optionId(tools, "ops-mock"),
  });
  const second = await post(`${projectPath}/publish`, {});
  assert.match(decodeURIComponent(second.location), /已发布 v2/);

  const releases = await get(`${projectPath}?tab=releases`);
  assert.match(releases, /相对上一版/);
  assert.match(releases, /\+域 operations/);
  assert.match(releases, /基于此版本发布/);

  const ids = [...releases.matchAll(/name="source_release_id" value="([0-9a-f-]+)"/g)].map((match) => match[1]!);
  assert.equal(ids.length, 2);
  const republished = await post(`${projectPath}/republish`, { source_release_id: ids[1]! });
  assert.match(decodeURIComponent(republished.location), /重新发布/);

  const after = await get(`${projectPath}?tab=releases`);
  assert.match(after, /v3/);
});
