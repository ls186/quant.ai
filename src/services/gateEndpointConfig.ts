const LIVE_REST_HOST = "https://api.gateio.ws";
const TESTNET_REST_HOST = "https://api-testnet.gateapi.io";
const LIVE_WS_URL = "wss://fx-ws.gateio.ws/v4/ws/usdt";
const TESTNET_WS_URL = "wss://ws-testnet.gate.com/v4/ws/futures/usdt";

const ALLOWED_LIVE_REST_HOSTS = new Set(["api.gateio.ws"]);
const ALLOWED_TESTNET_REST_HOSTS = new Set(["api-testnet.gateapi.io", "fx-api-testnet.gateio.ws"]);

function validateRestBaseUrl(raw: string | undefined, testnet: boolean, fallback: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Gate REST base URL: ${trimmed}`);
  }
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`Unsafe Gate REST base URL: ${trimmed}`);
  }
  const allowed = testnet ? ALLOWED_TESTNET_REST_HOSTS : ALLOWED_LIVE_REST_HOSTS;
  if (!allowed.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Untrusted Gate ${testnet ? "testnet" : "live"} REST host: ${parsed.hostname}`);
  }
  return parsed.origin;
}

export function gatePrivateRestBaseUrl(testnet: boolean, env: Record<string, string | undefined> = process.env): string {
  return validateRestBaseUrl(env.GATE_BASE_URL, testnet, testnet ? TESTNET_REST_HOST : LIVE_REST_HOST);
}

export function gatePublicRestBaseUrl(testnet: boolean, env: Record<string, string | undefined> = process.env): string {
  return validateRestBaseUrl(env.GATE_BASE_URL, testnet, testnet ? TESTNET_REST_HOST : LIVE_REST_HOST);
}

export function gatePublicWsUrl(testnet: boolean, env: Record<string, string | undefined> = process.env): string {
  const custom = String(env.GATE_WS_URL || "").trim();
  if (custom) return custom;
  return testnet ? TESTNET_WS_URL : LIVE_WS_URL;
}

export function gatePrivateWsUrl(testnet: boolean, env: Record<string, string | undefined> = process.env): string {
  const custom = String(env.GATE_PRIVATE_WS_URL || "").trim();
  if (custom) return custom;
  return testnet ? TESTNET_WS_URL : LIVE_WS_URL;
}
