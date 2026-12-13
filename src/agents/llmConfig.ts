import { createOpenAI } from "@ai-sdk/openai";
import { isIP } from "node:net";
import { getRuntimeString } from "../utils/runtimeConfig";

const DEFAULT_AI_MODEL_NAME = "deepseek/deepseek-v3.2-exp";
const DEFAULT_OPENAI_BASE_URL = "https://openrouter.ai/api/v1";

export interface LlmClientConfig {
  apiKey: string;
  baseUrl: string;
  modelName: string;
}

function nonEmpty(value: string | undefined, fallback: string): string {
  const trimmed = (value || "").trim();
  return trimmed || fallback;
}

export function getLlmConfigFromEnv(): LlmClientConfig {
  return {
    apiKey: (process.env.OPENAI_API_KEY || "").trim(),
    baseUrl: nonEmpty(process.env.OPENAI_BASE_URL, DEFAULT_OPENAI_BASE_URL),
    modelName: nonEmpty(process.env.AI_MODEL_NAME, DEFAULT_AI_MODEL_NAME),
  };
}

/** Read configuration without changing the running process (diagnostics/previews). */
export async function readRuntimeLlmConfig(): Promise<LlmClientConfig> {
  const modelName = nonEmpty(
    await getRuntimeString("AI_MODEL_NAME", process.env.AI_MODEL_NAME || DEFAULT_AI_MODEL_NAME),
    DEFAULT_AI_MODEL_NAME,
  );
  const baseUrl = nonEmpty(
    await getRuntimeString("OPENAI_BASE_URL", process.env.OPENAI_BASE_URL || DEFAULT_OPENAI_BASE_URL),
    DEFAULT_OPENAI_BASE_URL,
  );
  const apiKey = (
    await getRuntimeString("OPENAI_API_KEY", process.env.OPENAI_API_KEY || "")
  ).trim();

  return { apiKey, baseUrl, modelName };
}

export async function loadRuntimeLlmConfig(): Promise<LlmClientConfig> {
  const { apiKey, baseUrl, modelName } = await readRuntimeLlmConfig();
  process.env.AI_MODEL_NAME = modelName;
  process.env.OPENAI_BASE_URL = baseUrl;
  process.env.OPENAI_API_KEY = apiKey;

  return { apiKey, baseUrl, modelName };
}

export function normalizeLlmTestBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        url.port || isIP(host) || !host.includes(".") || host.endsWith(".") ||
        /\.(localhost|local|internal)$/i.test(host)) return undefined;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export function isAllowedLlmTestBaseUrl(value: string): boolean {
  const trustedUrls = [
    DEFAULT_OPENAI_BASE_URL,
    "https://api.openai.com/v1",
    "https://api.deepseek.com",
    "https://api.deepseek.com/v1",
    ...(process.env.LLM_TEST_ALLOWED_BASE_URLS || "").split(","),
  ];
  return trustedUrls.some((url) => normalizeLlmTestBaseUrl(url.trim()) === value);
}

export function createOpenAIClient(config: LlmClientConfig, fetchImplementation?: typeof globalThis.fetch) {
  return createOpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseUrl,
    fetch: fetchImplementation,
  });
}

export function createOpenAIClientFromEnv() {
  const config = getLlmConfigFromEnv();
  return {
    ...config,
    openai: createOpenAIClient(config),
  };
}

export async function createRuntimeOpenAIClient(snapshot?: LlmClientConfig) {
  const config = snapshot ? {...snapshot} : await loadRuntimeLlmConfig();
  return {
    ...config,
    openai: createOpenAIClient(config),
  };
}
