/**
 * 管理端服务：服务端渲染 + 表单 POST + 303 重定向 + 账号会话。
 *
 * 首次启动没有账号时只允许注册一次（该账号成为平台管理员）；此后只能登录。
 * 会话 Cookie 是 HttpOnly + SameSite=Lax，库里只存 token 的 SHA-256。
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { loadEnvFile } from "../../src/config/env.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";
import {
  AccountStore,
  registrationProblems,
  verifyPassword,
  type Account,
} from "../../src/auth/accounts.ts";
import {
  SESSION_COOKIE,
  SessionStore,
  clearSessionCookie,
  readCookie,
  sessionCookie,
} from "../../src/auth/sessions.ts";
import { InvalidDomainPackage, ProjectService } from "../../src/projects/service.ts";
import { importOpenApiText } from "../../src/import/openapi.ts";
import { CredentialKeyMissing, CredentialStore, credentialKeyFromEnv } from "../../src/credentials/store.ts";
import { RunStore } from "../../src/projects/runs.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { executeCall, prepareCall } from "../../src/execution/gate.ts";
import { EventLog, redact } from "../../src/execution/events.ts";
import {
  renderAccounts,
  renderAuth,
  renderError,
  renderOverview,
  renderProject,
  type PageShell,
  type ProjectPageData,
} from "./render.ts";

loadEnvFile();

const ROOT = join(import.meta.dirname, "..", "..");
const PACKAGES_DIR = join(ROOT, "examples", "domain-packages");
const STYLE = readFileSync(join(import.meta.dirname, "style.css"), "utf8");
const TENANT = process.env["CONTROL_PLANE_TENANT"] ?? "t-a";

export interface Console {
  server: Server;
  db: ReturnType<typeof openDatabase>;
  store: ProjectStore;
  service: ProjectService;
  accounts: AccountStore;
  sessions: SessionStore;
  runs: RunStore;
  credentials: CredentialStore;
}

function sendHtml(res: ServerResponse, status: number, html: string, cookie?: string): void {
  const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
  if (cookie) headers["set-cookie"] = cookie;
  res.writeHead(status, headers);
  res.end(html);
}

function redirect(res: ServerResponse, location: string, cookie?: string): void {
  const headers: Record<string, string> = { location };
  if (cookie) headers["set-cookie"] = cookie;
  res.writeHead(303, headers);
  res.end();
}

async function readForm(req: AsyncIterable<Buffer>): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error("body too large");
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function safeNext(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  return value;
}

const ROLE_LABEL: Record<Account["role"], string> = {
  owner: "平台管理员",
  admin: "管理员",
  member: "成员",
};

export function createConsole(options: { dbFile?: string; credentialKey?: Buffer } = {}): Console {
  const db = openDatabase(options.dbFile ?? ":memory:");
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const accounts = new AccountStore(db);
  const sessions = new SessionStore(db);
  const runs = new RunStore(db);
  const credentials = new CredentialStore(db, options.credentialKey ?? credentialKeyFromEnv());
  sessions.cleanup();

  const importOptions = readdirSync(PACKAGES_DIR).filter((name) => name.endsWith(".json"));

  const shell = (account: Account, selectedId: string | null, breadcrumb: string, notice: string | null): PageShell => ({
    projects: store.listProjects(TENANT),
    selectedId,
    breadcrumb,
    notice,
    account: {
      username: account.username,
      displayName: account.displayName,
      role: ROLE_LABEL[account.role],
      platformRole: account.role,
    },
  });

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const notice = url.searchParams.get("msg");

      if (url.pathname === "/style.css") {
        res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "max-age=300" });
        res.end(STYLE);
        return;
      }

      const token = readCookie(req.headers.cookie, SESSION_COOKIE);
      const session = token ? sessions.resolve(token) : null;
      const current = session ? accounts.get(session.accountId) : null;

      try {
        // ── 首次初始化：只在没有任何账号时开放 ──
        if (url.pathname === "/setup") {
          if (accounts.count() > 0) {
            redirect(res, "/login");
            return;
          }
          if (req.method === "GET") {
            sendHtml(res, 200, renderAuth({ mode: "setup", error: null }));
            return;
          }
          const form = await readForm(req);
          const input = {
            username: (form.get("username") ?? "").trim(),
            displayName: (form.get("display_name") ?? "").trim(),
            password: form.get("password") ?? "",
            confirm: form.get("confirm") ?? "",
          };
          const problems = registrationProblems(input);
          if (accounts.findByUsername(input.username)) problems.push("该账号已存在");
          if (problems.length > 0) {
            sendHtml(res, 400, renderAuth({ mode: "setup", error: problems.join("；"), username: input.username, displayName: input.displayName }));
            return;
          }
          const created = accounts.create({ ...input, role: "owner" });
          redirect(res, "/", sessionCookie(sessions.create(created.id)));
          return;
        }

        if (url.pathname === "/login") {
          if (accounts.count() === 0) {
            redirect(res, "/setup");
            return;
          }
          const next = safeNext(url.searchParams.get("next"));
          if (req.method === "GET") {
            sendHtml(res, 200, renderAuth({ mode: "login", error: null, next }));
            return;
          }
          const form = await readForm(req);
          const username = (form.get("username") ?? "").trim();
          const password = form.get("password") ?? "";
          const found = accounts.findByUsername(username);
          if (!found || !verifyPassword(password, found.passwordHash)) {
            // 不区分「账号不存在」与「口令错误」。
            sendHtml(res, 401, renderAuth({ mode: "login", error: "账号或口令不正确", username, next }));
            return;
          }
          redirect(res, safeNext(form.get("next")), sessionCookie(sessions.create(found.id)));
          return;
        }

        if (url.pathname === "/logout" && req.method === "POST") {
          sessions.destroy(token ?? "");
          redirect(res, "/login", clearSessionCookie());
          return;
        }

        // ── 其余页面都要求登录 ──
        if (!current) {
          if (accounts.count() === 0) {
            redirect(res, "/setup");
            return;
          }
          redirect(res, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
          return;
        }

        if (url.pathname === "/accounts") {
          if (current.role === "member") {
            sendHtml(res, 403, renderError(shell(current, null, "成员", null), 403, "只有管理员可以管理账号"));
            return;
          }
          if (req.method === "GET") {
            sendHtml(res, 200, renderAccounts({ ...shell(current, null, "成员", notice), accounts: accounts.list(), error: null }));
            return;
          }
          const form = await readForm(req);
          const input = {
            username: (form.get("username") ?? "").trim(),
            displayName: (form.get("display_name") ?? "").trim(),
            password: form.get("password") ?? "",
            confirm: form.get("password") ?? "",
          };
          const problems = registrationProblems(input);
          if (accounts.findByUsername(input.username)) problems.push("该账号已存在");
          if (problems.length > 0) {
            sendHtml(res, 400, renderAccounts({ ...shell(current, null, "成员", null), accounts: accounts.list(), error: problems.join("；") }));
            return;
          }
          const role = form.get("role") === "admin" ? "admin" : "member";
          accounts.create({ username: input.username, displayName: input.displayName, password: input.password, role });
          redirect(res, "/accounts?msg=" + encodeURIComponent(`已创建账号 ${input.username}`));
          return;
        }

        if (url.pathname === "/" && req.method === "GET") {
          sendHtml(
            res,
            200,
            renderOverview({ ...shell(current, null, "项目管理", notice), showNewForm: url.searchParams.get("new") === "1" }),
          );
          return;
        }

        if (url.pathname === "/projects" && req.method === "POST") {
          const form = await readForm(req);
          const name = (form.get("name") ?? "").trim();
          if (!name) {
            redirect(res, "/?new=1&msg=" + encodeURIComponent("项目名称不能为空"));
            return;
          }
          const project = store.createProject({ tenantId: TENANT, name, ownerId: current.id });
          redirect(res, `/projects/${project.id}`);
          return;
        }

        const detail = /^\/projects\/([^/]+)$/.exec(url.pathname);
        if (detail && req.method === "GET") {
          const project = store.getProject(TENANT, detail[1] as string);
          if (!project) {
            sendHtml(res, 404, renderError(shell(current, null, "项目管理", null), 404, "项目不存在或不在当前租户范围"));
            return;
          }
          const environment = store.listEnvironments(project.id)[0];
          if (!environment) {
            sendHtml(res, 500, renderError(shell(current, project.id, project.name, null), 500, "项目缺少环境"));
            return;
          }
          const requested = url.searchParams.get("tab");
          const tab: ProjectPageData["tab"] =
            requested === "tools" || requested === "checks" || requested === "releases" ? requested : "connections";
          sendHtml(
            res,
            200,
            renderProject({
              ...shell(current, project.id, `项目管理 / ${project.name}`, notice),
              project,
              environment,
              tab,
              connections: store.listConnections(project.id, environment.id),
              bindings: store.listBindings(project.id, environment.id),
              packages: store.listDomainPackages(),
              releases: store.listReleases(project.id, environment.id),
              reports: service.validateDraft(project.id, environment.id),
              importOptions,
              runs: runs.list(project.id),
              selectedRun: (() => {
                const id = url.searchParams.get("run");
                const run = id ? runs.get(id) : null;
                return run && run.projectId === project.id ? run : null;
              })(),
              trialTools: listTrialTools(service, store, project.id, environment.id),
              credentials: credentials.list(project.id),
            }),
          );
          return;
        }

        const action = /^\/projects\/([^/]+)\/(connections|domains|domains\/openapi|bind|publish|republish|pause|trial|credentials)$/.exec(url.pathname);
        if (action && req.method === "POST") {
          const projectId = action[1] as string;
          const kind = action[2] as "connections" | "domains" | "domains/openapi" | "bind" | "publish" | "republish" | "pause" | "trial" | "credentials";
          const project = store.getProject(TENANT, projectId);
          if (!project) {
            sendHtml(res, 404, renderError(shell(current, null, "项目管理", null), 404, "项目不存在"));
            return;
          }
          const role = store.memberRole(project.id, current.id);
          if (role !== "owner" && role !== "admin") {
            sendHtml(res, 403, renderError(shell(current, project.id, project.name, null), 403, "当前身份没有管理该项目的权限"));
            return;
          }
          const environment = store.listEnvironments(project.id)[0];
          if (!environment) throw new Error("项目缺少环境");
          const form = await readForm(req);
          const back = (tab: string, msg: string) =>
            redirect(res, `/projects/${project.id}?tab=${tab}&msg=${encodeURIComponent(msg)}`);

          if (kind === "credentials") {
            const name = (form.get("name") ?? "").trim();
            const secret = form.get("secret") ?? "";
            if (!name) {
              back("connections", "凭据名称不能为空");
              return;
            }
            try {
              credentials.create({ projectId: project.id, name, secret });
              back("connections", `已保存凭据 ${name}`);
            } catch (error) {
              back("connections", error instanceof CredentialKeyMissing ? error.message : String(error));
            }
            return;
          }

          if (kind === "connections") {
            const endpoint = (form.get("endpoint") ?? "").trim();
            const identityMode = (form.get("identity_mode") ?? "user_passthrough") as "user_passthrough" | "shared_credential" | "none";
            const credentialId = (form.get("credential_id") ?? "").trim();
            let parsed: URL | null = null;
            try {
              parsed = new URL(endpoint);
            } catch {
              parsed = null;
            }
            if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
              back("connections", "服务地址必须是 http(s) 地址");
              return;
            }
            let credentialVersion = 0;
            if (identityMode === "shared_credential") {
              const credential = credentialId ? credentials.get(project.id, credentialId) : null;
              if (!credential) {
                back("connections", "共享凭据模式必须选择一个凭据");
                return;
              }
              credentialVersion = credential.version;
            }
            store.addConnection({
              projectId: project.id,
              environmentId: environment.id,
              externalProject: (form.get("external_project") ?? "").trim(),
              endpoint,
              identityMode,
              credentialRef: identityMode === "shared_credential" ? credentialId : null,
              credentialVersion,
            });
            back("connections", "已添加连接");
            return;
          }

          if (kind === "domains/openapi") {
            const text = (form.get("spec") ?? "").trim();
            if (!text) {
              back("tools", "请先粘贴 OpenAPI JSON");
              return;
            }
            try {
              const imported = importOpenApiText(text);
              const saved = service.saveDomainPackage(imported.pkg);
              const pending = imported.problems.length > 0 ? `；待补充：${imported.problems.slice(0, 3).join("；")}` : "";
              back("tools", `已从 OpenAPI 导入 ${saved.domainId}@${saved.version}${pending}`);
            } catch (error) {
              back("tools", error instanceof InvalidDomainPackage ? error.problems.slice(0, 4).join("；") : error instanceof Error ? error.message : String(error));
            }
            return;
          }

          if (kind === "domains") {
            const file = (form.get("package") ?? "").trim();
            if (!importOptions.includes(file)) {
              back("tools", "未知的配置包");
              return;
            }
            const pkg = JSON.parse(readFileSync(join(PACKAGES_DIR, file), "utf8")) as DomainPackage;
            try {
              const saved = service.saveDomainPackage(pkg);
              back("tools", `已导入 ${saved.domainId}@${saved.version}`);
            } catch (error) {
              back("tools", error instanceof InvalidDomainPackage ? error.problems.join("；") : String(error));
            }
            return;
          }

          if (kind === "bind") {
            const domainPackageId = (form.get("domain_package_id") ?? "").trim();
            const connectionId = (form.get("connection_id") ?? "").trim();
            if (!domainPackageId || !connectionId) {
              back("tools", "需要选择域版本与连接");
              return;
            }
            store.bindDomain({ projectId: project.id, environmentId: environment.id, domainPackageId, connectionId });
            back("tools", "已绑定，需要校验并发布");
            return;
          }

          if (kind === "republish") {
            const source = (form.get("source_release_id") ?? "").trim();
            if (!source) {
              back("releases", "需要选择要基于的历史版本");
              return;
            }
            const published = service.publishFrom({
              projectId: project.id,
              environmentId: environment.id,
              sourceReleaseId: source,
              publisher: current.id,
            });
            if (published.ok) back("releases", `已基于 v${published.release?.seq ?? "?"} 重新发布`);
            else back("releases", published.reason ?? "重新发布失败");
            return;
          }

          if (kind === "publish") {
            const result = service.publish({ projectId: project.id, environmentId: environment.id, publisher: current.id });
            if (result.ok) {
              back("releases", `已发布 v${result.release?.seq}，目录哈希 ${result.release?.catalogHash.slice(0, 12)}…`);
            } else {
              const failure = result.reports.flatMap((report) => report.checks).find((check) => !check.ok);
              back("checks", result.reason ? `${result.reason}：${failure?.detail ?? ""}` : (failure?.detail ?? "发布失败"));
            }
            return;
          }

          if (kind === "trial") {
            const toolId = (form.get("tool_id") ?? "").trim();
            const available = listTrialTools(service, store, project.id, environment.id);
            if (!available.some((tool) => tool.id === toolId)) {
              back("checks", "该工具不在已发布且已启用的只读能力里");
              return;
            }
            let args: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(form.get("args") || "{}") as unknown;
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
              args = parsed as Record<string, unknown>;
            } catch {
              back("checks", "参数必须是 JSON 对象");
              return;
            }

            const events = new EventLog();
            const deps = { store, service, events };
            const caller = { tenantId: TENANT, userId: current.id, roles: [current.role] };
            const started = Date.now();
            const decision = prepareCall(deps, caller, { projectId: project.id, environmentId: environment.id, toolId, args });
            const record = decision.ok
              ? await (async () => {
                  const result = await executeCall(deps, caller, decision.call);
                  return runs.insert({
                    projectId: project.id,
                    environmentId: environment.id,
                    accountId: current.id,
                    toolId,
                    bindingId: decision.call.bindingId,
                    ok: result.ok,
                    stage: result.ok ? null : result.stage,
                    code: result.ok ? null : result.code,
                    status: result.ok ? result.status : null,
                    durationMs: Date.now() - started,
                    request: redact({ tool: toolId, args }) as Record<string, unknown>,
                    result: redact(result.ok ? { status: result.status, body: result.body } : { detail: result.detail }) as Record<string, unknown>,
                  });
                })()
              : runs.insert({
                  projectId: project.id,
                  environmentId: environment.id,
                  accountId: current.id,
                  toolId,
                  bindingId: null,
                  ok: false,
                  stage: decision.stage,
                  code: decision.code,
                  status: null,
                  durationMs: Date.now() - started,
                  request: redact({ tool: toolId, args }) as Record<string, unknown>,
                  result: redact({ detail: decision.detail }) as Record<string, unknown>,
                });

            redirect(res, `/projects/${project.id}?tab=checks&run=${record.id}`);
            return;
          }

          if (kind === "pause") {
            service.pause(project.id, environment.id);
            back("releases", "已暂停，新调用被阻止；重新启用需要绑定仍在发布快照内");
            return;
          }
        }

        sendHtml(res, 404, renderError(shell(current, null, "项目管理", null), 404, "页面不存在"));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendHtml(res, 500, renderError(shell(current ?? { id: "", username: "", displayName: "", role: "member", createdAt: "" }, null, "项目管理", null), 500, message));
      }
    })();
  });

  return { server, db, store, service, accounts, sessions, runs, credentials };
}

function listTrialTools(
  service: ProjectService,
  store: ProjectStore,
  projectId: string,
  environmentId: string,
): Array<{ id: string; domainId: string; bindingId: string; effect: string }> {
  const resolved = service.resolveRelease(projectId, environmentId);
  if (!resolved) return [];
  const tools: Array<{ id: string; domainId: string; bindingId: string; effect: string }> = [];
  for (const binding of resolved.bindings) {
    const record = store.getDomainPackage(binding.domainPackageId);
    if (!record) continue;
    const pkg = record.payload as unknown as DomainPackage;
    for (const tool of pkg.tools) {
      if (tool.effect !== "read") continue;
      tools.push({ id: tool.id, domainId: pkg.domain_id, bindingId: binding.id, effect: tool.effect });
    }
  }
  return tools;
}

export async function start(port = Number(process.env["CONTROL_PLANE_CONSOLE_PORT"] ?? 4100)): Promise<{ server: Server; port: number }> {
  const dbFile = process.env["CONTROL_PLANE_DB"];
  const app = createConsole(dbFile ? { dbFile } : {});
  await new Promise<void>((resolve) => app.server.listen(port, "127.0.0.1", resolve));
  const address = app.server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  process.stdout.write(`project console  http://127.0.0.1:${actual}\n`);
  process.stdout.write(
    dbFile
      ? `数据库：${dbFile}（导入并发布的域，用户端下一轮即可用，不需要重启）\n`
      : "数据库：内存库（只在本进程内有效；与用户端共用请用 CONTROL_PLANE_DB 指向同一个文件）\n",
  );
  return { server: app.server, port: actual };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await start();
}
