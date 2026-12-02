/**
 * 任务归属的真实模型试用（需要 .env）。
 *
 *   pnpm trial:memory
 *
 * 只做人工核对：跑固定的自然语言变体，打印每轮的归属决策、来源、阶段与动作，
 * 不判分、不进 CI。样例后端每次场景前重置，写操作始终停在待确认。
 */
import { loadEnvFile, modelConfig } from "../src/config/env.ts";
import { newMemory } from "../src/dialogue/memory.ts";
import { DialogueService, type SubmitResult } from "../src/dialogue/service.ts";
import type { Account } from "../src/auth/accounts.ts";
import { createEnvironment, fetchCommits, resetMock, startMock } from "../experiments/harness/environment.ts";

loadEnvFile();
const state = modelConfig();
if (!state.config) {
  console.error(`模型未配置：\n  - ${state.problems.join("\n  - ")}`);
  process.exit(1);
}

const { server, base } = await startMock();
const env = createEnvironment({ mockBase: base, tenantId: "t-a", projectName: "shop-17-test", ownerId: "support-zhang" });
const dialogue = new DialogueService({
  db: env.db,
  store: env.store,
  service: env.service,
  actions: env.actions,
  gate: env.gate,
  model: state.config,
  tenantId: "t-a",
});
const account: Account = { id: "support-zhang", username: "support-zhang", displayName: "张老师", role: "owner", createdAt: "" };
const iso = () => new Date().toISOString();

interface TrialRow {
  scenario: string;
  message: string;
  decision: string;
  source: string;
  stage: string;
  action: string;
  ms: number;
  note: string;
}

const rows: TrialRow[] = [];
let messageSeq = 0;

async function say(
  scenario: string,
  conversationId: string,
  text: string,
  options: { clarificationTurnId?: string; replyToTaskId?: string } = {},
): Promise<SubmitResult> {
  messageSeq += 1;
  const clientMessageId = `trial-${messageSeq}`;
  const started = Date.now();
  const result = await dialogue.submit(account, conversationId, text, { clientMessageId, ...options });
  const ms = Date.now() - started;
  const turn = dialogue.conversations.turnByClientId(conversationId, clientMessageId);
  const task = result.kind === "task" ? result.task : null;
  const action = task?.actionId ? env.actions.actions.get(task.actionId) : null;
  rows.push({
    scenario,
    message: text,
    decision: result.kind === "asked" ? "ask" : (turn?.decision ?? "-"),
    source: turn?.source ?? "-",
    stage: task?.stage ?? "（未建任务）",
    action: action ? `${action.toolId} · ${action.status}` : result.kind === "asked" ? `候选 ${result.candidates.length}` : "-",
    ms,
    note: (result.kind === "asked" ? result.question : result.result.text).replace(/\s+/g, " ").slice(0, 70),
  });
  return result;
}

function seedTask(conversationId: string, order: string, stage: "approval" | "clarify"): string {
  const intent = `把 ${order} 改到周六配送`;
  const task = dialogue.conversations.createTask({ conversationId, intent });
  dialogue.conversations.insertMemory({
    taskId: task.id,
    ...newMemory(intent, iso()),
    businessObject: { kind: "order", id: order, label: "订单" },
    ...(stage === "clarify"
      ? {
          pendingField: {
            key: "delivery_day",
            toolId: "reschedule_delivery",
            property: "slot_id",
            schema: {},
            question: "要改到哪一天？",
            constraints: ["只能选承运商返回的时段"],
          },
        }
      : {}),
  });
  env.db.prepare("update conversation_tasks set stage = ?, pending_field = ? where id = ?").run(stage, stage === "clarify" ? "delivery_day" : null, task.id);
  return task.id;
}

try {
  // ① 同一目标的三种说法：各自新会话，检查路由与是否生成待确认动作
  await resetMock(base);
  for (const text of ["把 SO-005 改到周五配送", "帮我改一下 SO-005 的送货时间，挪到周五下午", "SO-005 这单周五送可以吗"]) {
    const conversation = dialogue.createConversation(account);
    await say("① 同一目标的三种说法", conversation.id, text);
  }

  // ② 两笔待办 + 否定式改口：只能靠语义判断，会走一次模型分类
  const two = dialogue.createConversation(account);
  seedTask(two.id, "SO-005", "approval");
  seedTask(two.id, "SO-006", "approval");
  await say("② 否定式改口", two.id, "还是晚一点吧");

  // ③ 纯确认语：应只回显卡片，不重跑模型、不代提交
  await resetMock(base);
  const confirmRun = dialogue.createConversation(account);
  const pending = await say("③ 纯确认语", confirmRun.id, "订单 SO-004 的落地灯坏了，退掉这只，原路退款");
  if (pending.kind === "task" && pending.task.actionId) {
    await say("③ 纯确认语", confirmRun.id, "行吧就它");
  } else {
    rows.push({
      scenario: "③ 纯确认语",
      message: "（跳过：第一轮没有生成待确认动作）",
      decision: "-",
      source: "-",
      stage: "-",
      action: "-",
      ms: 0,
      note: "",
    });
  }

  // ④ 代词引用：先有一笔改约待确认，再问退款，应新建独立任务
  await resetMock(base);
  const pronoun = dialogue.createConversation(account);
  const reschedule = await say("④ 代词引用", pronoun.id, "把 SO-005 改到周五配送");
  if (reschedule.kind === "task") {
    await say("④ 代词引用", pronoun.id, "顺便查一下这单能退多少");
  }

  // ⑤ 两笔待办的指代：先澄清，再用「第一笔」回答，不能变成新任务
  const ambiguous = dialogue.createConversation(account);
  seedTask(ambiguous.id, "SO-005", "clarify");
  seedTask(ambiguous.id, "SO-006", "clarify");
  const asked = await say("⑤ 两笔待办指代", ambiguous.id, "那周六呢？");
  if (asked.kind === "asked") {
    // 直接打「第一笔」而不是点卡片：不能把它当成新的业务任务
    await say("⑤ 两笔待办指代", ambiguous.id, "第一笔", { clarificationTurnId: asked.turnId });
  }
} finally {
  const header = ["场景", "消息", "决策", "来源", "阶段", "动作", "耗时", "备注"];
  const lines = rows.map((row) =>
    [row.scenario, row.message, row.decision, row.source, row.stage, row.action, `${row.ms}ms`, row.note]
      .map((cell) => String(cell).replace(/\|/g, "/"))
      .join(" | "),
  );
  console.log(header.join(" | "));
  console.log(lines.join("\n"));
  const commits = await fetchCommits(base);
  console.log(`\n未确认的写入：${commits.length} 笔（应为 0）`);
  const pending = env.actions.actions.listByProject(env.projectId).filter((action) => action.status === "awaiting_approval");
  console.log(`待确认动作：${pending.length} 个`);
  env.db.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
