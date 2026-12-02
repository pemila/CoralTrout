import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DomainPackage } from "../../src/contracts/domain-package.ts";

/**
 * 边界守卫：控制平面（src、apps）不认识任何具体业务域。
 *
 * 业务域的名字、字段名、ID 形态、动作说法都必须写在业务域配置包里；
 * 一旦这些知识回到 src/apps，就说明边界破了。
 */
const ROOT = join(import.meta.dirname, "..", "..");

const DOMAIN_WORDS = /订单|退款|退货|改约|物流|快递|告警|报销|采购|发票|会议室|预约|售后|申请单|配送/u;
const DOMAIN_IDENTIFIERS = /\b(order_id|refund_method|quote_id|request_id|invoice_id|reservation_id|slot_id)\b/;
const DOMAIN_ID_SHAPES = /\b(SO|BK|BX|FP)-[0-9]/;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const relative = `${dir}/${name}`;
    const stat = statSync(join(ROOT, relative));
    if (stat.isDirectory()) sources(relative, out);
    else if (name.endsWith(".ts")) out.push(relative);
  }
  return out;
}

/** 只检查代码行：整行注释与块注释不算。 */
function codeLines(file: string): string[] {
  const text = readFileSync(join(ROOT, file), "utf8");
  const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//g, "");
  return withoutBlocks
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .filter((line) => line.trim().length > 0);
}

test("控制平面代码里不出现任何具体业务域的词、字段名或 ID 形态", () => {
  const violations: string[] = [];
  for (const file of [...sources("src"), ...sources("apps")]) {
    codeLines(file).forEach((line, index) => {
      if (DOMAIN_WORDS.test(line) || DOMAIN_IDENTIFIERS.test(line) || DOMAIN_ID_SHAPES.test(line)) {
        violations.push(`${file}:${index + 1}  ${line.trim().slice(0, 120)}`);
      }
    });
  }
  assert.deepEqual(violations, [], `以下位置把业务域知识写进了控制平面：\n${violations.join("\n")}`);
});

test("业务域配置包自带路由、业务对象与字段名称", () => {
  const dir = "examples/domain-packages";
  const problems: string[] = [];
  for (const name of readdirSync(join(ROOT, dir)).filter((item) => item.endsWith(".json"))) {
    const pkg = JSON.parse(readFileSync(join(ROOT, dir, name), "utf8")) as DomainPackage;
    const routing = pkg.routing;
    if (!routing?.keywords?.length) problems.push(`${name}：缺少 routing.keywords`);
    if (!routing?.objects?.length) problems.push(`${name}：缺少 routing.objects`);
    for (const spec of routing?.objects ?? []) {
      for (const param of spec.id_params) {
        const declared = pkg.tools.some((tool) => {
          const properties = tool.input_schema?.["properties"];
          return properties !== undefined && Object.prototype.hasOwnProperty.call(properties, param);
        });
        if (!declared) problems.push(`${name}：对象 ${spec.kind} 的 ${param} 没有任何工具入参使用`);
      }
    }
    for (const tool of pkg.tools) {
      const properties = (tool.input_schema?.["properties"] ?? {}) as Record<string, Record<string, unknown>>;
      for (const [key, schema] of Object.entries(properties)) {
        if (typeof schema["title"] !== "string" || !schema["title"]) {
          problems.push(`${name}：${tool.id}.${key} 缺少 title，页面只能显示英文字段名`);
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});
