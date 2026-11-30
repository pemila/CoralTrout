/**
 * 环境检查：只报「有没有配」，不打印密钥。
 * 退出码：模型配置完整为 0，否则 1（管理面仍可运行，但真实对话不能宣称可用）。
 */
import { configSummary, loadEnvFile, modelConfig } from "../src/config/env.ts";

const loaded = loadEnvFile();
console.log(loaded ? "已加载 .env" : "未找到 .env，仅使用进程环境变量");

for (const row of configSummary()) {
  console.log(`  ${row.name.padEnd(28)} ${row.state}`);
}

const state = modelConfig();
if (state.config) {
  console.log(
    `\n模型配置完整：${state.config.modelId}\n  超时 ${state.config.timeoutMs} ms · 空闲 ${state.config.idleMs} ms · 最多 ${state.config.maxSteps} 回合 · 输出上限 ${state.config.maxOutputTokens} tokens`,
  );
  if (state.config.priceInputPerMTok === 0 && state.config.priceOutputPerMTok === 0) {
    console.log("  单价未填：报告中的费用只能标为「无数据」");
  }
} else {
  console.log("\n模型配置不完整：");
  for (const problem of state.problems) console.log(`  - ${problem}`);
  console.log("  影响：管理页与试跑可用；用户对话的真实模型调用不可用。");
}

process.exitCode = state.config ? 0 : 1;
