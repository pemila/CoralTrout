# CoralTrout（东星斑）

**用 Agent + API 构建业务应用**

CoralTrout 是一套面向业务 API 的 Agent 执行控制平面。用户在同一个对话里可以查物流、看告警、查采购申请或预约会议室。Agent 根据用户的目标和可用能力决定下一步，业务系统通过 API 提供查询、计算和提交。管理员接入并发布新的业务 API 后，已启动的用户端就能使用这些能力。

## 一个业务请求怎样完成

> 帮我找一间能坐 6 人的会议室，再帮我预约。

Agent 先查询会议室，再向用户补问日期和时段。提交前，CoralTrout 展示待确认的预约。用户确认后，预约 API 检查容量和时段冲突，执行预约并返回结果。用户在同一段对话里看到处理结果。

```mermaid
flowchart LR
    User["用户描述业务目标"] --> Agent["Agent 澄清需求并提议动作"]
    Agent --> Control["CoralTrout 校验权限并按策略执行"]
    Admin["管理端接入并发布能力"] --> Control
    Control --> Api["业务 API 执行并返回结果"]
```

- **Agent 负责路径选择。** 在授权范围内选择能力、补齐参数，按业务目标组织多步调用。
- **CoralTrout 负责调用控制。** 管理端配置连接、身份和项目发布版本。运行时校验参数与权限，按策略要求确认，记录调用与结果。执行结果未知时，按动作配置进行核对。
- **业务 API 负责业务规则。** 预约冲突、退款资格和幂等写入由业务系统在提交时判定。

## 接入新的业务 API

在管理端添加外部连接，导入 OpenAPI 3 JSON 或已有的样例域配置包，将能力绑定到项目，再校验并发布。发布版本固定当时使用的工具、连接和策略。写操作需要定义幂等与结果核对方式。用户从统一对话提出请求，后台按身份、权限和发布版本匹配能力。

用 `x-control-plane` 为 OpenAPI 文档补充域标识、身份模式、审批和写入核对规则。已有规范需在根节点与各操作中将旧版扩展字段更名为 `x-control-plane`。

仓库提供四个独立运行的样例后端，覆盖[电商售后](examples/domain-packages/commerce.json)、[运维处置](examples/domain-packages/operations.json)、[采购申请](examples/domain-packages/procurement.json)和[会议室预约](examples/domain-packages/booking.json)。

## 本地试用

用 Node.js 24 和 pnpm 在仓库根目录安装依赖。

```sh
pnpm install --frozen-lockfile
```

1. 用 [`.env.sample`](.env.sample) 创建 `.env`，填入 `CONTROL_PLANE_MODEL_BASE_URL`、`CONTROL_PLANE_MODEL_API_KEY` 和 `CONTROL_PLANE_MODEL_ID`。模型端点需要支持 Chat Completions 的函数工具定义和 `max_completion_tokens`。管理端和用户端共用 `CONTROL_PLANE_DB` 指向的 SQLite 文件。按模板配置时，先创建 `.local/` 目录。

   沿用已有 `.env` 时，按模板将变量前缀改为 `CONTROL_PLANE_`，并沿用原有配置值。

2. 在三个终端分别启动以下进程。

   | 进程 | 命令 | 默认地址 |
   | --- | --- | --- |
   | 会议室预约 API | `pnpm mock:booking` | `http://127.0.0.1:4104` |
   | 管理端 | `pnpm console` | `http://127.0.0.1:4100` |
   | 用户对话端 | `pnpm agent:api` | `http://127.0.0.1:4200` |

   两个进程必须共用 `CONTROL_PLANE_DB` 指向的同一个 SQLite 文件；默认的 `:memory:` 只在单个进程内有效。两边启动时会打印当前数据库路径。新增业务域不需要重启：管理端导入、绑定并发布后，用户端下一轮就能使用。

3. 打开管理端完成首次管理员初始化，新建「会议室预约」项目。在「外部连接」添加 `http://127.0.0.1:4104`，选择「用户身份透传」。在「业务能力」导入 `booking.json` 并绑定该连接，在「发布记录」点击「校验并发布」。
4. 使用同一账号打开用户对话端，输入「查一下有哪些会议室」。

## 本地验证

类型检查、自动化测试和样例冒烟可在没有模型密钥的环境下运行。

```sh
pnpm check
pnpm test
pnpm experiment:smoke
```

## 进一步阅读

- [业务 API 接入指南](docs/api-onboarding.md)
- [架构与执行边界](docs/architecture.md)
- [项目术语](GLOSSARY.md)
- [实验附录](docs/appendix/README.md)

## 许可证

项目采用 [MIT 许可证](LICENSE)。
