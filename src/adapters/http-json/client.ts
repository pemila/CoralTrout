/**
 * 出站 HTTP 适配：只做协议层的事。
 *
 * - **不跟随重定向**：3xx 直接失败。跟随会让初始目标的凭据被带到新主机上。
 * - **超时由调用方给定**：闸门传入工具声明的 timeout_ms。
 * - **不重试**：重试属于业务幂等协议，由上层按业务操作键决定。
 */
export interface DispatchInput {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
  timeoutMs: number;
}

export interface DispatchResult {
  status: number;
  body: unknown;
}

export class DispatchError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DispatchError";
    this.code = code;
  }
}

export async function httpDispatch(input: DispatchInput): Promise<DispatchResult> {
  const init: RequestInit = {
    method: input.method,
    headers: input.headers,
    redirect: "manual",
    signal: AbortSignal.timeout(input.timeoutMs),
  };
  if (input.body !== null) init.body = input.body;

  const response = await fetch(input.url, init);

  if (response.status >= 300 && response.status < 400) {
    // 先把连接用完，避免泄漏；但绝不跟随。
    await response.body?.cancel();
    throw new DispatchError("redirect_rejected", `下游返回 ${response.status}，拒绝跟随重定向`);
  }

  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (text === "") return { status: response.status, body: null };

  if (contentType.includes("json")) {
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      throw new DispatchError("invalid_json", "下游声明的 JSON 无法解析");
    }
  }
  return { status: response.status, body: text };
}
