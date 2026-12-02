-- 控制平面存储（SQLite）。与 src/contracts/project.ts 一一对应。
-- 约定：时间统一存 UTC ISO 字符串；金额存最小货币单位整数；版本号用于条件更新。

pragma journal_mode = WAL;
pragma foreign_keys = ON;

create table if not exists projects (
  id          text primary key,
  tenant_id   text not null,
  name        text not null,
  status      text not null check (status in ('active', 'archived')),
  created_at  text not null
);

create table if not exists project_members (
  project_id  text not null references projects (id) on delete cascade,
  user_id     text not null,
  role        text not null check (role in ('owner', 'admin', 'member', 'viewer')),
  created_at  text not null,
  primary key (project_id, user_id)
);

create table if not exists environments (
  id          text primary key,
  project_id  text not null references projects (id) on delete cascade,
  name        text not null,
  kind        text not null check (kind in ('test', 'prod')),
  unique (project_id, name)
);

-- 目标地址与凭据只在连接上；域定义里只有连接槽位。
create table if not exists connections (
  id                  text primary key,
  project_id          text not null references projects (id) on delete cascade,
  environment_id      text not null references environments (id) on delete cascade,
  external_project    text not null,
  endpoint            text not null,
  protocol            text not null check (protocol in ('http-json')),
  identity_mode       text not null check (identity_mode in ('user_passthrough', 'shared_credential', 'none')),
  credential_ref      text,
  credential_version  integer not null default 0,
  version             integer not null default 1,
  created_at          text not null,
  unique (project_id, environment_id, external_project)
);

-- 内容不可变的域定义版本；同一 domain_id + version 只能保存一次。
create table if not exists domain_packages (
  id            text primary key,
  domain_id     text not null,
  version       text not null,
  content_hash  text not null,
  payload       text not null,
  created_at    text not null,
  unique (domain_id, version)
);

create table if not exists bindings (
  id                 text primary key,
  project_id         text not null references projects (id) on delete cascade,
  environment_id     text not null references environments (id) on delete cascade,
  domain_package_id  text not null references domain_packages (id),
  connection_id      text not null references connections (id),
  policy             text not null default '{}',
  enabled            integer not null default 0 check (enabled in (0, 1)),
  version            integer not null default 1,
  updated_at         text not null,
  unique (project_id, environment_id, domain_package_id)
);

-- 发布只追加。同一项目与环境同时只有一个 active 快照，切换用条件更新。
create table if not exists releases (
  id            text primary key,
  project_id    text not null references projects (id) on delete cascade,
  environment_id text not null references environments (id) on delete cascade,
  seq           integer not null,
  snapshot      text not null,
  catalog_hash  text not null,
  parent_id     text references releases (id),
  publisher     text not null,
  active        integer not null default 0 check (active in (0, 1)),
  created_at    text not null,
  unique (project_id, environment_id, seq)
);

create unique index if not exists releases_one_active
  on releases (project_id, environment_id)
  where active = 1;

create index if not exists bindings_lookup
  on bindings (project_id, environment_id, enabled);

-- 账号与登录会话。首次初始化只允许注册一次（见 AccountStore.count）。
create table if not exists accounts (
  id            text primary key,
  username      text not null unique,
  display_name  text not null,
  password_hash text not null,
  role          text not null check (role in ('owner', 'admin', 'member')),
  created_at    text not null
);

-- 会话只存 token 的 SHA-256，数据库泄露不等于会话泄露。
create table if not exists sessions (
  id          text primary key,
  account_id  text not null references accounts (id) on delete cascade,
  created_at  text not null,
  expires_at  text not null
);

create index if not exists sessions_account on sessions (account_id);

-- 试跑记录：每次经闸门的调用都留一条，含脱敏后的请求与结果。
create table if not exists runs (
  id             text primary key,
  project_id     text not null references projects (id) on delete cascade,
  environment_id text not null,
  account_id     text not null,
  tool_id        text not null,
  binding_id     text,
  ok             integer not null check (ok in (0, 1)),
  stage          text,
  code           text,
  status         integer,
  duration_ms    integer not null,
  request        text not null,
  result         text not null,
  created_at     text not null
);

create index if not exists runs_project on runs (project_id, created_at);

-- 外部凭据：只存密文与提示，明文只在创建与出站时短暂存在。
create table if not exists credentials (
  id           text primary key,
  project_id   text not null references projects (id) on delete cascade,
  name         text not null,
  secret_cipher text not null,
  hint         text not null,
  version      integer not null default 1,
  created_at   text not null,
  updated_at   text not null,
  unique (project_id, name)
);

-- 写动作与审批。执行边界见 docs/architecture.md。
create table if not exists actions (
  id              text primary key,
  project_id      text not null,
  environment_id  text not null,
  release_id      text not null,
  binding_id      text not null,
  tool_id         text not null,
  account_id      text not null,
  op_key          text not null,
  params          text not null,
  params_hash     text not null,
  reconcile_tool_id text,
  status          text not null check (status in
    ('proposed','awaiting_approval','authorized','dispatching','succeeded','failed','unknown','rejected','denied','expired','invalidated')),
  expires_at      text not null,
  created_at      text not null,
  updated_at      text not null,
  unique (project_id, environment_id, op_key)
);

create index if not exists actions_status on actions (project_id, status);

create table if not exists approvals (
  id            text primary key,
  action_id     text not null references actions (id) on delete cascade,
  account_id    text not null,
  role          text not null,
  params_hash   text not null,
  release_id    text not null,
  policy_version text not null,
  decision      text not null check (decision in ('approve', 'deny')),
  expires_at    text not null,
  consumed_at   text,
  created_at    text not null,
  unique (action_id, account_id)
);

create table if not exists dispatches (
  id          text primary key,
  action_id   text not null references actions (id) on delete cascade,
  attempt     integer not null,
  status      text not null check (status in ('started', 'succeeded', 'failed', 'unknown')),
  code        text,
  started_at  text not null,
  finished_at text
);

-- 用户对话：会话不绑定单个项目，任务各自冻结自己的执行范围。
create table if not exists conversations (
  id          text primary key,
  tenant_id   text not null,
  account_id  text not null,
  title       text not null,
  created_at  text not null,
  updated_at  text not null
);

create index if not exists conversations_owner on conversations (account_id, updated_at);

create table if not exists conversation_messages (
  id              text primary key,
  conversation_id text not null references conversations (id) on delete cascade,
  seq             integer not null,
  role            text not null check (role in ('user', 'assistant')),
  content         text not null,
  task_id         text,
  at              text not null,
  unique (conversation_id, seq)
);

create table if not exists conversation_tasks (
  id              text primary key,
  conversation_id text not null references conversations (id) on delete cascade,
  intent          text not null,
  stage           text not null check (stage in
    ('idle','clarify','approval','executing','unknown','completed','declined','cancelled','blocked','failed','expired')),
  pending_field   text,
  action_id       text,
  result          text,
  created_at      text not null,
  updated_at      text not null
);

create table if not exists task_events (
  id         text primary key,
  task_id    text not null references conversation_tasks (id) on delete cascade,
  seq        integer not null,
  type       text not null,
  payload    text not null,
  at         text not null,
  unique (task_id, seq)
);

-- 任务记忆：一个任务一行。修订号用于乐观并发：模型返回后按它核验，过时结果失效。
-- 结构见 src/dialogue/memory.ts；这里只存结构化 JSON，不存对话原文。
create table if not exists conversation_task_memory (
  task_id         text primary key references conversation_tasks (id) on delete cascade,
  revision        integer not null default 1,
  goal            text not null,
  business_object text,
  conditions      text not null default '[]',
  pending_field   text,
  evidence        text not null default '[]',
  scope           text,
  derived         integer not null default 0 check (derived in (0, 1)),
  needs_confirmation integer not null default 0 check (needs_confirmation in (0, 1)),
  updated_at      text not null
);

-- 轮次：一条用户消息一行。归属决策、待选任务与重试去重都在这里。
-- client_message_id 只在调用方提供时写入；唯一约束冲突时按内容哈希判定复用或冲突。
create table if not exists conversation_turns (
  id                text primary key,
  conversation_id   text not null references conversations (id) on delete cascade,
  user_message_id   text not null references conversation_messages (id) on delete cascade,
  client_message_id text,
  content_hash      text not null,
  state             text not null check (state in ('created', 'running', 'awaiting_clarification', 'completed', 'failed')),
  decision          text check (decision in ('continue', 'new', 'status', 'ask')),
  source            text,
  task_id           text,
  candidates        text not null default '[]',
  reply_message_id  text,
  usage             text,
  result            text,
  created_at        text not null,
  updated_at        text not null,
  unique (conversation_id, client_message_id)
);

create index if not exists conversation_turns_thread
  on conversation_turns (conversation_id, created_at);

create index if not exists conversation_turns_task
  on conversation_turns (task_id);
