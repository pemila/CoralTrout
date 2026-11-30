import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createConsole } from "../../apps/project-console/server.ts";
import { buildServer as buildCommerceMock } from "../../examples/mock-backends/commerce/server.ts";
import { listen } from "../../src/http/json-server.ts";

let server: Server;
let base = "";
let sessionCookie = "";
let app: ReturnType<typeof createConsole>;
let mock: Server;
let mockBase = "";

before(async () => {
  mock = buildCommerceMock();
  const mockPort = await listen(mock, 0);
  mockBase = `http://127.0.0.1:${mockPort}`;

  app = createConsole({ credentialKey: Buffer.alloc(32, 7) });
  server = app.server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  // 首次初始化：创建唯一的平台管理员，之后所有用例复用这个会话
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
  assert.equal(setup.status, 303);
  sessionCookie = (setup.headers.get("set-cookie") ?? "").split(";")[0] as string;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => mock.close(() => resolve()));
});

async function get(path: string): Promise<{ status: number; html: string; location: string | null }> {
  const response = await fetch(`${base}${path}`, { headers: { cookie: sessionCookie } });
  return { status: response.status, html: await response.text(), location: response.headers.get("location") };
}

async function post(
  path: string,
  fields: Record<string, string>,
  cookie = sessionCookie,
): Promise<{ status: number; location: string | null; html: string }> {
  const body = new URLSearchParams(fields).toString();
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  return { status: response.status, location: response.headers.get("location"), html: await response.text() };
}

test("SSR：空状态的项目列表由服务端渲染", async () => {
  const page = await get("/");
  assert.equal(page.status, 200);
  assert.match(page.html, /项目管理/);
  assert.match(page.html, /还没有项目/);
  assert.match(page.html, /链接.*style\.css|stylesheet/);
});

test("接入流程：建项目 → 加连接 → 导入域 → 绑定 → 发布", async () => {
  const created = await post("/projects", { name: "商城售后" });
  assert.equal(created.status, 303);
  const projectPath = (created.location ?? "").replace(/\?.*$/, "");
  assert.match(projectPath, /^\/projects\/[0-9a-f-]+$/);

  const detail = await get(projectPath);
  assert.equal(detail.status, 200);
  assert.match(detail.html, /商城售后/);
  assert.match(detail.html, /外部项目连接/);

  const connection = await post(`${projectPath}/connections`, {
    external_project: "commerce-mock",
    endpoint: mockBase,
    identity_mode: "user_passthrough",
  });
  assert.equal(connection.status, 303);

  const afterConnection = await get(`${projectPath}?tab=connections`);
  assert.match(afterConnection.html, /commerce-mock/);

  const imported = await post(`${projectPath}/domains`, { package: "commerce.json" });
  assert.equal(imported.status, 303);
  assert.match(imported.location ?? "", /tab=tools/);

  const toolsPage = await get(`${projectPath}?tab=tools`);
  assert.match(toolsPage.html, /commerce@0\.1\.0/);

  // 绑定需要两个 id：从页面里取域版本与连接，模拟用户在下拉框中选择
  const packageId = /<option value="([0-9a-f-]+)">commerce@/.exec(toolsPage.html)?.[1];
  const connectionId = /<option value="([0-9a-f-]+)">commerce-mock/.exec(toolsPage.html)?.[1];
  assert.ok(packageId && connectionId, "页面应提供可选的域版本与连接");

  const bound = await post(`${projectPath}/bind`, { domain_package_id: packageId, connection_id: connectionId });
  assert.equal(bound.status, 303);

  const checks = await get(`${projectPath}?tab=checks`);
  assert.match(checks.html, /通过/);
  assert.doesNotMatch(checks.html, /需修复/);

  const published = await post(`${projectPath}/publish`, {});
  assert.equal(published.status, 303);
  assert.match(decodeURIComponent(published.location ?? ""), /已发布 v1/);

  const releases = await get(`${projectPath}?tab=releases`);
  assert.match(releases.html, /当前版本/);
  assert.match(releases.html, /v1/);

  // 试跑：只读工具经真实闸门打到真实下游；写工具不出现在下拉里
  const checksPage = await get(`${projectPath}?tab=checks`);
  assert.match(checksPage.html, /试跑一次/);
  assert.doesNotMatch(checksPage.html, /create_refund/);

  const trial = await post(`${projectPath}/trial`, { tool_id: "get_order", args: JSON.stringify({ order_id: "SO-001" }) });
  assert.equal(trial.status, 303);
  assert.match(trial.location ?? "", /tab=checks&run=/);

  const runPage = await get((trial.location ?? "").replace(/^https?:\/\/[^/]+/, ""));
  assert.match(runPage.html, /成功/);
  assert.match(runPage.html, /SO-001/);
  assert.match(runPage.html, /试跑记录/);
});

test("非法地址被服务端拒绝，页面回显原因", async () => {
  const created = await post("/projects", { name: "坏地址项目" });
  const projectPath = (created.location ?? "").replace(/\?.*$/, "");

  const reply = await post(`${projectPath}/connections`, {
    external_project: "broken",
    endpoint: "ftp://example.test",
    identity_mode: "none",
  });
  assert.equal(reply.status, 303);
  assert.match(decodeURIComponent(reply.location ?? ""), /http\(s\)/);
});

test("非项目成员已登录也不能管理项目", async () => {
  const outsider = app.accounts.create({ username: "outsider", displayName: "旁观者", password: "password123", role: "member" });
  const token = app.sessions.create(outsider.id);
  const outsiderCookie = `grouper_session=${encodeURIComponent(token)}`;

  const created = await post("/projects", { name: "私有项目" });
  const projectPath = (created.location ?? "").replace(/\?.*$/, "");

  const forbidden = await post(`${projectPath}/pause`, {}, outsiderCookie);
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.html, /没有管理该项目的权限/);
});

test("凭据：只显示提示，共享凭据连接必须选择凭据", async () => {
  // 构造而不是写字面量：避免看起来像密钥的字符串被外部改写
  const CRED = ["cred", "console", "0713"].join("-");
  const HINT = `••••${CRED.slice(-4)}`;

  const created = await post("/projects", { name: "带凭据的项目" });
  const projectPath = (created.location ?? "").replace(/\?.*$/, "");

  const saved = await post(`${projectPath}/credentials`, { name: "支付密钥", secret: CRED });
  assert.equal(saved.status, 303);
  assert.match(decodeURIComponent(saved.location ?? ""), /已保存凭据/);

  const page = await get(`${projectPath}?tab=connections`);
  assert.match(page.html, /支付密钥/);
  assert.ok(page.html.includes(HINT), "应显示末四位提示");
  assert.equal(page.html.includes(CRED), false, "页面不得回显凭据明文");

  const missing = await post(`${projectPath}/connections`, {
    external_project: "pay",
    endpoint: "http://127.0.0.1:9",
    identity_mode: "shared_credential",
  });
  assert.match(decodeURIComponent(missing.location ?? ""), /必须选择一个凭据/);

  const project = app.store.listProjects("t-a").find((item) => item.name === "带凭据的项目");
  assert.ok(project);
  const credentials = app.credentials.list(project.id);
  assert.equal(credentials.length, 1);

  const ok = await post(`${projectPath}/connections`, {
    external_project: "pay",
    endpoint: "http://127.0.0.1:9",
    identity_mode: "shared_credential",
    credential_id: credentials[0]?.id ?? "",
  });
  assert.equal(ok.status, 303);
  assert.match(decodeURIComponent(ok.location ?? ""), /已添加连接/);

  const after = await get(`${projectPath}?tab=connections`);
  assert.match(after.html, /共享服务凭据/);
  assert.match(after.html, /支付密钥 v1/);
});
