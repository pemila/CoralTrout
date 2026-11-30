/**
 * 用户端页面：服务端渲染。
 *
 * 与原型的关系：样式取自 `output/visuals/grouper-agent-workspace.html`（作用域 #grouper-agent-demo），
 * 布局沿用侧栏 + 对话区 + 进度栏；但**状态全部来自服务端**，没有项目选择、没有前端定时器。
 */
import type { Account } from "../../src/auth/accounts.ts";
import type { ActionRecord } from "../../src/execution/actions.ts";
import type { Conversation, Message, Task, TaskEventRecord } from "../../src/dialogue/store.ts";

const esc = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string);

const STAGE_LABEL: Record<Task["stage"], string> = {
  idle: "准备中",
  clarify: "等待补充",
  approval: "等待确认",
  executing: "正在执行",
  unknown: "结果待核对",
  completed: "已完成",
  declined: "已拒绝",
  cancelled: "已取消",
  blocked: "已阻止",
  failed: "执行未完成",
  expired: "已过期",
};

const STAGE_TONE: Partial<Record<Task["stage"], string>> = {
  approval: "wait",
  clarify: "wait",
  unknown: "wait",
  completed: "good",
  blocked: "",
  failed: "",
  declined: "",
  cancelled: "",
  expired: "",
};

const NAMES: Record<string, string> = {
  order_id: "订单",
  item_id: "商品",
  amount_minor: "金额（分）",
  currency: "币种",
  refund_method: "退款方式",
  expected_order_version: "订单版本",
  quote_id: "报价单",
  service: "服务",
  node_id: "节点",
  request_id: "申请单",
  op_key: "业务操作键",
};

function sidebar(account: Account, conversations: Conversation[], currentId: string | null): string {
  const items = conversations
    .map(
      (conversation) =>
        `<a class="ga-session" href="/c/${esc(conversation.id)}"${conversation.id === currentId ? ' aria-current="page"' : ""}><span>${esc(conversation.title)}<small>${esc(conversation.updatedAt.slice(11, 19))}</small></span></a>`,
    )
    .join("");

  return `<aside class="ga-sidebar" aria-label="对话导航">
    <div class="ga-brand"><span class="ga-mark" aria-hidden="true">东</span>东星斑</div>
    <div class="ga-space">你的业务助手<span>直接说出需要处理的事情</span></div>
    <form method="post" action="/conversations"><button class="ga-button ga-new" type="submit">新建对话</button></form>
    <div class="ga-nav-label">最近对话</div>
    <nav aria-label="历史对话">${items || '<p class="ga-nav-label">还没有对话</p>'}</nav>
    <div class="ga-sidebar-foot"><span class="ga-dot"></span>${esc(account.displayName)} · <form method="post" action="/logout" style="display:inline"><button class="ga-button quiet" type="submit">退出</button></form></div>
  </aside>`;
}

function page(input: { account: Account; conversations: Conversation[]; currentId: string | null; title: string; body: string; notice?: string | null }): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(input.title)} · 东星斑</title>
<link rel="stylesheet" href="/style.css">
<style>body{margin:0;padding:24px;background:light-dark(#f3f4f7,#0e1218)}#grouper-agent-demo{max-width:1180px;margin:0 auto}.ga-message-text a{color:var(--ga-accent)}.ga-muted{color:var(--ga-muted)}.ga-form-inline{display:flex;gap:8px;align-items:center;margin:0}.ga-field{margin:14px 0}.ga-field label{display:block;font-size:12px;color:var(--ga-muted);margin-bottom:6px}.ga-field textarea{width:100%;border:1px solid var(--ga-line);border-radius:8px;padding:10px;background:var(--ga-bg);font:inherit}.ga-events{list-style:none;margin:0;padding:0;display:grid;gap:8px;font-size:11px}.ga-events li{display:flex;gap:8px;color:var(--ga-muted)}.ga-events code{color:var(--ga-fg)}</style>
</head>
<body>
<div id="grouper-agent-demo">
  <div class="ga-shell">
    ${sidebar(input.account, input.conversations, input.currentId)}
    <div class="ga-workarea">
      <header class="ga-topbar"><span>与东星斑对话</span><span class="ga-pill blue">服务端状态</span></header>
      ${input.notice ? `<div class="ga-notice" role="status">${esc(input.notice)}</div>` : ""}
      ${input.body}
    </div>
  </div>
</div>
</body>
</html>`;
}

export function renderLanding(input: { account: Account; conversations: Conversation[]; notice?: string | null }): string {
  return page({
    ...input,
    currentId: null,
    title: "对话",
    notice: input.notice ?? null,
    body: `<div class="ga-workbody"><main class="ga-chat">
      <section class="ga-messages">
        <div class="ga-message"><div class="ga-message-copy"><div class="ga-message-name">东星斑</div>
        <div class="ga-message-text">直接描述你要处理的事情，例如「查订单 SO-001 的物流」「把这一单的杯子退掉」。
涉及多个项目时我会先问你是哪个店铺，写操作会先给你确认卡片，确认后才会提交。</div></div></div>
      </section>
      <div class="ga-composer-area"><form class="ga-composer" method="post" action="/conversations/new"><textarea name="text" rows="2" maxlength="1000" placeholder="描述你希望完成的任务…" required></textarea>
      <div class="ga-composer-bottom"><span id="ga-input-hint">描述目标即可，需要时我会向你确认</span><button class="ga-send" type="submit" aria-label="发送"><span aria-hidden="true">↑</span></button></div></form>
      <div class="ga-composer-note">确认前不会产生任何写入。</div></div>
    </main></div>`,
  });
}

function formatAmount(params: Record<string, unknown>): string | null {
  const amount = params["amount_minor"];
  if (typeof amount !== "number") return null;
  const currency = typeof params["currency"] === "string" ? params["currency"] : "";
  return currency === "CNY" ? `¥${(amount / 100).toFixed(2)}` : `${amount} ${currency}`;
}

function actionCard(task: Task, action: ActionRecord): string {
  const entries = Object.entries(action.params).filter(([key]) => key !== "currency");
  const fields = entries
    .map(([key, value]) => {
      const label = NAMES[key] ?? key;
      const text = key === "amount_minor" ? formatAmount(action.params) ?? String(value) : typeof value === "object" ? JSON.stringify(value) : String(value);
      return `<div class="ga-definition"><dt>${esc(label)}</dt><dd>${esc(text)}</dd></div>`;
    })
    .join("");

  const buttons =
    action.status === "awaiting_approval"
      ? `<form class="ga-form-inline" method="post" action="/t/${esc(task.id)}/decision">
           <input type="hidden" name="decision" value="approve">
           <button class="ga-button primary" type="submit">确认执行</button>
         </form>
         <form class="ga-form-inline" method="post" action="/t/${esc(task.id)}/decision">
           <input type="hidden" name="decision" value="deny">
           <button class="ga-button" type="submit">拒绝</button>
         </form>
         <form class="ga-form-inline" method="post" action="/t/${esc(task.id)}/cancel"><button class="ga-button quiet" type="submit">取消任务</button></form>`
      : task.stage === "unknown"
        ? `<form class="ga-form-inline" method="post" action="/t/${esc(task.id)}/reconcile"><button class="ga-button primary" type="submit">核对原操作</button></form>`
        : "";

  return `<div class="ga-action-card">
    <div class="ga-action-head"><div class="ga-action-head-title">${esc(action.toolId)}</div><span class="ga-pill ${action.status === "awaiting_approval" ? "wait" : "good"}">${esc(action.status)}</span></div>
    <div class="ga-action-fields">${fields}</div>
    <div class="ga-action-bottom">${buttons}</div>
    <div class="ga-action-note">确认后才会提交；拒绝或取消不会产生任何写入。</div>
  </div>`;
}

function taskSteps(task: Task): string {
  const steps = [
    { label: "理解需求", done: true },
    { label: "匹配能力", done: task.stage !== "idle" },
    { label: "确认与执行", done: ["completed"].includes(task.stage), active: ["approval", "executing", "unknown"].includes(task.stage) },
    { label: "给出结果", done: task.stage === "completed" },
  ];
  return `<ol class="ga-steps">${steps
    .map(
      (step) =>
        `<li class="ga-step${step.done ? " done" : ""}${step.active ? " active" : ""}"><span class="ga-step-marker">${step.done ? "✓" : step.active ? "·" : ""}</span>${esc(step.label)}</li>`,
    )
    .join("")}</ol>`;
}

export function renderThread(input: {
  account: Account;
  conversations: Conversation[];
  conversation: Conversation;
  messages: Message[];
  tasks: Task[];
  actions: Map<string, ActionRecord>;
  events: TaskEventRecord[];
  notice?: string | null;
}): string {
  const latestTask = input.tasks.at(-1) ?? null;
  const pendingAction = latestTask?.actionId ? input.actions.get(latestTask.actionId) : null;

  const messages = input.messages
    .map((message) => {
      const isUser = message.role === "user";
      return `<div class="ga-message${isUser ? " user" : ""}">
        <div class="ga-message-copy">
          <div class="ga-message-name">${isUser ? "你" : "东星斑"}</div>
          <div class="ga-message-text">${esc(message.content)}</div>
          ${!isUser && latestTask && message.taskId === latestTask.id && pendingAction ? actionCard(latestTask, pendingAction) : ""}
        </div>
      </div>`;
    })
    .join("");

  const inspector = `<aside class="ga-inspector" aria-label="任务进度">
    <div class="ga-detail-section"><strong>当前任务</strong>
      ${latestTask ? `<p class="ga-muted">${esc(STAGE_LABEL[latestTask.stage])}</p>${taskSteps(latestTask)}` : '<p class="ga-muted">还没有任务</p>'}
    </div>
    <div class="ga-detail-section"><strong>事件</strong>
      <ul class="ga-events">${input.events
        .slice(-12)
        .map((event) => `<li><code>#${event.seq}</code><span>${esc(event.type)}</span><span class="ga-muted">${esc(event.at.slice(11, 19))}</span></li>`)
        .join("")}</ul>
    </div>
  </aside>`;

  return page({
    account: input.account,
    conversations: input.conversations,
    currentId: input.conversation.id,
    title: input.conversation.title,
    notice: input.notice ?? null,
    body: `<div class="ga-workbody" data-details="true">
      <main class="ga-chat">
        <header class="ga-threadbar"><h1>${esc(input.conversation.title)}</h1><small>${esc(input.account.displayName)}</small></header>
        <section class="ga-messages" aria-label="对话消息">${messages || '<p class="ga-muted">还没有消息</p>'}</section>
        <div class="ga-composer-area">
          <form class="ga-composer" method="post" action="/c/${esc(input.conversation.id)}/messages">
            <textarea name="text" rows="2" maxlength="1000" placeholder="继续补充或开始新的任务…" required></textarea>
            <div class="ga-composer-bottom"><span>每轮都会重新校验授权与发布版本</span><button class="ga-send" type="submit" aria-label="发送"><span aria-hidden="true">↑</span></button></div>
          </form>
          <div class="ga-composer-note">确认前不会产生任何写入。</div>
        </div>
      </main>
      ${inspector}
    </div>`,
  });
}

export function renderThreadError(input: { account: Account; conversations: Conversation[]; message: string }): string {
  return page({
    ...input,
    currentId: null,
    title: "出错了",
    body: `<div class="ga-workbody"><main class="ga-chat"><section class="ga-messages">
      <div class="ga-message"><div class="ga-message-copy"><div class="ga-message-name">东星斑</div><div class="ga-message-text">${esc(input.message)}</div></div></div>
    </section></main></div>`,
  });
}
