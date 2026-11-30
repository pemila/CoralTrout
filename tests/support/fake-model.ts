import { createServer, type Server } from "node:http";

export interface FakeReply {
  status?: number;
  message?: {
    content?: string | null;
    tool_calls?: Array<{ id?: string; function: { name: string; arguments: string } }>;
  };
  usage?: { prompt_tokens: number; completion_tokens: number };
}

export interface FakeModel {
  server: Server;
  base: string;
  requests: Array<Record<string, unknown>>;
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
export async function startFakeModel(replies: FakeReply[]): Promise<FakeModel> {
  const requests: Array<Record<string, unknown>> = [];
  const queue = [...replies];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>);
      } catch {
        requests.push({});
      }
      const tools = requests.at(-1)?.["tools"];
      if (tools !== undefined && (!Array.isArray(tools) || !tools.every(isFunctionTool))) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid Chat Completions function tools" } }));
        return;
      }
      const reply = queue.shift() ?? { message: { content: "完成" } };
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
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    base: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
