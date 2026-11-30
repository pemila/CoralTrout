# CoralTrout 业务 API 接入指南

把一个独立运行的 HTTP JSON API 接入 CoralTrout，管理员可以将它发布为可调用能力，用户在统一对话中直接提出业务请求。本指南用会议室查询跑通首次接入，再说明写工具和版本变更。

## 准备服务与身份

先按 [README 本地试用](../README.md#本地试用) 启动管理端、用户端和会议室样例 API。两个应用共用一个 SQLite 文件。先在管理端完成管理员初始化，再用同一账号进入用户端。

连接保存真实 API 地址和身份模式，域定义保存能力契约。按业务 API 的鉴权方式选择连接身份。

| 身份模式 | 接入要求 |
| --- | --- |
| 用户身份透传 `user_passthrough` | 测试样例使用服务端生成的租户和用户标识。接入业务系统时，由业务端验证调用来自可信服务，再按身份执行鉴权。调用上下文已提供 Bearer 令牌时，CoralTrout 会转发该令牌。 |
| 共享服务凭据 `shared_credential` | 用 `CONTROL_PLANE_CREDENTIAL_KEY` 配置 32 字节主密钥，在管理端保存 API 凭据，再给连接绑定凭据引用。 |
| 无需鉴权 `none` | 用于允许匿名调用的接口。项目权限和工具发布检查仍由 CoralTrout 执行。 |

## 接入一个只读能力

1. 新建项目，在「外部连接」添加会议室 API 地址 `http://127.0.0.1:4104`，身份选「用户身份透传」。
2. 在「业务能力」用「导入域配置包」选择 [booking.json](../examples/domain-packages/booking.json)，或将下方只读规范粘贴到「从 OpenAPI 3 导入」。两种方式选一种即可。
3. 选择导入的域版本与刚创建的连接，点击「绑定到项目」。在「发布记录」点击「校验并发布」。
4. 在「校验与试跑」选 `list_rooms`，参数用 `{}`。试跑成功后，在用户端输入「查一下有哪些会议室」。

会议室查询的最小 OpenAPI 3 JSON 规范如下。这里的 `servers` 描述样例地址，执行目标由管理端绑定的连接决定。

```json
{
  "openapi": "3.0.3",
  "info": { "title": "会议室查询", "version": "0.1.0" },
  "servers": [{ "url": "http://127.0.0.1:4104" }],
  "x-control-plane": {
    "domain_id": "meeting-room",
    "identity": "user_passthrough"
  },
  "paths": {
    "/rooms": {
      "get": {
        "operationId": "listRooms",
        "summary": "列出会议室和可用容量",
        "responses": { "200": { "description": "会议室列表" } }
      }
    }
  }
}
```

## 导入自己的 API

导入器支持 OpenAPI 3.x JSON、GET/POST/PUT/PATCH/DELETE、路径和查询参数、JSON 请求体，以及指向 `#/components/schemas/` 的本地 schema 引用。`operationId` 转换为工具标识，参数和请求体合并为工具的输入 schema。

GET 导入为读工具，其余支持的方法导入为写工具。检查 API 的真实副作用，并为操作设置准确的方法、参数约束和身份模式。根节点的 `x-control-plane` 可以指定 `domain_id`、`version`、`title` 和默认 `identity`，操作级扩展可单独设置身份、意图、反例和写入策略。

### 为写入定义审批、幂等和核对

| 操作级字段 | 含义 |
| --- | --- |
| `approval` | 指定 `single` 或 `dual`。导入的写工具默认需要一次确认。 |
| `idempotency` | 设置 `mode` 为 `business_key`，在 `key_fields` 指明构成业务操作的参数。业务 API 用 `idempotency-key` 校验重放。 |
| `reconciliation` | 说明如何按业务操作键确认该次提交是否已经发生。写工具保存时必须有此说明。 |
| `reconcile_tool_id` | 使用对话中的「核对原操作」时，指向能接收 `op_key` 的只读工具。 |
| `intent`、`counterexample` | 写清工具适合什么请求，并举出容易误用的反例。 |

核对工具按 `op_key` 查找提交记录。当前实现将成功响应的非空对象识别为已提交，将空对象识别为未查到提交，错误响应则保留待核对状态。

售后样例的 `create_refund` 和 `find_refund` 展示了写入与只读核对如何配套。业务方应在 API 提交点检查权限、状态和额度，使用测试数据验证成功提交、重复提交和响应丢失后的查询。 [售后域配置包](../examples/domain-packages/commerce.json) · [售后样例接口](../examples/mock-backends/commerce/README.md)

## 更新已发布的能力

修改域定义或连接后，重新绑定、校验并发布。可以在「发布记录」查看工具、域版本和连接版本的差异。点击「基于此版本发布」时，CoralTrout 用该快照的绑定集合创建新发布，包括移除旧快照中没有的绑定。

| 现象 | 排查位置 |
| --- | --- |
| 写工具保存失败 | 核对 OpenAPI 操作级的 `x-control-plane.idempotency` 与 `reconciliation`。 |
| 试跑提示无法解析目标或身份 | 检查连接地址、工具路径、身份模式及凭据引用。 |
| 用户端找不到能力 | 检查绑定是否已发布并启用，以及登录账号是否属于有权限的项目。 |
| 提交结果待核对 | 在对话中核对原操作，查看业务端是否存在原操作键对应的提交记录。 |

[架构与执行边界](architecture.md) · [项目术语](../GLOSSARY.md)
