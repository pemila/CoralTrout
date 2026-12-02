import { createServer, type Server } from "node:http";

export interface FakeReply {
  status?: number;
  message?: {
    content?: string | null;
    tool_calls?: Array<{ id?: string; function: { name: string; arguments: string } }>;
  };
  usage?: { prompt_tokens: number; completion_tokens: number };
}

export interface FakeRoute {
  /** 命中这条路由的请求走它自己的回复队列；都不命中时走默认队列 */
  when: (request: Record<string, unknown>) => boolean;
  replies: FakeReply[];
}

export interface FakeModelOptions {
  routes?: FakeRoute[];
  /** true 时先武装：第一个请求会被挂起，直到 release() */
  hold?: boolean;
}

export interface FakeModel {
  server: Server;
  base: string;
  requests: Array<Record<string, unknown>>;
  /** 武装下一次请求：它会停在模型调用里，等 release() */
  holdNext(): void;
  /** 等到至少有一个请求被挂起 */
  parked(): Promise<void>;
  /** 放行所有被挂起的请求 */
  release(): void;
  close(): Promise<void>;
}

function isFunctionTool(tool: unknown): boolean {
  if (!tool || typeof tool !== "object" || !("type" in tool) || tool.type !== "function" || !("function" in tool)) {
    return false;
  }
  const definition = tool.function;
  return Boolean(definition && typeof definition === "object" && "name" in definition && typeof definition.name === "string");
}

/** 一个最小的 Chat Completions 端点，校验工具形状并按队列返回回复。 */
export async function startFakeModel(replies: FakeReply[], options: FakeModelOptions = {}): Promise<FakeModel> {
  const requests: Array<Record<string, unknown>> = [];
  const queue = [...replies];
  const routes = (options.routes ?? []).map((route) => ({ when: route.when, replies: [...route.replies] }));

  let armed = options.hold === true;
  const gates: Array<() => void> = [];
  const parkWaiters: Array<() => void> = [];

  function hold(): Promise<void> {
    return new Promise<void>((resolve) => {
      gates.push(resolve);
      for (const waiter of parkWaiters.splice(0)) waiter();
    });
  }

  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      try {
        requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>);
      } catch {
        requests.push({});
      }
      const request = requests.at(-1) ?? {};
      const tools = request["tools"];
      if (tools !== undefined && (!Array.isArray(tools) || !tools.every(isFunctionTool))) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid Chat Completions function tools" } }));
        return;
      }

      if (armed) {
        armed = false;
        await hold();
      }

      const route = routes.find((candidate) => candidate.when(request));
      const reply = (route ? route.replies.shift() : queue.shift()) ?? { message: { content: "完成" } };
      const status = reply.status ?? 200;
      if (status >= 400) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "fake model error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: reply.message ?? { content: "完成" }, finish_reason: "stop" }],
          usage: reply.usage ?? { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    base: `http://127.0.0.1:${port}/v1`,
    requests,
    holdNext: () => {
      armed = true;
    },
    parked: () =>
      new Promise<void>((resolve) => {
        if (gates.length > 0) resolve();
        else parkWaiters.push(resolve);
      }),
    release: () => {
      for (const gate of gates.splice(0)) gate();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
