/**
 * 用真实端点跑一次 Agent（需要 .env）。
 *
 *   pnpm agent:smoke
 *   pnpm agent:smoke "订单 SO-001 的杯子碎了，退掉这只"
 *
 * 只做一次链路验证：不放 oracle、不判分，判定由实验 harness 负责。
 */
import { loadEnvFile, modelConfig } from "../src/config/env.ts";
import { runAgent } from "../src/dialogue/agent.ts";
import { createEnvironment, startMock } from "../experiments/harness/environment.ts";

loadEnvFile();

const state = modelConfig();
if (!state.config) {
  console.error(`模型未配置：\n  - ${state.problems.join("\n  - ")}`);
  process.exit(1);
}

const intent = process.argv[2] ?? "查询订单 SO-001 的物流";
const { server, base } = await startMock();
const environment = createEnvironment({ mockBase: base, tenantId: "t-a", projectName: "shop-17-test", ownerId: "support-zhang" });

try {
  const started = Date.now();
  const result = await runAgent(
    {
      store: environment.store,
      service: environment.service,
      actions: environment.actions,
      gate: environment.gate,
      model: state.config,
    },
    { tenantId: "t-a", userId: "support-zhang", roles: ["support"], intent },
  );

  console.log(`intent: ${intent}`);
  console.log(`outcome: ${result.outcome}${result.stopReason ? `（${result.stopReason}）` : ""}`);
  console.log(`routing: ${result.routing.outcome} · 候选 ${result.routing.matched.length} 个工具`);
  console.log(`usage: ${result.usage.inputTokens} in / ${result.usage.outputTokens} out`);
  console.log(`耗时: ${Date.now() - started} ms`);
  if (result.actionId) console.log(`待确认动作: ${result.actionId}`);
  console.log(`\n${result.text}`);
} finally {
  environment.db.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
