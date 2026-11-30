import { test } from "node:test";
import assert from "node:assert/strict";
import { Ajv } from "ajv";
import { domainPackageProblems, domainPackageSchema } from "../../src/contracts/domain-package.ts";
import { importOpenApi, importOpenApiText } from "../../src/import/openapi.ts";

const spec = {
  openapi: "3.0.3",
  info: { title: "会议室预订", description: "最小示例" },
  servers: [{ url: "https://booking.example.test" }],
  paths: {
    "/rooms": {
      get: { operationId: "listRooms", summary: "列出会议室" },
    },
    "/rooms/{roomId}": {
      get: {
        operationId: "getRoom",
        summary: "查单个会议室",
        parameters: [{ name: "roomId", in: "path", required: true, schema: { type: "string" } }],
      },
    },
    "/bookings": {
      post: {
        operationId: "createBooking",
        summary: "创建预约",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/BookingInput",
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      BookingInput: {
        type: "object",
        required: ["room_id", "start_at"],
        properties: {
          room_id: { type: "string" },
          start_at: { type: "string" },
          attendees: { type: "integer", minimum: 1 },
        },
      },
    },
  },
};

test("OpenAPI：路径与方法转成工具，path 参数必填，requestBody 合并进 schema", () => {
  const result = importOpenApi(spec);
  const ids = result.pkg.tools.map((tool) => tool.id);
  assert.deepEqual(ids, ["list_rooms", "get_room", "create_booking"]);
  assert.equal(result.endpoint, "https://booking.example.test");

  const getRoom = result.pkg.tools.find((tool) => tool.id === "get_room");
  assert.deepEqual(getRoom?.input_schema["required"], ["roomId"]);

  const create = result.pkg.tools.find((tool) => tool.id === "create_booking");
  assert.equal(create?.effect, "write");
  assert.deepEqual((create?.input_schema["required"] as string[]).sort(), ["room_id", "start_at"]);
  assert.equal((create?.input_schema["properties"] as Record<string, unknown>)["attendees"] !== undefined, true);
  assert.equal(create?.target?.method, "POST");
});

test("OpenAPI：写工具缺幂等与核对方式时不编造，直接列入问题并挡住保存", () => {
  const result = importOpenApi(spec);
  assert.ok(result.problems.some((item) => item.includes("create_booking") && item.includes("idempotency")));
  assert.ok(result.problems.some((item) => item.includes("create_booking") && item.includes("reconciliation")));

  const ajv = new Ajv({ allErrors: true, strict: true });
  const validate = ajv.compile(domainPackageSchema);
  // schema 本身允许缺 idempotency，但业务规则会拦下来
  assert.equal(validate(result.pkg), true);
  assert.ok(domainPackageProblems(result.pkg).some((item) => item.includes("idempotency")));
});

test("OpenAPI：用 x-control-plane 补齐幂等与核对后可发布", () => {
  const extended = structuredClone(spec) as Record<string, unknown> & { paths: Record<string, Record<string, Record<string, unknown>>> };
  extended["x-control-plane"] = { domain_id: "meeting_room", version: "0.2.0" };
  extended.paths["/bookings"]!["post"]!["x-control-plane"] = {
    idempotency: { mode: "business_key", key_fields: ["room_id", "start_at"] },
    reconciliation: "getRoom：按时段核对是否已占用",
    reconcile_tool_id: "get_room",
    counterexample: "同一会议室同时间重复提交，形成两条预约",
    intent: "在指定会议室预约时段，冲突由服务端判定",
    approval: "single",
  };

  const result = importOpenApi(extended);
  assert.equal(result.pkg.domain_id, "meeting-room");
  assert.equal(result.pkg.version, "0.2.0");
  assert.deepEqual(domainPackageProblems(result.pkg), []);

  const create = result.pkg.tools.find((tool) => tool.id === "create_booking");
  assert.equal(create?.idempotency?.mode, "business_key");
  assert.equal(create?.reconcile_tool_id, "get_room");
});

test("OpenAPI：非 JSON 文本给出可读错误", () => {
  assert.throws(() => importOpenApiText("openapi: 3.0.0"), /必须是 JSON/);
});

test("OpenAPI：旧版扩展在根节点或操作中均提示更名", () => {
  assert.throws(
    () => importOpenApi({ ...spec, "x-grouper": { identity: "shared_credential" } }),
    /OpenAPI 根节点.*x-control-plane/,
  );
  const legacyOperation = {
    ...spec,
    paths: {
      "/rooms": { get: { operationId: "listRooms", "x-grouper": { identity: "shared_credential" } } },
    },
  };
  assert.throws(() => importOpenApi(legacyOperation), /GET \/rooms.*x-control-plane/);
});
