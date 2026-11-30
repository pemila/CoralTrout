# 会议室预约样例后端（第四业务域）

独立部署，不依赖控制平面。默认端口 4104（`CONTROL_PLANE_BOOKING_PORT`），`pnpm mock:booking` 启动。

## 业务不变量

| 规则 | 行为 |
|---|---|
| 租户隔离 | 所有查询按 `x-tenant-id` 分区；跨租户按不存在处理（404） |
| 不冲突 | 同会议室时间重叠 → 409 `slot_taken`；`10:00–11:00` 与 `11:00–12:00` 不算冲突 |
| 时间窗口 | 只能订未来 14 天内；15–120 分钟；必须落在整刻钟 |
| 容量 | 参会人数超过会议室容量 → 409 |
| 取消边界 | 开始前 2 小时内不可取消（409 `cancel_too_late`） |
| 幂等 | `idempotency-key` 重放返回原预约（`replay: true`），不产生第二条 |

固定时钟 `2026-01-15T09:00Z`，让「明天下午两点」这类输入可复现。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/rooms` | 当前租户的会议室 |
| GET | `/reservations?date=YYYY-MM-DD` | 按日期查预约 |
| GET | `/reservations/:id` | 预约详情（核对用） |
| POST | `/reservations` | 创建预约，需 `idempotency-key` |
| POST | `/reservations/:id/cancel` | 取消预约 |
| POST | `/\_harness/reset` | 重置一个 run |
| GET | `/\_harness/state` | 预约与违规记录 |

身份头：`x-tenant-id` 必填，`x-user-id` 用于记录发起人。
