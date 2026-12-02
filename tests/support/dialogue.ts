import type { SubmitResult } from "../../src/dialogue/service.ts";

export type AttributedResult = Extract<SubmitResult, { kind: "task" }>;
export type AskedResult = Extract<SubmitResult, { kind: "asked" }>;

/** 断言这一轮已经归属到任务；没归属就直接失败，避免测试里到处判空。 */
export function attributed(result: SubmitResult): AttributedResult {
  if (result.kind !== "task") throw new Error(`预期归属到任务，实际在澄清：${result.question}`);
  return result;
}

/** 断言这一轮停在澄清。 */
export function asked(result: SubmitResult): AskedResult {
  if (result.kind !== "asked") throw new Error(`预期澄清，实际归属到任务 ${result.task.id}`);
  return result;
}
