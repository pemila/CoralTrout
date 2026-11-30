/**
 * 管理端页面：服务端渲染。
 *
 * 不使用前端框架，也不把状态放在浏览器里：每个 URL 对应一个可刷新的真实状态，
 * 表单 POST 后 303 重定向（PRG），刷新不会重复提交。视觉沿用原型的管理端样式
 * （apps/project-console/style.css 从原型抽取，作用域仍是 #grouper-console-demo）。
 */
import type { DomainPackageVersion, Environment, ExternalConnection, Project, ProjectDomainBinding, ProjectRelease } from "../../src/contracts/project.ts";
import type { Account } from "../../src/auth/accounts.ts";
import type { Credential } from "../../src/credentials/store.ts";
import type { RunRecord } from "../../src/projects/runs.ts";
import type { BindingReport } from "../../src/projects/service.ts";
import { diffReleases, summarizeDiff } from "../../src/projects/release-diff.ts";

const esc = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string);

const tag = (label: string, tone: "good" | "wait" | "blue" | "bad" | "" = ""): string =>
  `<span class="gp-tag${tone ? ` gp-tag-${tone}` : ""}">${esc(label)}</span>`;

export interface AccountSummary {
  username: string;
  displayName: string;
  role: string;
  platformRole: "owner" | "admin" | "member";
}

export interface PageShell {
  projects: Project[];
  selectedId: string | null;
  account: AccountSummary;
  breadcrumb: string;
  notice: string | null;
}

function shell(input: PageShell, content: string): string {
  const projectLinks = input.projects
    .map(
      (project) =>
        `<a class="gp-project" href="/projects/${esc(project.id)}"${project.id === input.selectedId ? ' aria-current="page"' : ""}><span class="gp-project-marker"></span><span>${esc(project.name)}</span></a>`,
    )
    .join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(input.breadcrumb)} · 东星斑</title>
<link rel="stylesheet" href="/style.css">
<style>body{margin:0;padding:24px;background:light-dark(#f3f4f7,#0e1218);font:14px/1.5 Inter,"PingFang SC","Microsoft YaHei",system-ui,sans-serif}a{color:inherit;text-decoration:none}.gp-tag-good{color:var(--gp-green);background:var(--gp-green-bg)}.gp-tag-wait{color:var(--gp-orange);background:var(--gp-orange-bg)}.gp-tag-blue{color:var(--gp-accent);background:var(--gp-accent-bg)}.gp-tag-bad{color:var(--gp-red)}.gp-table-wrap table{width:100%;border-collapse:collapse}.gp-table-wrap th,.gp-table-wrap td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--gp-line);vertical-align:top}.gp-form-inline{display:flex;gap:8px;flex-wrap:wrap;align-items:end;margin:14px 0}.gp-form-inline label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--gp-muted)}.gp-input{border:1px solid var(--gp-line);border-radius:7px;padding:8px 10px;background:var(--gp-bg);color:var(--gp-fg)}.gp-button{border:1px solid var(--gp-line);background:var(--gp-bg);border-radius:7px;padding:8px 12px;cursor:pointer}.gp-button-primary{background:var(--gp-accent);color:var(--gp-on);border-color:transparent}.gp-error{color:var(--gp-red)}.gp-muted{color:var(--gp-muted);font-size:12px}</style>
</head>
<body>
<div id="grouper-console-demo">
  <div class="gp-shell">
    <aside class="gp-sidebar" aria-label="项目导航">
      <div class="gp-brand"><span class="gp-brandmark" aria-hidden="true">东</span><span>东星斑</span></div>
      <div class="gp-workspace"><span class="gp-workspace-icon" aria-hidden="true">东</span><span>示例工作区<small>${esc(input.account.displayName)} · ${esc(input.account.role)}</small></span></div>
      <a class="gp-nav" href="/">项目管理</a>
      ${input.account.platformRole === "member" ? "" : '<a class="gp-nav" href="/accounts">成员</a>'}
      <div class="gp-nav-label">我的项目</div>
      <nav aria-label="项目列表">${projectLinks || '<div class="gp-muted" style="padding:0 10px">还没有项目</div>'}</nav>
      <a class="gp-add-project" href="/?new=1">新建项目</a>
      <div class="gp-sidebar-foot"><span class="gp-live-dot"></span>服务端状态 · 刷新以后台为准</div>
    </aside>
    <div class="gp-workarea">
      <header class="gp-topbar"><div>${esc(input.breadcrumb)}</div>
        <form method="post" action="/logout" style="display:flex;align-items:center;gap:10px;margin:0">
          <span class="gp-role">${esc(input.account.username)}</span>
          <button class="gp-button" type="submit">退出登录</button>
        </form>
      </header>
      <main id="gp-main">
        ${input.notice ? `<div class="gp-notice" role="status">${esc(input.notice)}</div>` : ""}
        ${content}
      </main>
    </div>
  </div>
</div>
</body>
</html>`;
}

export function renderOverview(input: PageShell & { showNewForm: boolean }): string {
  const cards = input.projects
    .map(
      (project) =>
        `<a class="gp-project-card" href="/projects/${esc(project.id)}"><strong>${esc(project.name)}</strong><span class="gp-muted">${esc(project.status === "active" ? "运行中" : "已归档")}</span></a>`,
    )
    .join("");

  const form = input.showNewForm
    ? `<form class="gp-form-inline" method="post" action="/projects">
         <label>项目名称<input class="gp-input" name="name" required maxlength="32" placeholder="例如：商城售后"></label>
         <button class="gp-button gp-button-primary" type="submit">创建项目</button>
       </form>`
    : "";

  return shell(
    input,
    `<div class="gp-heading"><div><h1>项目管理</h1><p class="gp-subtitle">连接独立业务系统，将可用能力交给 Agent。</p></div>
       <a class="gp-button gp-button-primary" href="/?new=1">新建项目</a></div>
     ${form}
     <div class="gp-project-cards">${cards || '<p class="gp-muted">还没有项目。先创建一个，再接入外部业务系统。</p>'}</div>`,
  );
}

export interface TrialTool {
  id: string;
  domainId: string;
  bindingId: string;
  effect: string;
}

export interface ProjectPageData {
  project: Project;
  environment: Environment;
  tab: "connections" | "tools" | "checks" | "releases";
  connections: ExternalConnection[];
  bindings: ProjectDomainBinding[];
  packages: DomainPackageVersion[];
  releases: ProjectRelease[];
  reports: BindingReport[];
  importOptions: string[];
  runs: RunRecord[];
  selectedRun: RunRecord | null;
  trialTools: TrialTool[];
  credentials: Credential[];
}

export function renderProject(input: PageShell & ProjectPageData): string {
  const tabs: Array<[ProjectPageData["tab"], string]> = [
    ["connections", "外部连接"],
    ["tools", "业务能力"],
    ["checks", "校验与试跑"],
    ["releases", "发布记录"],
  ];
  const tabLinks = tabs
    .map(
      ([id, label]) =>
        `<a class="gp-tab" role="tab" aria-selected="${input.tab === id}" href="/projects/${esc(input.project.id)}?tab=${id}">${label}</a>`,
    )
    .join("");

  const panel =
    input.tab === "connections"
      ? connectionsPanel(input)
      : input.tab === "tools"
        ? toolsPanel(input)
        : input.tab === "checks"
          ? checksPanel(input)
          : releasesPanel(input);

  return shell(
    input,
    `<div class="gp-heading"><div><h1>${esc(input.project.name)}</h1><p class="gp-subtitle">测试环境 · 所有操作以后台状态为准</p></div></div>
     <div class="gp-tabs" role="tablist">${tabLinks}</div>
     ${panel}`,
  );
}

function identityLabel(mode: string): string {
  if (mode === "user_passthrough") return "用户身份透传";
  if (mode === "shared_credential") return "共享服务凭据";
  return "无需鉴权";
}

function connectionsPanel(input: PageShell & ProjectPageData): string {
  const rows = input.connections
    .map((connection) => {
      const credential = connection.credentialRef ? input.credentials.find((item) => item.id === connection.credentialRef) : null;
      return `<tr><td>${esc(connection.externalProject)}</td><td><code>${esc(connection.endpoint)}</code></td><td>${esc(identityLabel(connection.identityMode))}</td><td>${credential ? `${esc(credential.name)} v${connection.credentialVersion}` : "—"}</td><td>v${connection.version}</td></tr>`;
    })
    .join("");

  const credentialRows = input.credentials
    .map((credential) => `<tr><td>${esc(credential.name)}</td><td><code>${esc(credential.hint)}</code></td><td>v${credential.version}</td></tr>`)
    .join("");

  const credentialOptions = input.credentials
    .map((credential) => `<option value="${esc(credential.id)}">${esc(credential.name)}（v${credential.version}）</option>`)
    .join("");

  return `<section>
    <h2>外部项目连接</h2>
    <p class="gp-subtitle">目标地址与凭据只存在连接上，域定义里只有连接槽位。</p>
    ${input.connections.length ? `<div class="gp-table-wrap"><table><thead><tr><th>外部业务项目</th><th>服务地址</th><th>身份</th><th>凭据</th><th>版本</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="gp-muted">还没有外部连接。</p>'}
    <form class="gp-form-inline" method="post" action="/projects/${esc(input.project.id)}/connections">
      <label>外部项目名称<input class="gp-input" name="external_project" required maxlength="40" placeholder="commerce-mock"></label>
      <label>服务地址<input class="gp-input" name="endpoint" required placeholder="http://127.0.0.1:4101"></label>
      <label>身份<select class="gp-input" name="identity_mode">
        <option value="user_passthrough">用户身份透传</option>
        <option value="shared_credential">共享服务凭据</option>
        <option value="none">无需鉴权</option>
      </select></label>
      <label>凭据<select class="gp-input" name="credential_id">
        <option value="">不绑定</option>
        ${credentialOptions}
      </select></label>
      <button class="gp-button gp-button-primary" type="submit">添加连接</button>
    </form>

    <h3>共享凭据</h3>
    <p class="gp-subtitle">只保存密文与末四位提示，明文不回显、不进日志。需要 <code>CONTROL_PLANE_CREDENTIAL_KEY</code>。</p>
    ${input.credentials.length ? `<div class="gp-table-wrap"><table><thead><tr><th>名称</th><th>提示</th><th>版本</th></tr></thead><tbody>${credentialRows}</tbody></table></div>` : '<p class="gp-muted">还没有凭据。</p>'}
    <form class="gp-form-inline" method="post" action="/projects/${esc(input.project.id)}/credentials">
      <label>凭据名称<input class="gp-input" name="name" required maxlength="40" placeholder="付款服务密钥"></label>
      <label>凭据内容<input class="gp-input" name="secret" type="password" required autocomplete="off" placeholder="只写一次，之后不可查看"></label>
      <button class="gp-button" type="submit">保存凭据</button>
    </form>
  </section>`;
}

function toolsPanel(input: PageShell & ProjectPageData): string {
  const bindingRows = input.bindings
    .map((binding) => {
      const pkg = input.packages.find((p) => p.id === binding.domainPackageId);
      const connection = input.connections.find((c) => c.id === binding.connectionId);
      return `<tr><td>${esc(pkg?.domainId ?? "?")}@${esc(pkg?.version ?? "?")}</td><td>${esc(connection?.externalProject ?? "未绑定")}</td><td>${binding.enabled ? tag("已启用", "good") : tag("草稿", "wait")}</td></tr>`;
    })
    .join("");

  const importOptions = input.importOptions
    .map((name) => `<option value="${esc(name)}">${esc(name)}</option>`)
    .join("");
  const packageOptions = input.packages
    .map((pkg) => `<option value="${esc(pkg.id)}">${esc(pkg.domainId)}@${esc(pkg.version)}</option>`)
    .join("");
  const connectionOptions = input.connections
    .map((connection) => `<option value="${esc(connection.id)}">${esc(connection.externalProject)}</option>`)
    .join("");

  return `<section>
    <h2>业务能力</h2>
    <p class="gp-subtitle">显示的是「项目绑定」，不是域定义本身。绑定必须再发布才可执行。</p>
    ${input.bindings.length ? `<div class="gp-table-wrap"><table><thead><tr><th>业务域</th><th>连接</th><th>状态</th></tr></thead><tbody>${bindingRows}</tbody></table></div>` : '<p class="gp-muted">还没有绑定业务域。</p>'}
    <form class="gp-form-inline" method="post" action="/projects/${esc(input.project.id)}/domains">
      <label>导入域配置包<select class="gp-input" name="package">${importOptions}</select></label>
      <button class="gp-button" type="submit">导入版本</button>
    </form>
    <form class="gp-form-inline" method="post" action="/projects/${esc(input.project.id)}/domains/openapi">
      <label>从 OpenAPI 3 导入<textarea class="gp-input" name="spec" rows="4" spellcheck="false" placeholder='{"openapi":"3.0.3","paths":{...}}'>粘贴 OpenAPI JSON（写工具需补 x-control-plane.idempotency 与 reconciliation 才能保存）</textarea></label>
      <button class="gp-button" type="submit">解析并导入草稿</button>
    </form>
    <form class="gp-form-inline" method="post" action="/projects/${esc(input.project.id)}/bind">
      <label>域版本<select class="gp-input" name="domain_package_id">${packageOptions}</select></label>
      <label>连接<select class="gp-input" name="connection_id">${connectionOptions}</select></label>
      <button class="gp-button gp-button-primary" type="submit">绑定到项目</button>
    </form>
  </section>`;
}

function checksPanel(input: PageShell & ProjectPageData): string {
  const reports = input.reports.length
    ? input.reports
        .map(
          (report) => `<div class="gp-check">
        <div><strong>${esc(report.domainId)}@${esc(report.domainVersion)}</strong> ${report.ok ? tag("通过", "good") : tag("需修复", "bad")}</div>
        <ul>${report.checks.map((check) => `<li>${check.ok ? "✓" : "✗"} ${esc(check.name)} — ${esc(check.detail)}</li>`).join("")}</ul>
      </div>`,
        )
        .join("")
    : '<p class="gp-muted">还没有绑定，无法校验。</p>';

  const toolOptions = input.trialTools
    .map((tool) => `<option value="${esc(tool.id)}">${esc(tool.domainId)} / ${esc(tool.id)}（${esc(tool.effect)}）</option>`)
    .join("");

  const trial = input.trialTools.length
    ? `<form class="gp-form-inline" method="post" action="/projects/${esc(input.project.id)}/trial">
         <label>工具<select class="gp-input" name="tool_id">${toolOptions}</select></label>
         <label>参数 JSON<textarea class="gp-input" name="args" rows="3" spellcheck="false" placeholder='{"order_id":"SO-001"}'>{}</textarea></label>
         <button class="gp-button gp-button-primary" type="submit">试跑</button>
       </form>
       <p class="gp-muted">试跑走真实闸门与真实下游。写能力在 M3 的确认与幂等就绪前不开放。</p>`
    : '<p class="gp-muted">发布之后才能试跑只读能力。</p>';

  const detail = input.selectedRun ? runDetail(input.selectedRun) : "";

  const runs = input.runs.length
    ? `<div class="gp-table-wrap"><table><thead><tr><th>工具</th><th>结果</th><th>耗时</th><th>时间</th></tr></thead><tbody>${input.runs
        .map(
          (run) =>
            `<tr><td><a href="/projects/${esc(input.project.id)}?tab=checks&run=${esc(run.id)}">${esc(run.toolId)}</a></td><td>${run.ok ? tag("成功", "good") : tag(run.code ?? "失败", "bad")}</td><td>${run.durationMs} ms</td><td class="gp-muted">${esc(run.createdAt)}</td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : '<p class="gp-muted">还没有试跑记录。</p>';

  return `<section>
    <h2>校验与试跑</h2>
    <p class="gp-subtitle">校验由服务端执行；试跑走项目已发布快照与调用闸门。</p>
    ${reports}
    <h3>试跑一次</h3>
    ${trial}
    ${detail}
    <h3>试跑记录</h3>
    ${runs}
  </section>`;
}

function runDetail(run: RunRecord): string {
  const body = esc(JSON.stringify(run.result, null, 2));
  const request = esc(JSON.stringify(run.request, null, 2));
  return `<div class="gp-check">
    <div><strong>${esc(run.toolId)}</strong> ${run.ok ? tag("成功", "good") : tag(`${run.stage ?? ""} / ${run.code ?? "失败"}`, "bad")} <span class="gp-muted">${run.durationMs} ms · HTTP ${run.status ?? "-"}</span></div>
    <div class="gp-muted">请求</div><pre style="max-height:180px;overflow:auto;background:var(--gp-soft);padding:10px;border-radius:8px">${request}</pre>
    <div class="gp-muted">结果</div><pre style="max-height:260px;overflow:auto;background:var(--gp-soft);padding:10px;border-radius:8px">${body}</pre>
  </div>`;
}

function releasesPanel(input: PageShell & ProjectPageData): string {
  // 按序号升序算差异，再按原顺序渲染
  const ascending = [...input.releases].sort((a, b) => a.seq - b.seq);
  const summaries = new Map<string, string>();
  ascending.forEach((release, index) => {
    summaries.set(release.id, summarizeDiff(diffReleases(index === 0 ? null : ascending[index - 1]!, release)));
  });

  const rows = input.releases
    .map(
      (release) =>
        `<tr><td>v${release.seq}</td><td>${release.active ? tag("当前版本", "good") : tag("历史版本", "")}</td><td class="gp-muted">${esc(summaries.get(release.id) ?? "")}</td><td><code title="${esc(release.catalogHash)}">${esc(release.catalogHash.slice(0, 12))}…</code></td><td class="gp-muted">${esc(release.createdAt)}</td><td><form method="post" action="/projects/${esc(input.project.id)}/republish"><input type="hidden" name="source_release_id" value="${esc(release.id)}"><button class="gp-button" type="submit">基于此版本发布</button></form></td></tr>`,
    )
    .join("");

  return `<section>
    <h2>发布记录</h2>
    <p class="gp-subtitle">发布固定当时的绑定、连接版本与目录哈希；暂停立即阻止新调用。</p>
    ${input.releases.length ? `<div class="gp-table-wrap"><table><thead><tr><th>版本</th><th>状态</th><th>相对上一版</th><th>目录哈希</th><th>时间</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="gp-muted">还没有发布版本。</p>'}
    <div class="gp-form-inline">
      <form method="post" action="/projects/${esc(input.project.id)}/publish"><button class="gp-button gp-button-primary" type="submit">校验并发布</button></form>
      <form method="post" action="/projects/${esc(input.project.id)}/pause"><button class="gp-button" type="submit">暂停</button></form>
    </div>
  </section>`;
}

export function renderError(input: PageShell, status: number, message: string): string {
  return shell(input, `<div class="gp-heading"><div><h1>${status}</h1><p class="gp-subtitle">${esc(message)}</p></div><a class="gp-button" href="/">返回项目列表</a></div>`);
}

export function renderAuth(input: {
  mode: "setup" | "login";
  error: string | null;
  username?: string;
  displayName?: string;
  next?: string | null;
}): string {
  const setup = input.mode === "setup";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${setup ? "初始化" : "登录"} · 东星斑</title>
<link rel="stylesheet" href="/style.css">
<style>body{margin:0;padding:0;min-height:100vh;display:grid;place-items:center;background:light-dark(#f3f4f7,#0e1218)}#grouper-console-demo .gp-auth{width:min(420px,92vw);background:var(--gp-bg);border:1px solid var(--gp-line);border-radius:14px;padding:28px}#grouper-console-demo h1{font-size:20px;margin:0 0 6px}#grouper-console-demo p.gp-subtitle{margin:0 0 20px;color:var(--gp-muted);font-size:13px}#grouper-console-demo label{display:block;margin-bottom:14px;font-size:12px;color:var(--gp-muted)}#grouper-console-demo input{display:block;width:100%;margin-top:6px;padding:9px 10px;border:1px solid var(--gp-line);border-radius:8px;background:var(--gp-bg);color:var(--gp-fg);font:inherit}#grouper-console-demo .gp-button{width:100%;margin-top:6px}#grouper-console-demo .gp-auth-error{color:var(--gp-red);font-size:12px;margin:0 0 14px}</style>
</head>
<body>
<div id="grouper-console-demo">
  <form class="gp-auth" method="post" action="${setup ? "/setup" : "/login"}">
    <h1>${setup ? "初始化管理员账号" : "登录东星斑"}</h1>
    <p class="gp-subtitle">${setup ? "首次启动东星斑时，创建唯一的平台管理员账号，之后即可登录。" : "使用已注册的账号登录。"}</p>
    ${input.error ? `<p class="gp-auth-error" role="alert">${esc(input.error)}</p>` : ""}
    ${setup ? `<label>显示名称<input name="display_name" required maxlength="32" value="${esc(input.displayName ?? "")}" autocomplete="name"></label>` : ""}
    <label>账号<input name="username" required value="${esc(input.username ?? "")}" autocomplete="username" autocapitalize="none" spellcheck="false"></label>
    <label>口令<input type="password" name="password" required minlength="8" autocomplete="${setup ? "new-password" : "current-password"}"></label>
    ${setup ? '<label>确认口令<input type="password" name="confirm" required minlength="8" autocomplete="new-password"></label>' : ""}
    ${setup ? "" : `<input type="hidden" name="next" value="${esc(input.next ?? "/")}">`}
    <button class="gp-button gp-button-primary" type="submit">${setup ? "创建并登录" : "登录"}</button>
  </form>
</div>
</body>
</html>`;
}

export interface AccountsPageData {
  accounts: Account[];
  error: string | null;
}

export function renderAccounts(input: PageShell & AccountsPageData): string {
  const rows = input.accounts
    .map(
      (account) =>
        `<tr><td>${esc(account.username)}</td><td>${esc(account.displayName)}</td><td>${esc(account.role)}</td><td class="gp-muted">${esc(account.createdAt)}</td></tr>`,
    )
    .join("");

  return shell(
    input,
    `<div class="gp-heading"><div><h1>成员</h1><p class="gp-subtitle">平台账号。项目内的角色在各自的接入页面里授予。</p></div></div>
     ${input.error ? `<p class="gp-error" role="alert">${esc(input.error)}</p>` : ""}
     <div class="gp-table-wrap"><table><thead><tr><th>账号</th><th>显示名称</th><th>平台角色</th><th>创建时间</th></tr></thead><tbody>${rows}</tbody></table></div>
     <h3>添加账号</h3>
     <p class="gp-subtitle">新账号创建后即可登录；owner 只有首次初始化的那一个。</p>
     <form class="gp-form-inline" method="post" action="/accounts">
       <label>账号<input class="gp-input" name="username" required maxlength="32" autocapitalize="none" spellcheck="false" placeholder="zhang"></label>
       <label>显示名称<input class="gp-input" name="display_name" required maxlength="32" placeholder="张老师"></label>
       <label>初始口令<input class="gp-input" name="password" type="password" required minlength="8" autocomplete="new-password"></label>
       <label>平台角色<select class="gp-input" name="role">
         <option value="member">成员</option>
         <option value="admin">管理员</option>
       </select></label>
       <button class="gp-button gp-button-primary" type="submit">创建账号</button>
     </form>`,
  );
}
