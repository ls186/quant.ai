const GATE_ID_KEYS = new Set(["id", "order_id", "trade_id", "auto_order_id", "batch_id"]);
const TOKEN = /"(?:\\.|[^"\\])*"(?:\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/**
 * Quote integer ID fields before JSON.parse so 64-bit Gate IDs never lose precision
 * or require BigInt serialization.
 */
export function parseGateSignedJson(text: string): any {
  let key: string | null = null;
  return JSON.parse(
    text.replace(TOKEN, (token) => {
      if (token[0] === '"') {
        key = token.endsWith(":") ? token.slice(1, token.lastIndexOf('"')) : null;
        return token;
      }
      const quote =
        key !== null &&
        GATE_ID_KEYS.has(key) &&
        /^-?\d+$/.test(token) &&
        !Number.isSafeInteger(Number(token));
      key = null;
      return quote ? `"${token}"` : token;
    }),
  );
}

/**
 * Gate V4 futures custom order `text` MUST start with `t-` and be <= 28 bytes total,
 * containing only ASCII letters, digits, underscores, dots, or hyphens.
 */
export function encodeGateClientOrderId(clientOrderId: string): string {
  const trimmed = String(clientOrderId || "").trim();
  if (!trimmed) {
    throw new Error("Gate clientOrderId 不能为空");
  }
  const wired = trimmed.startsWith("t-") ? trimmed : `t-${trimmed}`;
  if (Buffer.byteLength(wired, "utf8") > 28) {
    throw new Error(`Gate clientOrderId 超过 28 字节上限: ${wired}`);
  }
  if (!/^t-[A-Za-z0-9_.-]{1,26}$/.test(wired)) {
    throw new Error(`Gate clientOrderId 包含非法字符: ${wired}`);
  }
  return wired;
}

export function decodeGateClientOrderId(text: unknown): string {
  const raw = String(text ?? "").trim();
  if (!raw || raw === "-" || raw === "web" || raw === "api" || raw === "app") return "";
  return raw.startsWith("t-") ? raw.slice(2) : raw;
}
