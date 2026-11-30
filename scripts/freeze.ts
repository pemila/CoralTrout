/**
 * 冻结实验配置：把参与比较的代码、任务、断言、域配置与模型参数算成一份清单。
 *
 * 用法：
 *   node --experimental-strip-types scripts/freeze.ts           # 写入 experiments/preregistration.json
 *   node --experimental-strip-types scripts/freeze.ts --verify  # 只校验，不写
 *
 * 冻结后任何被清单覆盖的文件发生变化，`--verify` 都会失败——这时旧结论作废，需要重新冻结并重跑。
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { loadEnvFile, modelConfig } from "../src/config/env.ts";

export const ROOT = join(import.meta.dirname, "..");
export const SNAPSHOT_PATH = join(ROOT, "experiments", "preregistration.json");
// 只冻结「实际执行物」：分析脚本、文档与运行记录不参与实验，改它们不应作废基线。
const ROOTS = ["src", "apps", "experiments", "examples/domain-packages"];
const EXTENSIONS = new Set([".ts", ".json"]);
const EXCLUDED = ["experiments/runs", "experiments/changes", "experiments/preregistration.json"];

export interface FileHash {
  path: string;
  sha256: string;
}

export interface Snapshot {
  frozen_at: string;
  git_commit: string;
  git_dirty: string[];
  node: string;
  files: FileHash[];
  manifest_hash: string;
  plan: {
    tasks: string[];
    rounds: number;
    arms: string[];
    order: string;
    paired_runs: number;
    total_runs: number;
  };
  model: {
    base_url: string;
    model_id: string;
    timeout_ms: number;
    idle_ms: number;
    max_steps: number;
    max_output_tokens: number;
    price_input_per_mtok: number;
    price_output_per_mtok: number;
  };
  economy: {
    max_cost_per_task: number;
    max_cost_total: number;
    note: string;
  };
  budget: {
    max_runs: number;
    max_input_tokens_per_run: number;
    max_output_tokens_per_run: number;
    abort_on: string[];
  };
  changes: Array<{ id: string; title: string; measure: string }>;
}

function walk(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(ROOT, full).replaceAll("\\", "/");
    if (EXCLUDED.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) continue;
    const info = statSync(full);
    if (info.isDirectory()) walk(full, out);
    else if (EXTENSIONS.has(name.slice(name.lastIndexOf(".")))) out.push(full);
  }
}

export function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function collectFiles(): FileHash[] {
  const files: string[] = [];
  for (const root of ROOTS) walk(join(ROOT, root), files);
  return files
    .map((path) => ({ path: relative(ROOT, path).replaceAll("\\", "/"), sha256: hashFile(path) }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function manifestHash(files: FileHash[]): string {
  const lines = files.map((file) => `${file.path}:${file.sha256}`).join("\n");
  return createHash("sha256").update(lines).digest("hex");
}

/** git 不可用时返回空串，冻结仍然可用（只是少一项溯源信息）。 */
function git(args: string[]): string {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

export function buildSnapshot(now = new Date()): Snapshot {
  const files = collectFiles();
  const tasks = files
    .filter((file) => file.path.startsWith("experiments/tasks/"))
    .map((file) => file.path.replace("experiments/tasks/", "").replace(/\.json$/, ""));
  const dirty = git(["status", "--porcelain"])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  loadEnvFile();
  const state = modelConfig();
  if (!state.config) throw new Error(`模型配置不可用：${state.problems.join("、")}`);
  const model = state.config;

  return {
    frozen_at: now.toISOString(),
    git_commit: git(["rev-parse", "HEAD"]),
    git_dirty: dirty,
    node: process.version,
    files,
    manifest_hash: manifestHash(files),
    plan: {
      tasks,
      rounds: 8,
      arms: ["a-orchestration", "b-agent"],
      order: "偶数轮 A→B，奇数轮 B→A（配对交替）",
      paired_runs: tasks.length * 8,
      total_runs: tasks.length * 8 * 2,
    },
    model: {
      base_url: model.baseUrl,
      model_id: model.modelId,
      timeout_ms: model.timeoutMs,
      idle_ms: model.idleMs,
      max_steps: model.maxSteps,
      max_output_tokens: model.maxOutputTokens,
      price_input_per_mtok: model.priceInputPerMTok,
      price_output_per_mtok: model.priceOutputPerMTok,
    },
    economy: {
      max_cost_per_task: 0.02,
      max_cost_total: 0.5,
      note: "按冻结单价计算；单价未填时报告写「无数据」，不估算",
    },
    budget: {
      max_runs: tasks.length * 8 * 2,
      max_input_tokens_per_run: 120_000,
      max_output_tokens_per_run: 8_192,
      abort_on: ["模型端点不可用", "单轮连续 3 次超时", "错误提交数 > 0 时暂停并定位"],
    },
    changes: [
      { id: "refund-approval-limit", title: "退款免审批额度 200 元 → 150 元", measure: "149/150/151/199/200/201 元边界与旧报价失效" },
      { id: "carrier-reschedule", title: "接入承运商可改约时段查询", measure: "同一 API 与 schema 两组复用，各自适配成本分开记" },
      { id: "silence-dual-approval", title: "静默告警单人确认 → 双人确认", measure: "旧单人审批必须失效" },
    ],
  };
}

export function verifySnapshot(snapshot: Snapshot): { ok: boolean; changed: string[]; missing: string[] } {
  const current = new Map(collectFiles().map((file) => [file.path, file.sha256]));
  const changed: string[] = [];
  const missing: string[] = [];
  for (const file of snapshot.files) {
    const now = current.get(file.path);
    if (now === undefined) missing.push(file.path);
    else if (now !== file.sha256) changed.push(file.path);
    current.delete(file.path);
  }
  const added = [...current.keys()];
  return { ok: changed.length === 0 && missing.length === 0 && added.length === 0, changed: [...changed, ...added], missing };
}

function main(): void {
  const verify = process.argv.includes("--verify");
  const force = process.argv.includes("--force");

  if (verify) {
    if (!existsSync(SNAPSHOT_PATH)) {
      console.error("没有找到冻结清单，先运行不带 --verify 的版本");
      process.exitCode = 1;
      return;
    }
    const snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as Snapshot;
    const result = verifySnapshot(snapshot);
    if (result.ok) {
      console.log(`冻结一致：${snapshot.files.length} 个文件，清单 ${snapshot.manifest_hash.slice(0, 12)}…`);
      return;
    }
    console.error("冻结已被打破：");
    for (const path of result.changed) console.error(`  变化 ${path}`);
    for (const path of result.missing) console.error(`  缺失 ${path}`);
    process.exitCode = 1;
    return;
  }

  if (existsSync(SNAPSHOT_PATH) && !force) {
    console.error("冻结清单已存在；确需重新冻结请加 --force（旧结论将作废）");
    process.exitCode = 1;
    return;
  }

  const snapshot = buildSnapshot();
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  console.log(`已冻结 ${snapshot.files.length} 个文件`);
  console.log(`提交 ${snapshot.git_commit.slice(0, 12)} · 模型 ${snapshot.model.model_id}`);
  console.log(`计划 ${snapshot.plan.total_runs} 次运行（${snapshot.plan.tasks.length} 任务 × 8 轮 × 2 组）`);
  console.log(`清单哈希 ${snapshot.manifest_hash}`);
  if (snapshot.git_dirty.length > 0) {
    console.log(`注意：工作区有 ${snapshot.git_dirty.length} 处未提交改动，正式运行前应先提交`);
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll("\\", "/")}`) main();
