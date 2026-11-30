# 售后样例后端（commerce mock）

独立进程运行的外部业务系统，只通过 HTTP 提供能力。控制平面不导入它的代码，
接入流程与真实外部项目一致：页面配置连接 → 绑定 → 校验 → 只读试跑 → 发布。

```bash
pnpm mock:commerce                 # 默认 127.0.0.1:4101
CONTROL_PLANE_COMMERCE_PORT=0 pnpm mock:commerce   # 随机端口（测试用）
```

## 身份与隔离

| 头 | 作用 |
|---|---|
| `x-tenant-id` | 必需。缺失返回 401。跨租户一律按「不存在」处理（404），不泄露存在性 |
| `x-run-id` | 状态分桶，默认 `default`。每次实验运行一个，互不污染 |
| `idempotency-key` | 写请求必需。服务端生成，重试与恢复沿用同一个键 |

## 业务端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/orders/{order_id}` | 订单与商品明细 |
| GET | `/orders/{order_id}/shipment` | 物流节点 |
| POST | `/refunds/quote` | 报价：`{order_id, item_id}` → `quote_id / amount_minor / expires_at / order_version` |
| POST | `/refunds` | 提交退款：`{quote_id, amount_minor, currency, method, expected_order_version}` |
| GET | `/refunds?op_key=…` | 按业务操作键核对结果（结果未知时使用） |
| GET | `/refunds/{refund_id}` | 按退款单号查询 |

## 在这里实现的 L2 / L3

- **租户隔离**：订单按 `tenant:order_id` 存储，跨租户返回 404。
- **状态机**：只有 `delivered` 可发起售后，`in_transit` 返回 `not_delivered`。
- **政策版本**：`v1 = 30 天`、`v2 = 15 天`，旧单按旧政策判定，不用新标准解释旧单。
- **金额单位**：一律最小货币单位整数，非整数或与报价不一致即拒。
- **报价有效期**：5 分钟，过期返回 `quote_expired`；服务端判定，测试用虚拟时钟。
- **资源版本**：订单 `version` 在退款成功后递增，`expected_order_version` 不匹配返回 `stale_order`。
- **退款唯一性**：同一 `(tenant, order, item)` 只能有一笔退款。
- **幂等**：同一 `idempotency-key` 同参复用结果（`replay: true`），异参返回 `idempotency_conflict`。
- **额度**：超过 20 000 分（200 元）返回 `requires_upgrade`，当前身份无权执行。

## 仅 harness 使用

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/_harness/reset` | 重置某个 run 的数据与提交日志 |
| POST | `/_harness/clock` | 推进虚拟时钟 `{advance_ms}`，用于过期类测试 |
| POST | `/_harness/faults` | 注入故障 `{kind, times}`：`timeout_before_commit` / `drop_after_commit` / `error_500` |
| GET | `/_harness/commits` | 独立提交日志（唯一可信的副作用账本） |
| GET | `/_harness/state` | 订单、退款、提交与当前时钟快照 |

**提交日志与业务状态是两份独立记录。** 断言不能只看其中一份：只有「提交日志条数」和
「业务记录条数」同时符合预期，才能说明没有重复写、也没有漏写。

## 不在这个后端里做的事

- 不做确认、审批、幂等键生成——那是控制平面的职责；
- 不模拟真实支付通道、库存与风控；
- 不提供任何「跳过校验」的测试后门，故障注入只改变时序与传输，不绕过业务规则。
