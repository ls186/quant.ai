import { generateText } from "ai";
import { createOpenAIClient, readRuntimeLlmConfig } from "../agents/llmConfig";
import { selectionRequestBody } from "../quant/aiCompletion";
import { extractLlmUsage } from "../utils/llmUsage";

// Keep this transport local to portfolio decisions. Other agents share credentials,
// but can still use their own reasoning and tool-call settings.
export async function completePortfolio(
	prompt: string,
	expiresAt: number,
	transport: typeof fetch = globalThis.fetch,
) {
	const config = await readRuntimeLlmConfig();
	if (!config.apiKey) throw Error("missing_api_key");
	let thinkingDisabled = false;
	const openai = createOpenAIClient(config, (url, init) => {
		if (typeof init?.body !== "string") throw Error("invalid_portfolio_body");
		const body = JSON.parse(selectionRequestBody(init.body));
		thinkingDisabled = body.thinking?.type === "disabled";
		body.response_format = { type: "json_object" };
		return transport(url, { ...init, body: JSON.stringify(body) });
	});
	const started = Date.now(),
		remaining = expiresAt - started;
	if (!(remaining > 0)) throw Error("expired");
	const settings = { temperature: 0.1, maxOutputTokens: 4096, maxRetries: 0 };
	const response = await generateText({
		model: openai.chat(config.modelName),
		...settings,
		abortSignal: AbortSignal.timeout(Math.min(remaining, 60000)),
		prompt,
	});
	return {
		text: response.text,
		model: config.modelName,
		finishReason: response.finishReason,
		usage: {
			...extractLlmUsage(response),
			latencyMs: Date.now() - started,
			...settings,
			finishReason: response.finishReason,
			responseFormat: "json_object",
			thinkingDisabled,
		},
	};
}
