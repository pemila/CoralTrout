/**
 * 极小的 JSON-over-HTTP 服务器。只做本仓库 mock 后端与测试需要的事：
 * 路由参数、JSON 请求体、统一错误体、请求体大小上限。
 *
 * 不引入框架，是为了让「调用闸门与业务提交点」不被框架中间件掩盖。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface RequestContext {
  req: IncomingMessage;
  url: URL;
  params: Record<string, string>;
  body: unknown;
}

export interface Reply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** 故障注入用：已经销毁连接，不要再写响应 */
  skipResponse?: boolean;
}

export type Handler = (ctx: RequestContext) => Reply | Promise<Reply>;

export interface Route {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** 形如 /orders/:order_id */
  pattern: string;
  handler: Handler;
}

const MAX_BODY = 64 * 1024;

function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("/").filter(Boolean);
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i += 1) {
    const seg = p[i] as string;
    const got = s[i] as string;
    if (seg.startsWith(":")) {
      params[seg.slice(1)] = decodeURIComponent(got);
    } else if (seg !== got) {
      return null;
    }
  }
  return params;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.method === "GET" || req.method === "DELETE") return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(buf);
  }
  if (size === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("invalid json");
  }
}

function send(res: ServerResponse, reply: Reply): void {
  if (reply.skipResponse) return;
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8", ...reply.headers };
  res.writeHead(reply.status, headers);
  if (reply.body === undefined) {
    res.end();
    return;
  }
  res.end(JSON.stringify(reply.body));
}

export function jsonServer(routes: Route[]): Server {
  return createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      try {
        for (const route of routes) {
          if (route.method !== req.method) continue;
          const params = match(route.pattern, url.pathname);
          if (!params) continue;
          const body = await readBody(req);
          send(res, await route.handler({ req, url, params, body }));
          return;
        }
        send(res, { status: 404, body: { error: "no_route", message: `${req.method} ${url.pathname}` } });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = message === "body too large" ? 413 : message === "invalid json" ? 400 : 500;
        send(res, { status, body: { error: "request_error", message } });
      }
    })();
  });
}

export async function listen(server: Server, port: number): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address === "object" && address) return address.port;
  throw new Error("listen failed");
}
