/**
 * 环境配置。.env 只在启动时加载一次；已存在的进程环境变量优先。
 *
 * 缺配置时的原则：**明确说缺什么**，不静默降级。缺模型端点不影响管理面，
 * 但用户对话的真实调用必须失败并说明原因。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

export function loadEnvFile(path = join(process.cwd(), ".env")): boolean {
  if (!existsSync(path)) return false;
  process.loadEnvFile(path);
  return true;
}

export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  timeoutMs: number;
  idleMs: number;
  maxSteps: number;
  maxOutputTokens: number;
  priceInputPerMTok: number;
  priceOutputPerMTok: number;
}

const int = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const float = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export interface ModelConfigState {
  config: ModelConfig | null;
  problems: string[];
}

/** 只检查必填项；可选参数用默认值，不因为没填就判失败。 */
export function modelConfig(): ModelConfigState {
  const baseUrl = process.env["CONTROL_PLANE_MODEL_BASE_URL"]?.trim() ?? "";
  const apiKey = process.env["CONTROL_PLANE_MODEL_API_KEY"]?.trim() ?? "";
  const modelId = process.env["CONTROL_PLANE_MODEL_ID"]?.trim() ?? "";

  const problems: string[] = [];
  if (!baseUrl) problems.push("缺少 CONTROL_PLANE_MODEL_BASE_URL");
  else if (!/^https?:\/\//.test(baseUrl)) problems.push("CONTROL_PLANE_MODEL_BASE_URL 必须是 http(s) 地址");
  if (!apiKey) problems.push("缺少 CONTROL_PLANE_MODEL_API_KEY");
  if (!modelId) problems.push("缺少 CONTROL_PLANE_MODEL_ID");

  if (problems.length > 0) return { config: null, problems };

  return {
    problems: [],
    config: {
      baseUrl,
      apiKey,
      modelId,
      timeoutMs: int(process.env["CONTROL_PLANE_MODEL_TIMEOUT_MS"], 60_000),
      idleMs: int(process.env["CONTROL_PLANE_MODEL_IDLE_MS"], 15_000),
      maxSteps: int(process.env["CONTROL_PLANE_MODEL_MAX_STEPS"], 12),
      maxOutputTokens: int(process.env["CONTROL_PLANE_MODEL_MAX_OUTPUT_TOKENS"], 2_048),
      priceInputPerMTok: float(process.env["CONTROL_PLANE_PRICE_INPUT_PER_MTOK"], 0),
      priceOutputPerMTok: float(process.env["CONTROL_PLANE_PRICE_OUTPUT_PER_MTOK"], 0),
    },
  };
}

/** 报告用：只暴露是否配置与长度，绝不打印密钥内容。 */
export function configSummary(): Array<{ name: string; state: string }> {
  const keys = [
    "CONTROL_PLANE_MODEL_BASE_URL",
    "CONTROL_PLANE_MODEL_API_KEY",
    "CONTROL_PLANE_MODEL_ID",
    "CONTROL_PLANE_CREDENTIAL_KEY",
    "CONTROL_PLANE_DB",
    "CONTROL_PLANE_CONSOLE_PORT",
  ];
  return keys.map((name) => {
    const value = process.env[name];
    if (value === undefined || value.trim() === "") return { name, state: "未设置" };
    const secret = /KEY|CREDENTIAL/.test(name);
    return { name, state: secret ? `已设置（${value.length} 字符）` : `已设置：${value}` };
  });
}
