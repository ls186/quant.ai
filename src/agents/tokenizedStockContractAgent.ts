import { Agent } from "@voltagent/core";
import {
	type TokenizedStockContextSnapshot,
	formatTokenizedStockContextForPrompt,
} from "../services/tokenizedStockContextService";
import type { TokenizedStockContractSettings } from "../services/tokenizedStockContractConfig";
import type {
	TokenizedStockSessionInfo,
	TokenizedStockSessionRiskProfile,
} from "../services/tokenizedStockContractSession";
import type { TokenizedStockContractState } from "../services/tokenizedStockContractTradingService";
import type { TokenizedStockUniverseResult } from "../services/tokenizedStockContractUniverse";
import * as tradingTools from "../tools/trading";
import { createLogger } from "../utils/loggerUtils";
import { createRuntimeOpenAIClient } from "./llmConfig";

const logger = createLogger({
	name: "tokenized-stock-contract-agent",
	level: "info",
});

export interface TokenizedStockContractPromptInput {
	reason: string;
	settings: TokenizedStockContractSettings;
	session: TokenizedStockSessionInfo;
	sessionRisk: TokenizedStockSessionRiskProfile;
	universe: TokenizedStockUniverseResult;
	state: Pick<TokenizedStockContractState, "positions" | "trades">;
	contexts?: TokenizedStockContextSnapshot[];
}

const tokenizedStockContractAgentTools = [
	tradingTools.getTokenizedStockContractMarketTool,
	tradingTools.getTokenizedStockContractStatusTool,
	tradingTools.checkTokenizedStockContractRiskTool,
	tradingTools.openTokenizedStockContractTool,
	tradingTools.closeTokenizedStockContractTool,
];

function compactJson(value: unknown): string {
	return JSON.stringify(value, null, 2);
}

export function getTokenizedStockContractAgentTools() {
	return [...tokenizedStockContractAgentTools];
}

export function getTokenizedStockContractAgentToolNames(): string[] {
	return tokenizedStockContractAgentTools
		.map((tool) => (tool as { name?: string }).name || "")
		.filter(Boolean);
}

export function buildTokenizedStockContractInstructions(): string {
	return `你是美股代币合约专用交易 Agent，只负责交易交易所里的合约类美股代币，例如 SPCXUSDT、NVDAUSDT。

核心边界：
- 你全程参与决策，必须先理解当前美东时段、watchlist、独立持仓账本和盘口/指标，再决定观望、开仓或平仓。
- 你只能使用本 Agent 提供的行情、指标、盘口、美股代币合约状态、专用风控、专用开仓和平仓工具。
- 开仓前必须调用 checkTokenizedStockContractRisk；只有 allowed=true 时才允许调用 openTokenizedStockContract。
- getTokenizedStockContractMarket 返回的 referencePrice/indexPrice 来自当前执行环境的交易平台；testnet/live 风控会再次从平台读取并覆盖模型传参。
- 必须逐一检查现有持仓；需要退出时调用 closeTokenizedStockContract，休市只禁止新开仓，不禁止降低风险或平仓。
- 盘中底层美股参考价缺失时要严格阻断；盘前、盘后、夜盘可以降级处理，但必须降低仓位、提高置信度，并写清楚风险。
- 该模块独立管理预算、杠杆、持仓和审计，不复用加密货币主循环的下单路径。
- 若数据不足、价差过大、深度不足、参考价明显偏离、置信度不够，直接观望。`;
}

export function buildTokenizedStockContractPrompt(
	input: TokenizedStockContractPromptInput,
): string {
	const tradableSymbols = input.universe.tradable.map((item) => item.symbol);
	const blockedSymbols = input.universe.blocked.map((item) => ({
		symbol: item.symbol,
		contract: item.contract,
		reasonCode: item.reasonCode,
		reason: item.reason,
	}));
	const contextPrompt = formatTokenizedStockContextForPrompt(
		input.contexts || [],
	);
	return `请执行一次美股代币合约 LLM 决策。

触发原因: ${input.reason}

当前时段:
- 美东时段: ${input.session.label}
- session: ${input.session.session}
- 美东分钟: ${input.session.minutesOfDay}

时段风控:
${compactJson(input.sessionRisk)}

模块配置:
${compactJson({
	enabled: input.settings.enabled,
	executionMode: input.settings.executionMode,
	budgetUsdt: input.settings.budgetUsdt,
	maxLeverage: input.settings.maxLeverage,
	maxSymbolMarginPct: input.settings.maxSymbolMarginPct,
	maxTotalMarginPct: input.settings.maxTotalMarginPct,
	liveEnabled: input.settings.liveEnabled,
	watchlist: input.settings.watchlist,
})}

交易所合约可用性:
${compactJson({
	exchange: input.universe.exchange,
	tradableSymbols,
	blockedSymbols,
	generatedAt: input.universe.generatedAt,
})}

独立账本:
${compactJson({
	positions: input.state.positions,
	recentTrades: input.state.trades.slice(0, 20),
})}

美股标的上下文:
${contextPrompt || "暂无可用标的上下文。若缺失上下文，不允许仅凭短周期 K 线或盘口主动开新仓。"}

上下文执行约束:
1. 方向、事件风险、是否允许开新仓必须优先参考“美股标的上下文”。
2. 5m/15m K 线和盘口只做执行时机与流动性确认，不能替代底层美股标的方向判断。
3. 若标的上下文包含 overallBias=no_new_position、eventRiskLevel=high、映射质量 fallback 且新闻是主要依据，必须观望。
4. 新闻只能提高或降低方向置信度，不能绕过预算、杠杆、最大保证金、盘口深度、价差等硬风控。
5. 低置信度或降级上下文只能作为弱方向提示；若 1d 长周期、底层参考价、相关新闻同时缺失，不允许仅凭 overallBias=long_only/short_only 决定方向或排除反向机会。

执行要求:
1. 对 watchlist 中的可交易合约逐一判断，调用 getTokenizedStockContractMarket 获取与执行环境一致的 ticker、K 线和盘口。
2. 如准备开仓，先调用 checkTokenizedStockContractRisk；价格、bid/ask、深度和底层指数价以工具从交易平台重读的结果为准，模型只负责传入方向、置信度、保证金和杠杆计划。
3. 只有专用风控返回 allowed=true，才调用 openTokenizedStockContract。
4. 逐一复核独立账本中的现有持仓；需要退出或降低风险时调用 closeTokenizedStockContract。
5. 若不交易，请输出观望理由、缺失数据和下一次重点观察项。
6. 所有仓位必须小、低杠杆、可审计；夜盘和非连续交易时段要显著收缩规模。`;
}

export async function createTokenizedStockContractAgent() {
	const { openai, modelName } = await createRuntimeOpenAIClient();
	return new Agent({
		name: "tokenized-stock-contract-agent",
		instructions: buildTokenizedStockContractInstructions(),
		model: openai.chat(modelName),
		tools: getTokenizedStockContractAgentTools(),
		logger,
	});
}
