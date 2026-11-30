import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createConsole } from "../../apps/project-console/server.ts";

let server: Server;
let base = "";
let app: ReturnType<typeof createConsole>;

before(async () => {
  app = createConsole();
  server = app.server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function form(
  path: string,
  fields: Record<string, string>,
  cookie = "",
): Promise<{ status: number; location: string | null; html: string; setCookie: string | null }> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (cookie) headers["cookie"] = cookie;
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, location: response.headers.get("location"), html: await response.text(), setCookie: response.headers.get("set-cookie") };
}

async function visit(path: string, cookie = ""): Promise<{ status: number; location: string | null; html: string }> {
  const headers: Record<string, string> = {};
  if (cookie) headers["cookie"] = cookie;
  const response = await fetch(`${base}${path}`, { headers, redirect: "manual" });
  return { status: response.status, location: response.headers.get("location"), html: await response.text() };
}

const PASSWORD = "password123";

test("首次启动：没有账号时访问任何页面都去初始化", async () => {
  const root = await visit("/");
  assert.equal(root.status, 303);
  assert.equal(root.location, "/setup");

  const setup = await visit("/setup");
  assert.equal(setup.status, 200);
  assert.match(setup.html, /初始化管理员账号/);
  assert.match(setup.html, /确认口令/);

  const login = await visit("/login");
  assert.equal(login.status, 303);
  assert.equal(login.location, "/setup");
});

test("注册校验：弱口令与不一致的口令被拒", async () => {
  const weak = await form("/setup", { username: "admin", display_name: "管理员", password: "short", confirm: "short" });
  assert.equal(weak.status, 400);
  assert.match(weak.html, /口令至少 8 个字符/);

  const mismatch = await form("/setup", { username: "admin", display_name: "管理员", password: PASSWORD, confirm: "otherwise" });
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.html, /两次输入的口令不一致/);

  const badName = await form("/setup", { username: "1admin", display_name: "管理员", password: PASSWORD, confirm: PASSWORD });
  assert.equal(badName.status, 400);
  assert.match(badName.html, /账号需以字母开头/);
});

test("首次注册成功后自动登录，账号成为平台管理员", async () => {
  const created = await form("/setup", { username: "admin", display_name: "管理员", password: PASSWORD, confirm: PASSWORD });
  assert.equal(created.status, 303);
  assert.equal(created.location, "/");
  assert.match(created.setCookie ?? "", /grouper_session=/);
  assert.match(created.setCookie ?? "", /HttpOnly/);
  assert.match(created.setCookie ?? "", /SameSite=Lax/);

  const cookie = (created.setCookie ?? "").split(";")[0] as string;
  const home = await visit("/", cookie);
  assert.equal(home.status, 200);
  assert.match(home.html, /管理员/);
  assert.match(home.html, /平台管理员/);

  const account = app.accounts.findByUsername("admin");
  assert.equal(account?.role, "owner");
});

test("会话只存哈希：数据库里没有原始 token", async () => {
  const created = await form("/login", { username: "admin", password: PASSWORD });
  const raw = (created.setCookie ?? "").split(";")[0]?.split("=")[1] ?? "";
  const token = decodeURIComponent(raw);
  assert.ok(token.length > 20);

  const rows = app.db.prepare("select id from sessions").all() as Array<Record<string, unknown>>;
  const ids = rows.map((row) => String(row["id"]));
  assert.equal(ids.includes(token), false, "库里不应出现原始 token");
  assert.equal(ids.length, 2, "两次登录各一个会话");
});

test("初始化只开放一次：之后 /setup 跳到登录，注册被关闭", async () => {
  const setup = await visit("/setup");
  assert.equal(setup.status, 303);
  assert.equal(setup.location, "/login");

  const again = await form("/setup", { username: "second", display_name: "第二个人", password: PASSWORD, confirm: PASSWORD });
  assert.equal(again.status, 303);
  assert.equal(again.location, "/login");
  assert.equal(app.accounts.findByUsername("second"), null);
});

test("未登录访问受保护页面会被带回登录页，并保留目标地址", async () => {
  const root = await visit("/");
  assert.equal(root.status, 303);
  assert.match(root.location ?? "", /^\/login\?next=/);

  const login = await visit(root.location ?? "/login");
  assert.equal(login.status, 200);
  assert.match(login.html, /登录/);
  assert.match(login.html, /name="next"/);
});

test("登录：口令错误不区分原因，成功后可访问", async () => {
  const wrong = await form("/login", { username: "admin", password: "wrong-password" });
  assert.equal(wrong.status, 401);
  assert.match(wrong.html, /账号或口令不正确/);

  const unknown = await form("/login", { username: "nobody", password: PASSWORD });
  assert.equal(unknown.status, 401);
  assert.match(unknown.html, /账号或口令不正确/);

  const ok = await form("/login", { username: "admin", password: PASSWORD, next: "/projects" });
  assert.equal(ok.status, 303);
  assert.equal(ok.location, "/projects");
  const cookie = (ok.setCookie ?? "").split(";")[0] as string;
  const home = await visit("/", cookie);
  assert.equal(home.status, 200);
});

test("开放重定向被拦：next 只能是站内路径", async () => {
  const evil = await form("/login", { username: "admin", password: PASSWORD, next: "//evil.example/steal" });
  assert.equal(evil.status, 303);
  assert.equal(evil.location, "/");
});

test("登出后会话失效", async () => {
  const login = await form("/login", { username: "admin", password: PASSWORD });
  const cookie = (login.setCookie ?? "").split(";")[0] as string;
  assert.equal((await visit("/", cookie)).status, 200);

  const out = await form("/logout", {}, cookie);
  assert.equal(out.status, 303);
  assert.equal(out.location, "/login");
  assert.match(out.setCookie ?? "", /Max-Age=0/);

  const after = await visit("/", cookie);
  assert.equal(after.status, 303);
  assert.match(after.location ?? "", /^\/login/);
});

test("成员管理：管理员可以创建账号，普通成员不能", async () => {
  const login = await form("/login", { username: "admin", password: PASSWORD });
  const adminCookie = (login.setCookie ?? "").split(";")[0] as string;

  const page = await visit("/accounts", adminCookie);
  assert.equal(page.status, 200);
  assert.match(page.html, /添加账号/);
  assert.match(page.html, /admin/);

  const created = await form("/accounts", {
    username: "zhang",
    display_name: "张老师",
    password: PASSWORD,
    role: "member",
  }, adminCookie);
  assert.equal(created.status, 303);

  const zhang = app.accounts.findByUsername("zhang");
  assert.equal(zhang?.role, "member");

  // 新账号可以登录
  const zhangLogin = await form("/login", { username: "zhang", password: PASSWORD });
  assert.equal(zhangLogin.status, 303);
  const zhangCookie = (zhangLogin.setCookie ?? "").split(";")[0] as string;
  assert.equal((await visit("/", zhangCookie)).status, 200);

  // 成员不能进成员管理
  const forbidden = await visit("/accounts", zhangCookie);
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.html, /只有管理员可以管理账号/);

  // 成员也不能创建账号
  const denied = await form("/accounts", { username: "x", display_name: "x", password: PASSWORD }, zhangCookie);
  assert.equal(denied.status, 403);
});
