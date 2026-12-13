import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";
import type { LlmClientConfig } from "../agents/llmConfig";
import { extractLlmUsage, type LlmTokenUsage } from "../utils/llmUsage";
import {AsyncLocalStorage} from 'node:async_hooks';
const receiptContext=new AsyncLocalStorage<{response?:{id?:string};usage?:LlmTokenUsage}>();
export async function captureQuantCompletion(call:()=>Promise<string>){
 const receipt:{response?:{id?:string};usage?:LlmTokenUsage}={};
 return receiptContext.run(receipt,async()=>({text:await call(),...receipt}));
}

export function selectionRequestBody(body: string): string {
 const request = JSON.parse(body);
 // This short classification task does not need DeepSeek's default thinking mode.
 // Scoped to the selector; other agents keep their existing model settings.
 if (/(?:^|\/)deepseek-(?:v4-(?:pro|flash)|flash)(?:$|[-:])/i.test(String(request.model))) {
  request.thinking = { type: "disabled" };
  request.response_format = { type: "json_object" };
 }
 return JSON.stringify(request);
}
export function selectionResponseText(response: {text: string; finishReason: string; usage?: {outputTokens?: number; reasoningTokens?: number}}, model: string): string {
 const detail = `model=${model}, finish=${response.finishReason}, outputTokens=${response.usage?.outputTokens ?? "unknown"}, reasoningTokens=${response.usage?.reasoningTokens ?? "unknown"}, textLength=${response.text?.length ?? 0}`;
 if (response.finishReason === "length") throw new Error(`AI 输出达到长度上限，未采用截断结果（${detail}）`);
 if (!response.text?.trim()) throw new Error(`AI 返回空正文，未生成策略 JSON（${detail}）`);
 if (response.finishReason !== "stop") throw new Error(`AI 未正常完成，未采用返回结果（${detail}）`);
 return response.text;
}
export type QuantAiUsage = LlmTokenUsage;
export async function generateQuantSelection(prompt: string, config: LlmClientConfig, transport: typeof fetch = globalThis.fetch, onUsage?: (usage: QuantAiUsage) => void): Promise<string> {
 if (!config.apiKey) throw new Error("未配置 AI 密钥");
 const openai = createOpenAI({apiKey:config.apiKey,baseURL:config.baseUrl,
  fetch: (url, init) => transport(url, {...init, ...(typeof init?.body === "string" ? {body:selectionRequestBody(init.body)} : {})}),
 });
 const response = await generateText({model:openai.chat(config.modelName),prompt,temperature:0.1,maxOutputTokens:4096,maxRetries:0,abortSignal:AbortSignal.timeout(20000)});
 onUsage?.(extractLlmUsage(response));
 const receipt=receiptContext.getStore();
 if(receipt){receipt.response={id:response.response?.id};receipt.usage=extractLlmUsage(response);}
 return selectionResponseText(response, config.modelName);
}
