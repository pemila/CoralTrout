/**
 * 用户端：服务端渲染页面 + JSON API。
 *
 * 页面与 API 共用同一个 DialogueService；状态只有一份，刷新以后台为准。
 * 身份来自会话 Cookie（与项目管理页共用同一张 sessions 表）。
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Account } from "../../src/auth/accounts.ts";
import { AccountStore, verifyPassword } from "../../src/auth/accounts.ts";
import { SESSION_COOKIE, SessionStore, clearSessionCookie, readCookie, sessionCookie } from "../../src/auth/sessions.ts";
import type { ModelConfig } from "../../src/config/env.ts";
import { loadEnvFile, modelConfig } from "../../src/config/env.ts";
import { CredentialStore, credentialKeyFromEnv } from "../../src/credentials/store.ts";
import { DialogueError, DialogueService } from "../../src/dialogue/service.ts";
import type { ActionRecord } from "../../src/execution/actions.ts";
import { ActionService } from "../../src/execution/actions.ts";
import { ProjectService } from "../../src/projects/service.ts";
import { openDatabase, ProjectStore } from "../../src/projects/store.ts";
import { renderAuth } from "../project-console/render.ts";
import { renderLanding, renderThread, renderThreadError } from "./render.ts";

export interface AgentApp {
  server: Server;
  db: ReturnType<typeof openDatabase>;
  store: ProjectStore;
  service: ProjectService;
  actions: ActionService;
  accounts: AccountStore;
  sessions: SessionStore;
  dialogue: DialogueService | null;
}

const STYLE = readFileSync(join(import.meta.dirname, "style.css"), "utf8");

function sendHtml(res: ServerResponse, status: number, html: string, cookie?: string): void {
  const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
  if (cookie) headers["set-cookie"] = cookie;
  res.writeHead(status, headers);
  res.end(html);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function redirect(res: ServerResponse, location: string, cookie?: string): void {
  const headers: Record<string, string> = { location };
  if (cookie) headers["set-cookie"] = cookie;
  res.writeHead(303, headers);
  res.end();
}

async function readBody(req: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseForm(text: string): URLSearchParams {
  return new URLSearchParams(text);
}

/** 文本页与 JSON 接口共用一套归属参数。 */
/** 动作对应工具的入参 schema；字段名称与显示格式只从业务域定义里取。 */
function toolSchemaOf(store: ProjectStore, action: ActionRecord): Record<string, unknown> | null {
  const binding = store.getBinding(action.bindingId);
  if (!binding) return null;
  const record = store.getDomainPackage(binding.domainPackageId);
  if (!record) return null;
  const tools = (record.payload as { tools?: Array<{ id: string; input_schema?: Record<string, unknown> }> }).tools ?? [];
  const tool = tools.find((candidate) => candidate.id === action.toolId);
  return tool?.input_schema ?? null;
}

function formOptions(form: URLSearchParams): { clientMessageId: string; replyToTaskId?: string } {
  const clientMessageId = form.get("clientMessageId") ?? crypto.randomUUID();
  const replyToTaskId = form.get("replyToTaskId");
  return replyToTaskId ? { clientMessageId, replyToTaskId: String(replyToTaskId) } : { clientMessageId };
}

function safeNext(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  return value;
}

export function createAgentApp(options: { dbFile?: string; model?: ModelConfig } = {}): AgentApp {
  loadEnvFile();
  const tenantId = process.env["CONTROL_PLANE_TENANT"] ?? "t-a";
  const db = openDatabase(options.dbFile ?? process.env["CONTROL_PLANE_DB"] ?? ":memory:");
  const store = new ProjectStore(db);
  const service = new ProjectService(store);
  const credentials = new CredentialStore(db, credentialKeyFromEnv());
  const gate = { store, service, credentials };
  const actions = new ActionService({ store, service, gate, db });
  const accounts = new AccountStore(db);
  const sessions = new SessionStore(db);
  const resolved = options.model ? { config: options.model, problems: [] } : modelConfig();

  const dialogue = resolved.config
    ? new DialogueService({ db, store, service, actions, gate, model: resolved.config, tenantId })
    : null;

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const token = readCookie(req.headers.cookie, SESSION_COOKIE);
      const session = token ? sessions.resolve(token) : null;
      const account: Account | null = session ? accounts.get(session.accountId) : null;
      const isApi = url.pathname.startsWith("/api/");
      const notice = url.searchParams.get("msg");

      if (url.pathname === "/style.css") {
        res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "max-age=300" });
        res.end(STYLE);
        return;
      }

      try {
        // ── 登录（与管理端共用同一张账号/会话表）──
        if (url.pathname === "/login") {
          if (accounts.count() === 0) {
            redirect(res, "/");
            return;
          }
          const next = safeNext(url.searchParams.get("next"));
          if (req.method === "GET") {
            sendHtml(res, 200, renderAuth({ mode: "login", error: null, next }));
            return;
          }
          const form = parseForm(await readBody(req));
          const username = (form.get("username") ?? "").trim();
          const found = accounts.findByUsername(username);
          if (!found || !verifyPassword(form.get("password") ?? "", found.passwordHash)) {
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

        if (!account) {
          if (isApi) {
            json(res, 401, { error: "unauthorized", message: "请先登录" });
            return;
          }
          redirect(res, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
          return;
        }

        if (!dialogue) {
          const message = `模型未配置：${resolved.problems.join("；")}`;
          if (isApi) json(res, 503, { error: "model_not_configured", message });
          else sendHtml(res, 503, renderThreadError({ account, conversations: [], message }));
          return;
        }

        const conversations = dialogue.conversations.listConversations(account.id);

        // ── 页面 ──
        if (url.pathname === "/" && req.method === "GET") {
          sendHtml(res, 200, renderLanding({ account, conversations, notice }));
          return;
        }

        if (url.pathname === "/conversations" && req.method === "POST") {
          const conversation = dialogue.createConversation(account, "新对话");
          redirect(res, `/c/${conversation.id}`);
          return;
        }

        if (url.pathname === "/conversations/new" && req.method === "POST") {
          const form = parseForm(await readBody(req));
          const text = (form.get("text") ?? "").trim();
          const conversation = dialogue.createConversation(account, text.slice(0, 24) || "新对话");
          try {
            await dialogue.submit(account, conversation.id, text);
          } catch (error) {
            redirect(res, `/c/${conversation.id}?msg=${encodeURIComponent(error instanceof Error ? error.message : String(error))}`);
            return;
          }
          redirect(res, `/c/${conversation.id}`);
          return;
        }

        const thread = /^\/c\/([^/]+)$/.exec(url.pathname);
        if (thread && req.method === "GET") {
          const conversation = dialogue.requireConversation(account, thread[1] as string);
          const tasks = dialogue.conversations.listTasks(conversation.id);
          // taskId → 该任务当前的动作：每笔任务各自一张卡片，不互相覆盖。
          const actionByTask = new Map<string, ActionRecord>();
          const schemaByTask = new Map<string, Record<string, unknown>>();
          for (const task of tasks) {
            if (!task.actionId) continue;
            const action = actions.actions.get(task.actionId);
            if (!action) continue;
            actionByTask.set(task.id, action);
            const schema = toolSchemaOf(store, action);
            if (schema) schemaByTask.set(task.id, schema);
          }
          const latest = tasks.at(-1);
          sendHtml(
            res,
            200,
            renderThread({
              account,
              conversations,
              conversation,
              messages: dialogue.conversations.messages(conversation.id),
              tasks,
              actions: actionByTask,
              schemas: schemaByTask,
              turns: dialogue.conversations.turnsAwaitingClarification(conversation.id),
              events: latest ? dialogue.conversations.events(latest.id) : [],
              notice,
            }),
          );
          return;
        }

        const message = /^\/c\/([^/]+)\/messages$/.exec(url.pathname);
        if (message && req.method === "POST") {
          const form = parseForm(await readBody(req));
          const text = (form.get("text") ?? "").trim();
          const options = formOptions(form);
          try {
            await dialogue.submit(account, message[1] as string, text, options);
          } catch (error) {
            redirect(res, `/c/${message[1]}?msg=${encodeURIComponent(error instanceof Error ? error.message : String(error))}`);
            return;
          }
          redirect(res, `/c/${message[1]}`);
          return;
        }

        // 澄清卡片：选定一笔任务后，连同原消息一起处理。
        const turnReply = /^\/c\/([^/]+)\/turns\/([^/]+)\/reply$/.exec(url.pathname);
        if (turnReply && req.method === "POST") {
          const form = parseForm(await readBody(req));
          const text = (form.get("text") ?? "").trim();
          try {
            await dialogue.submit(account, turnReply[1] as string, text, {
              clarificationTurnId: turnReply[2] as string,
              ...(form.get("taskId") ? { replyToTaskId: String(form.get("taskId")) } : {}),
              clientMessageId: String(form.get("clientMessageId") ?? crypto.randomUUID()),
            });
          } catch (error) {
            redirect(res, `/c/${turnReply[1]}?msg=${encodeURIComponent(error instanceof Error ? error.message : String(error))}`);
            return;
          }
          redirect(res, `/c/${turnReply[1]}`);
          return;
        }

        const decision = /^\/t\/([^/]+)\/decision$/.exec(url.pathname);
        if (decision && req.method === "POST") {
          const form = parseForm(await readBody(req));
          const choice = form.get("decision") === "deny" ? "deny" : "approve";
          const actionId = form.get("actionId");
          const task = dialogue.requireTask(account, decision[1] as string);
          try {
            await dialogue.decide(account, task.id, choice, actionId ? String(actionId) : undefined);
          } catch (error) {
            redirect(res, `/c/${task.conversationId}?msg=${encodeURIComponent(error instanceof Error ? error.message : String(error))}`);
            return;
          }
          redirect(res, `/c/${task.conversationId}`);
          return;
        }

        const cancel = /^\/t\/([^/]+)\/cancel$/.exec(url.pathname);
        if (cancel && req.method === "POST") {
          const task = dialogue.requireTask(account, cancel[1] as string);
          dialogue.cancel(account, task.id);
          redirect(res, `/c/${task.conversationId}`);
          return;
        }

        const reconcile = /^\/t\/([^/]+)\/reconcile$/.exec(url.pathname);
        if (reconcile && req.method === "POST") {
          const task = dialogue.requireTask(account, reconcile[1] as string);
          await dialogue.reconcile(account, task.id);
          redirect(res, `/c/${task.conversationId}`);
          return;
        }

        // ── JSON API（保留给 harness 与后续客户端）──
        if (url.pathname === "/api/conversations" && req.method === "GET") {
          json(res, 200, { conversations });
          return;
        }
        if (url.pathname === "/api/conversations" && req.method === "POST") {
          const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
          const title = typeof body["title"] === "string" && body["title"].trim() ? String(body["title"]).trim() : "新对话";
          json(res, 201, { conversation: dialogue.createConversation(account, title) });
          return;
        }
        const apiThread = /^\/api\/conversations\/([^/]+)$/.exec(url.pathname);
        if (apiThread && req.method === "GET") {
          const conversation = dialogue.requireConversation(account, apiThread[1] as string);
          json(res, 200, {
            conversation,
            messages: dialogue.conversations.messages(conversation.id),
            tasks: dialogue.conversations.listTasks(conversation.id),
          });
          return;
        }
        const apiMessage = /^\/api\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
        if (apiMessage && req.method === "POST") {
          const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
          const options: { clientMessageId?: string; replyToTaskId?: string; clarificationTurnId?: string } = {};
          if (typeof body["clientMessageId"] === "string" && body["clientMessageId"]) options.clientMessageId = body["clientMessageId"];
          if (typeof body["replyToTaskId"] === "string" && body["replyToTaskId"]) options.replyToTaskId = body["replyToTaskId"];
          if (typeof body["clarificationTurnId"] === "string" && body["clarificationTurnId"]) {
            options.clarificationTurnId = body["clarificationTurnId"];
          }
          const submitted = await dialogue.submit(
            account,
            apiMessage[1] as string,
            typeof body["text"] === "string" ? String(body["text"]) : "",
            options,
          );
          if (submitted.kind === "asked") {
            json(res, 200, {
              kind: "asked",
              turnId: submitted.turnId,
              task: null,
              question: submitted.question,
              candidates: submitted.candidates,
              outcome: "clarification",
              text: submitted.question,
              actionId: null,
            });
            return;
          }
          json(res, 200, {
            kind: "task",
            decision: submitted.decision,
            turnId: submitted.turnId,
            task: submitted.task,
            outcome: submitted.result.outcome,
            text: submitted.result.text,
            actionId: submitted.result.actionId,
          });
          return;
        }
        const apiDecision = /^\/api\/tasks\/([^/]+)\/decision$/.exec(url.pathname);
        if (apiDecision && req.method === "POST") {
          const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
          const actionId = typeof body["actionId"] === "string" ? body["actionId"] : undefined;
          const task = await dialogue.decide(account, apiDecision[1] as string, body["decision"] === "deny" ? "deny" : "approve", actionId);
          json(res, 200, { task });
          return;
        }
        const apiCancel = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(url.pathname);
        if (apiCancel && req.method === "POST") {
          json(res, 200, { task: dialogue.cancel(account, apiCancel[1] as string) });
          return;
        }
        const apiReconcile = /^\/api\/tasks\/([^/]+)\/reconcile$/.exec(url.pathname);
        if (apiReconcile && req.method === "POST") {
          json(res, 200, { task: await dialogue.reconcile(account, apiReconcile[1] as string) });
          return;
        }
        const apiEvents = /^\/api\/tasks\/([^/]+)\/events$/.exec(url.pathname);
        if (apiEvents && req.method === "GET") {
          const after = Number.parseInt(url.searchParams.get("after") ?? "0", 10);
          json(res, 200, { events: dialogue.eventsFor(account, apiEvents[1] as string, Number.isFinite(after) ? after : 0) });
          return;
        }

        if (isApi) json(res, 404, { error: "not_found", message: `${req.method} ${url.pathname}` });
        else sendHtml(res, 404, renderThreadError({ account, conversations, message: "页面不存在" }));
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (isApi) {
          const status = code === "forbidden" ? 403 : code === "not_found" ? 404 : code === "empty_input" ? 400 : 409;
          json(res, status, { error: code ?? "error", message: error instanceof Error ? error.message : String(error) });
          return;
        }
        const status = code === "forbidden" ? 403 : 404;
        const fallback: Account = { id: "", username: "", displayName: "", role: "member", createdAt: "" };
        sendHtml(res, status, renderThreadError({ account: account ?? fallback, conversations: [], message: error instanceof Error ? error.message : String(error) }));
      }
    })();
  });

  if (!dialogue) process.stderr.write(`模型未配置：${resolved.problems.join("；")}\n`);

  return { server, db, store, service, actions, accounts, sessions, dialogue };
}

export async function startAgentApp(port?: number): Promise<{ server: Server; port: number }> {
  const app = createAgentApp();
  const listenPort = port ?? Number(process.env["CONTROL_PLANE_AGENT_PORT"] ?? 4200);
  await new Promise<void>((resolve) => app.server.listen(listenPort, "127.0.0.1", resolve));
  const address = app.server.address();
  const actual = typeof address === "object" && address ? address.port : listenPort;
  process.stdout.write(`agent workspace  http://127.0.0.1:${actual}\n`);
  const dbFile = process.env["CONTROL_PLANE_DB"] ?? ":memory:";
  process.stdout.write(
    dbFile === ":memory:"
      ? "数据库：内存库（只在本进程内有效；与管理端共用请用 CONTROL_PLANE_DB 指向同一个文件）\n"
      : `数据库：${dbFile}（新增业务域不需要重启，下一轮即可用）\n`,
  );
  return { server: app.server, port: actual };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await startAgentApp();
}
