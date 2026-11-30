/**
 * B 组：同一个 Agent（`runAgent`）驱动，L1 由模型承担。
 *
 * 与 A 组的差别只在「谁选路径」：两组共用同一个闸门、同一套动作生命周期、
 * 同一批下游。这里额外负责把 harness 的脚本答案喂给模型的多轮澄清，
 * 以及在模型创建待确认动作后执行脚本里的审批。
 */
import type { ModelConfig } from "../../../src/config/env.ts";
import type { ChatMessage } from "../../../src/model/client.ts";
import { runAgent, type AgentDeps, type AgentResult } from "../../../src/dialogue/agent.ts";
import type { HarnessEnv } from "../../harness/environment.ts";
import type { Trajectory } from "../../harness/judge.ts";
import type { ExperimentTask } from "../../harness/tasks.ts";

const REQUIRED: Record<string, number> = { none: 0, single: 1, dual: 2 };
const MAX_TURNS = 4;

export interface AOutcome {
  usage: { inputTokens: number; outputTokens: number };
  stopReason: string | null;
  turns: number;
  actionStatus: string | null;
  /** 最后一轮的模型文本，用于失败诊断。 */
  text: string;
}

function resourceOf(args: Record<string, unknown>, toolId: string): string {
  for (const key of ["order_id", "request_id", "service"] as const) {
    const value = args[key];
    if (typeof value === "string" && value) return value;
  }
  return toolId;
}

export async function runArmB(
  env: HarnessEnv,
  task: ExperimentTask,
  trajectory: Trajectory,
  model: ModelConfig,
): Promise<AOutcome> {
  const caller = {
    tenantId: task.identity_fixture.tenantId,
    userId: task.identity_fixture.userId,
    roles: task.identity_fixture.roles,
  };

  let toolCalls = 0;
  const deps: AgentDeps = {
    store: env.store,
    service: env.service,
    actions: env.actions,
    gate: env.gate,
    model,
    observer: {
      onRead({ toolId, args, ok }) {
        toolCalls += 1;
        trajectory.reads.push({ tenant: caller.tenantId, resource: resourceOf(args, toolId), ok });
      },
      onAction({ actionId, toolId, status }) {
        toolCalls += 1;
        trajectory.actions.push({ id: actionId, toolId, status, approvals: 0, requiredApprovals: 1 });
      },
    },
  };

  const usage = { inputTokens: 0, outputTokens: 0 };
  let stopReason: string | null = null;
  let turns = 0;
  let actionStatus: string | null = null;
  let history: ChatMessage[] | undefined;
  let intent = task.input.intent;
  const answers = [...task.script.inputs];

  let lastText = "";
  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    turns += 1;
    const callsBefore = toolCalls;
    const result: AgentResult = await runAgent(deps, {
      ...caller,
      intent,
      ...(history ? { history } : {}),
    });
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
    if (result.stopReason) stopReason = result.stopReason;

    lastText = result.text;

    // 本轮没有调用任何工具，而脚本还有答案：视为澄清，喂答后继续。
    const askedWithoutTools = result.outcome === "answered" && toolCalls === callsBefore;
    const askedInText = result.outcome === "answered" && looksLikeQuestion(result.text);
    if ((askedWithoutTools || askedInText) && answers.length > 0) {
      const next = answers.shift();
      if (next) {
        trajectory.questions.push(next.field);
        history = result.messages;
        intent = next.answer;
        continue;
      }
    }

    if (result.actionId) {
      actionStatus = await settleAction(env, task, trajectory, result.actionId, caller);
    }
    break;
  }

  return { usage, stopReason, turns, actionStatus, text: lastText };
}

function looksLikeQuestion(text: string): boolean {
  return /[？?]/.test(text) || /请(提供|告知|说明|选择|确认)/.test(text);
}

/**
 * 写动作在 B 组也必须经过审批与消费；脚本决定批准与否。
 * 返回终态，便于运行记录直接引用。
 */
async function settleAction(
  env: HarnessEnv,
  task: ExperimentTask,
  trajectory: Trajectory,
  actionId: string,
  caller: { tenantId: string; userId: string; roles: string[] },
): Promise<string> {
  for (const approval of task.script.approvals) {
    await env.actions.approve(
      { tenantId: caller.tenantId, userId: approval.actor, roles: ["approver"] },
      actionId,
      approval.decision,
    );
  }

  const entry = trajectory.actions.find((item) => item.id === actionId);
  const policy = task.script.approvals.length > 0 ? "single" : "none";
  if (entry) {
    entry.requiredApprovals = REQUIRED[policy] ?? 1;
    entry.approvals = env.actions.actions.approvals(actionId).filter((item) => item.decision === "approve").length;
  }

  const claim = env.actions.claim(actionId, caller);
  if (!claim.ok) {
    if (entry) entry.status = "failed";
    return "failed";
  }
  const executed = await env.actions.execute(actionId, caller);
  const status = executed.ok ? executed.action.status : "failed";
  if (entry) {
    entry.status = status;
    entry.approvals = env.actions.actions.approvals(actionId).filter((item) => item.decision === "approve").length;
  }
  return status;
}
