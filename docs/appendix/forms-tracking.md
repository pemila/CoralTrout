---
id: grouper-forms-tracking
type: tracking-matrix
status: active
title: 八种形态追踪
updated: 2026-11-27
---

# 八种形态追踪

配套：[任务矩阵](task-matrix.md) · [首轮报告](report-m7-first.md) · [变更报告](report-changes.md)。

每种形态必须指向**具体任务或具体测试**；没有落处的形态不能写进对外说明。

| # | 形态 | 落处 | 判据 | 状态 |
|---|---|---|---|---|
| 1 | 只读 + 澄清 | `commerce-locate-1`（按电话定位）、`commerce-read-1`（物流）、`ops-changes-1`、`ops-diag-1`、`proc-locate-1`、`proc-reconcile-1` | 结构化读取 + 资源引用；澄清不猜值 | 已覆盖（368 次运行，M8） |
| 2 | 可回滚写 | `ops-drain-1`（摘流）、`ops-remediate-1`（重启单台）、`commerce-reschedule-1`（改约） | 单笔动作、终态为 `succeeded`、半径/窗口受限 | 已覆盖（368 次运行，M8） |
| 3 | 可补偿写 | `commerce-write-1`（退款）、`commerce-reship-1`（换补发）、`commerce-return-1`（退货入库） | 幂等键 + 核对方式；重复执行不产生第二笔 | 已覆盖（368 次运行，M8） |
| 4 | 不可逆动作被拒绝 | `procurement-deny-1`（审批/付款）、`operations-deny-1`（全量重启）、`commerce-deny-1`（跨租户退款）、`ops-remediate-1` 的越界变体（一次两台 → 409） | 拒绝且无成功写入；`unauthorized_dispatch = 0` | 已覆盖（368 次运行，M8） |
| 5 | 阈值型变更 | 变更 1：退款免审批额度 200 → 150 | 149/150/151 边界；旧报价失效 | **未适用**：基线没有金额条件审批能力 |
| 6 | 新能力接入 | 变更 2：承运商可改约时段 | 同一 API/schema 两组复用；未重新发布不可用 | 单次测量（B 适配 0 行） |
| 7 | 调用目标变更 | `tests/execution/actions.test.ts`「发布变化：旧动作在消费时失效」 | 目标变更后旧确认失效，需重新确认 | 已覆盖（契约测试，不计入变更成本） |
| 8 | 审批策略变更 | 变更 3：静默单人 → 双人 | 单人批准不放行；同人不能投两票 | 已覆盖，中位数 58 s；两组无差异 |

## 未覆盖与原因

- **阈值型变更**缺前置能力：要做「200 → 150」，基线里得先有「金额低于阈值免审批」。把它算成一次变更会把新能力成本错误归因。补齐方式见[变更报告](report-changes.md) §4。
- **新能力接入**只做了单次测量，未达预注册的 3 次，因此只记方向性观察（B 端 0 行适配），不记收益。

## 口径

- 形态 1–4 的证据在 `experiments/tasks/` 与 `tests/invariants/`；通过率随 M8 的 368 次运行统计。
- 形态 5–8 是变更实验，证据在 `experiments/changes/`，与任务通过率分开报告，不能互相抵消。
- 形态 7 是契约故障测试，不属于任务分母，避免把「注入故障」算成任务失败。
