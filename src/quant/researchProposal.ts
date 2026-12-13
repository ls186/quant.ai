import { STRATEGIES, type StrategyId } from "./strategies";
import { QUANT_RULE_PROFILES, validateResearchRules, type QuantEntryRules } from "./rules";

export type QuantRuleProposal = {
	name: string;
	hypothesis: string;
	strategy: StrategyId;
	rules: QuantEntryRules;
};

export function parseQuantRuleProposal(text: string, allowed: readonly StrategyId[]): QuantRuleProposal {
	if (text.length > 12000) throw new Error("规则提案过长");
	const value = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 4 ||
		Object.keys(value).some(key => !["name", "hypothesis", "strategy", "rules"].includes(key))) throw new Error("规则提案字段无效");
	if (typeof value.name !== "string" || !value.name.trim() || value.name.length > 80 ||
		typeof value.hypothesis !== "string" || !value.hypothesis.trim() || value.hypothesis.length > 600 ||
		!STRATEGIES.includes(value.strategy) || !allowed.includes(value.strategy)) throw new Error("提案名称、假设或策略无效");
	const rules = validateResearchRules(value.rules);
	const relevant = value.strategy === "trend_pullback" ? ["pullbackVolume"] : value.strategy === "range_reversion" ? ["reversionDeviation"] : ["breakoutVolume", "breakoutRange", "breakoutRangeAtr"];
	for (const key of Object.keys(rules) as Array<keyof QuantEntryRules>) {
		if (!relevant.includes(key) && rules[key] !== QUANT_RULE_PROFILES.standard[key]) throw new Error("提案不能修改未选择策略的参数");
	}
	return { name: value.name.trim(), hypothesis: value.hypothesis.trim(), strategy: value.strategy, rules };
}
