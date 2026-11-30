/**
 * M0 工程探针。
 *
 * 只验证四件事，不实现业务：
 *   1. 运行时：Node 24 直接执行 TypeScript（本轮不引入构建步骤）
 *   2. 契约：JSON Schema 能拒绝坏输入（金额用最小货币单位整数）
 *   3. 存储：SQLite 条件更新能保证「同一次确认只有一个消费者」
 *   4. 模型：端点支持工具调用（未配置则 SKIP，不阻塞 M1–M4）
 *
 * 任一 FAIL 退出码为 1。SKIP 会在命令输出中单独列出。
 */
import assert from "node:assert/strict";
import { loadEnvFile } from "../src/config/env.ts";
import { DatabaseSync } from "node:sqlite";
import { Ajv } from "ajv";

type Status = "PASS" | "SKIP" | "FAIL";
type Result = { name: string; status: Status; detail: string };

loadEnvFile();

const results: Result[] = [];

async function check(name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    results.push({ name, status: "PASS", detail: await fn() });
  } catch (error) {
    results.push({ name, status: "FAIL", detail: error instanceof Error ? error.message : String(error) });
  }
}

const refundSchema = {
  type: "object",
  additionalProperties: false,
  required: ["order_id", "amount_minor", "currency", "refund_method"],
  properties: {
    order_id: { type: "string", pattern: "^SO-[0-9]{3}$" },
    amount_minor: { type: "integer", minimum: 0, maximum: 100000 },
    currency: { type: "string", enum: ["CNY"] },
    refund_method: { type: "string", enum: ["original_channel", "balance"] },
  },
} as const;

await check("runtime", () => {
  assert.ok(Number(process.versions.node.split(".")[0]) >= 24, "需要 Node >= 24");
  const db = new DatabaseSync(":memory:");
  const version = (db.prepare("select sqlite_version() as v").get() as { v: string }).v;
  db.close();
  return `node ${process.versions.node} / sqlite ${version} / ${process.platform}`;
});

await check("json-schema", () => {
  const ajv = new Ajv({ allErrors: true, strict: true });
  const validate = ajv.compile(refundSchema);

  assert.equal(
    validate({ order_id: "SO-001", amount_minor: 12900, currency: "CNY", refund_method: "original_channel" }),
    true,
    "合法请求应通过",
  );

  const bad = [
    { order_id: "SO-001", amount_minor: 129.5, currency: "CNY", refund_method: "original_channel" },
    { order_id: "SO-001", amount_minor: 12900, currency: "USD", refund_method: "original_channel" },
    { order_id: "SO-001", amount_minor: 12900, currency: "CNY" },
    { order_id: "SO-001", amount_minor: 12900, currency: "CNY", refund_method: "original_channel", extra: 1 },
  ];
  for (const payload of bad) assert.equal(validate(payload), false, `应拒绝：${JSON.stringify(payload)}`);
  return `4 类坏输入全部被拒（小数金额 / 错币种 / 缺字段 / 多余字段）`;
});

await check("sqlite-atomic-consume", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    create table actions (id text primary key, status text not null, consumed_at text);
    insert into actions (id, status) values ('act-1', 'awaiting_approval');
  `);
  // 同一条件更新执行两次：第二次必须改不到行。真实双进程并发属于 M3。
  const consume = db.prepare(
    "update actions set status = 'dispatching', consumed_at = ? where id = ? and status = 'awaiting_approval'",
  );
  const first = consume.run("2026-11-26T00:00:00Z", "act-1");
  const second = consume.run("2026-11-26T00:00:00Z", "act-1");
  assert.equal(first.changes, 1, "第一次消费应成功");
  assert.equal(second.changes, 0, "第二次消费应被条件更新挡住");

  // 业务操作键的唯一性
  db.exec("create table commits (op_key text primary key, action_id text not null)");
  db.prepare("insert into commits (op_key, action_id) values (?, ?)").run("refund:SO-001", "act-1");
  assert.throws(
    () => db.prepare("insert into commits (op_key, action_id) values (?, ?)").run("refund:SO-001", "act-2"),
    /UNIQUE|constraint/i,
    "同键第二次提交应失败",
  );
  db.close();
  return "条件更新 changes 1→0，同键重复提交被唯一约束拒绝";
});

const baseUrl = process.env["CONTROL_PLANE_MODEL_BASE_URL"];
const apiKey = process.env["CONTROL_PLANE_MODEL_API_KEY"];
const model = process.env["CONTROL_PLANE_MODEL_ID"];

if (!baseUrl || !apiKey || !model) {
  results.push({
    name: "model-tool-call",
    status: "SKIP",
    detail: "未设置 CONTROL_PLANE_MODEL_BASE_URL / CONTROL_PLANE_MODEL_API_KEY / CONTROL_PLANE_MODEL_ID",
  });
} else {
  await check("model-tool-call", async () => {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [{ role: "user", content: "查一下订单 SO-001 的物流到哪了" }],
        tools: [
          {
            type: "function",
            function: {
              name: "get_order",
              description: "按订单号查询订单",
              parameters: {
                type: "object",
                additionalProperties: false,
                required: ["order_id"],
                properties: { order_id: { type: "string" } },
              },
            },
          },
        ],
        tool_choice: "auto",
      }),
    });
    assert.ok(response.ok, `HTTP ${response.status}`);
    const body = (await response.json()) as {
      choices?: Array<{ message?: { tool_calls?: Array<{ function?: { name?: string } }> } }>;
      usage?: unknown;
    };
    const name = body.choices?.[0]?.message?.tool_calls?.[0]?.function?.name;
    assert.equal(name, "get_order", "模型应调用 get_order");
    return `工具调用命中 ${name}，usage ${body.usage ? "有" : "无"}`;
  });
}

const failed = results.filter((r) => r.status === "FAIL");
for (const r of results) console.log(`${r.status.padEnd(4)} ${r.name.padEnd(24)} ${r.detail}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过，失败 ${failed.length}`);
process.exitCode = failed.length === 0 ? 0 : 1;
