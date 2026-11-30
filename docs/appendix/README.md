# CoralTrout 实验附录

这里记录确定性编排与 Agent 路由在相同任务和业务 API 上的对照。结论适用于记录中的任务集、模型和冻结基线。当前产品用法见 [业务 API 接入指南](../api-onboarding.md)。

| 材料 | 用途 |
| --- | --- |
| [实验设计](experiment-l1-vs-agent.md) · [预注册](preregistration.md) | 查方法、判据、预算与停止条件。 |
| [任务矩阵](task-matrix.md) · [形态追踪](forms-tracking.md) | 查任务覆盖范围与证据索引。 |
| [首轮报告](report-m7-first.md) · [完整覆盖报告](report-m8.md) | 查 144 次和 368 次运行的结果、失败与局限。 |
| [变更报告](report-changes.md) · [变更记录说明](../../experiments/changes/README.md) | 查工作量测量、未完成项和记录格式。 |
| [首轮汇总](results/m7-first.json) · [M8 汇总](results/m8-v2.json) | 查看已归档的计数、分组结果与指标。 |

## 历史结果与新实验

报告中的提交号和清单摘要标识原实验基线。此工作副本包含实验方法、任务定义、结果汇总和报告。逐次记录与历史冻结清单保存在原研究仓库。

M8 报告保留原始统计和修正值。修正值计入一次零 token 的基础设施失败。需要开展新实验时，配置自己的模型端点后用 `pnpm freeze` 创建新基线。
