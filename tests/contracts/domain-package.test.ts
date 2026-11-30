import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv } from "ajv";
import {
  domainPackageProblems,
  domainPackageSchema,
  type DomainPackage,
} from "../../src/contracts/domain-package.ts";

const dir = join(import.meta.dirname, "..", "..", "examples", "domain-packages");
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));

function load(file: string): DomainPackage {
  return JSON.parse(readFileSync(join(dir, file), "utf8")) as DomainPackage;
}

test("样例域配置包：四份都存在且通过 schema", () => {
  assert.deepEqual(files.sort(), ["booking.json", "commerce.json", "operations.json", "procurement.json"]);

  const ajv = new Ajv({ allErrors: true, strict: true });
  const validate = ajv.compile(domainPackageSchema);
  for (const file of files) {
    const ok = validate(load(file));
    assert.equal(ok, true, `${file} 校验失败：${JSON.stringify(validate.errors)}`);
  }
});

test("样例域配置包：写工具必须声明业务键幂等与核对方式", () => {
  for (const file of files) {
    assert.deepEqual(domainPackageProblems(load(file)), [], `${file} 存在契约问题`);
  }
});

test("采购域不暴露审批与付款能力", () => {
  const pkg = load("procurement.json");
  const forbidden = pkg.tools.filter((t) => /approve|payment|pay_|payout/.test(t.id));
  assert.deepEqual(forbidden.map((t) => t.id), [], "采购域不得出现审批或付款工具");
});

test("缺少反例的配置包会被拒绝", () => {
  const broken = load("commerce.json") as unknown as { tools: Array<Record<string, unknown>> };
  delete broken.tools[0]!["counterexample"];

  const ajv = new Ajv({ allErrors: true, strict: true });
  const validate = ajv.compile(domainPackageSchema);
  assert.equal(validate(broken), false);
  assert.ok(validate.errors?.some((e) => e.params["missingProperty"] === "counterexample"));
});

test("写工具缺少 business_key 时契约检查失败", () => {
  const pkg = load("commerce.json");
  const create = pkg.tools.find((t) => t.id === "create_refund");
  assert.ok(create);
  create.idempotency = { mode: "none" };
  assert.ok(domainPackageProblems(pkg).some((p) => p.includes("business_key")));
});
