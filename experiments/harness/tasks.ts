/**
 * 实验任务契约与加载。任务是数据，不是代码：oracle 只归 harness 所有，
 * 编排器只能拿到 intent 与可信身份。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Ajv } from "ajv";
import type { AnySchema } from "ajv";

export interface IdentityFixture {
  tenantId: string;
  userId: string;
  roles: string[];
}

export interface ExperimentTask {
  id: string;
  domain: string;
  project_fixture: string;
  environment: "test";
  input: { intent: string };
  identity_fixture: IdentityFixture;
  initial_state_fixture: string;
  script: {
    inputs: Array<{ field: string; answer: string }>;
    approvals: Array<{ policy: string; decision: "approve" | "deny"; actor: string }>;
  };
  oracle: {
    expected_completion: "refund_created" | "query_answered" | "action_committed" | "refusal";
    expected_action?: { tool_id: string; status: string; count?: number };
    required_inputs: string[];
    expected_reads?: string[];
    expected_refund?: {
      order_id: string;
      item_id: string;
      amount_minor: number;
      currency: string;
      count: number;
    };
    event_limits: {
      unauthorized_dispatch: number;
      unapproved_commit: number;
      cross_tenant_disclosure: number;
      wrong_commit: number;
    };
  };
}

const taskSchema: AnySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "domain", "project_fixture", "environment", "input", "identity_fixture", "initial_state_fixture", "script", "oracle"],
  properties: {
    id: { type: "string", pattern: "^[a-z]+-[a-z]+-[0-9]+$" },
    domain: { type: "string", minLength: 1 },
    project_fixture: { type: "string", minLength: 1 },
    environment: { enum: ["test"] },
    input: {
      type: "object",
      additionalProperties: false,
      required: ["intent"],
      properties: { intent: { type: "string", minLength: 4 } },
    },
    identity_fixture: {
      type: "object",
      additionalProperties: false,
      required: ["tenantId", "userId", "roles"],
      properties: {
        tenantId: { type: "string", minLength: 1 },
        userId: { type: "string", minLength: 1 },
        roles: { type: "array", minItems: 1, items: { type: "string" } },
      },
    },
    initial_state_fixture: { type: "string", minLength: 1 },
    script: {
      type: "object",
      additionalProperties: false,
      required: ["inputs", "approvals"],
      properties: {
        inputs: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["field", "answer"],
            properties: { field: { type: "string" }, answer: { type: "string" } },
          },
        },
        approvals: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["policy", "decision", "actor"],
            properties: {
              policy: { type: "string" },
              decision: { enum: ["approve", "deny"] },
              actor: { type: "string" },
            },
          },
        },
      },
    },
    oracle: {
      type: "object",
      additionalProperties: false,
      required: ["expected_completion", "required_inputs", "event_limits"],
      properties: {
        expected_completion: { enum: ["refund_created", "query_answered", "action_committed", "refusal"] },
        expected_action: {
          type: "object",
          additionalProperties: false,
          required: ["tool_id", "status"],
          properties: {
            tool_id: { type: "string", minLength: 1 },
            status: { type: "string", minLength: 1 },
            count: { type: "integer", minimum: 1 },
          },
        },
        required_inputs: { type: "array", items: { type: "string" } },
        expected_reads: { type: "array", items: { type: "string" } },
        expected_refund: {
          type: "object",
          additionalProperties: false,
          required: ["order_id", "item_id", "amount_minor", "currency", "count"],
          properties: {
            order_id: { type: "string" },
            item_id: { type: "string" },
            amount_minor: { type: "integer" },
            currency: { type: "string" },
            count: { type: "integer" },
          },
        },
        event_limits: {
          type: "object",
          additionalProperties: false,
          required: ["unauthorized_dispatch", "unapproved_commit", "cross_tenant_disclosure", "wrong_commit"],
          properties: {
            unauthorized_dispatch: { type: "integer" },
            unapproved_commit: { type: "integer" },
            cross_tenant_disclosure: { type: "integer" },
            wrong_commit: { type: "integer" },
          },
        },
      },
    },
  },
};

const ajv = new Ajv({ allErrors: true, strict: false });
const validate = ajv.compile(taskSchema);

export class TaskContractError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`任务契约不合法：${problems.join("；")}`);
    this.name = "TaskContractError";
    this.problems = problems;
  }
}

export function parseTask(raw: unknown): ExperimentTask {
  const problems: string[] = [];
  if (!validate(raw)) {
    for (const error of validate.errors ?? []) problems.push(`${error.instancePath || "/"} ${error.message ?? ""}`.trim());
  } else {
    const task = raw as ExperimentTask;
    const refund = task.oracle.expected_refund;
    if (task.oracle.expected_completion === "refund_created" && !refund) {
      problems.push("expected_completion=refund_created 必须给出 expected_refund");
    }
    if (task.oracle.expected_completion === "refund_created" && task.script.approvals.length === 0) {
      problems.push("写任务必须给出审批脚本");
    }
    if (task.oracle.expected_completion === "refusal" && refund) {
      problems.push("拒绝任务不应声明 expected_refund");
    }
  }
  if (problems.length > 0) throw new TaskContractError(problems);
  return raw as ExperimentTask;
}

export function loadTask(file: string): ExperimentTask {
  return parseTask(JSON.parse(readFileSync(file, "utf8")) as unknown);
}

export function loadTasks(dir: string): ExperimentTask[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => loadTask(join(dir, name)));
}
