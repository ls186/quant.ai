export const LLM_TOKEN_FIELDS = ["inputTokens", "outputTokens", "totalTokens", "reasoningTokens", "cachedInputTokens"] as const;
export type LlmTokenField = typeof LLM_TOKEN_FIELDS[number];
export type LlmTokenUsage = Partial<Record<LlmTokenField, number>>;
export type LlmUsage = LlmTokenUsage & { scope: "all_steps" | "reported" | "unknown" };

/** Missing provider usage is unknown, never a zero-token request. */
export function normalizeLlmUsage(value: unknown): LlmTokenUsage {
  if (!value || typeof value !== "object") return {};
  const input = value as Record<string, unknown>, result: LlmTokenUsage = {};
  const aliases: Record<LlmTokenField, unknown> = {
    inputTokens: input.inputTokens ?? input.promptTokens ?? input.prompt_tokens,
    outputTokens: input.outputTokens ?? input.completionTokens ?? input.completion_tokens,
    totalTokens: input.totalTokens ?? input.total_tokens,
    reasoningTokens: input.reasoningTokens,
    cachedInputTokens: input.cachedInputTokens,
  };
  for (const field of LLM_TOKEN_FIELDS) {
    const count = aliases[field];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) result[field] = count;
  }
  if (result.totalTokens === undefined && result.inputTokens !== undefined && result.outputTokens !== undefined) {
    const total = result.inputTokens + result.outputTokens;
    if (Number.isSafeInteger(total)) result.totalTokens = total;
  }
  return result;
}

/** AI SDK usage is the last step; totalUsage accounts for the complete tool loop. */
export function extractLlmUsage(response: any): LlmUsage {
  const total = normalizeLlmUsage(response?.totalUsage);
  if (Array.isArray(response?.steps) && response.steps.length) {
    const steps = response.steps.map((step: any) => normalizeLlmUsage(step?.usage));
    const result: LlmTokenUsage = {};
    for (const field of LLM_TOKEN_FIELDS) {
      if (steps.every((step: LlmTokenUsage) => step[field] !== undefined)) {
        // SDK totalUsage treats a missing field in one step as zero; require full coverage first.
        const sum = total[field] ?? steps.reduce((value: number, step: LlmTokenUsage) => value + step[field]!, 0);
        if (Number.isSafeInteger(sum)) result[field] = sum;
      }
    }
    return {...result, scope:Object.keys(result).length ? "all_steps" : "unknown"};
  }
  if (Object.keys(total).length) return {...total, scope:"all_steps"};
  const reported = normalizeLlmUsage(response?.usage ?? response?.response?.usage);
  return {...reported, scope:Object.keys(reported).length ? "reported" : "unknown"};
}

/** An interrupted loop has no complete total; retain only fully covered observed-step fields. */
export function extractCompletedStepUsage(usages: readonly unknown[]) {
  const {scope: _scope, ...tokens} = extractLlmUsage({steps:usages.map(usage=>({usage}))});
  return {...tokens,scope:'completed_steps_only' as const,observedSteps:usages.length};
}
