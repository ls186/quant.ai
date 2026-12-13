import { createTool } from "@voltagent/core";
import { z } from "zod";
import {
	getTokenizedStockContractSettings,
	normalizeTokenizedStockContract,
} from "../../services/tokenizedStockContractConfig";
import {
	createExchangeClient,
	createExchangeClientForExecutionMode,
} from "../../services/exchangeClient";
import {
	classifyTokenizedStockSession,
	getSessionRiskProfile,
} from "../../services/tokenizedStockContractSession";
import {
	evaluateTokenizedStockContractRisk,
	executeTokenizedStockContractClose,
	executeTokenizedStockContractOpen,
	getTokenizedStockContractState,
	resolveTokenizedStockContractTrustedMarket,
	type TokenizedStockContractMarketInput,
} from "../../services/tokenizedStockContractTradingService";

const sideSchema = z.enum(["long", "short"]);

const marketInputSchema = z.object({
	symbol: z.string().describe("美股代币合约符号，例如 SPAXUSDT"),
	side: sideSchema.describe("合约方向，支持 long/short"),
	leverage: z.number().min(1).max(10).describe("杠杆倍数，仍会受模块低杠杆上限约束"),
	marginUsdt: z.number().positive().describe("本次计划使用的保证金，单位 USDT"),
	confidence: z
		.number()
		.min(0)
		.max(1)
		.describe("LLM 对本次交易计划的置信度，0-1"),
	price: z.number().positive().describe("合约最新价格"),
	bid: z.number().positive().optional().describe("买一价，用于价差风控"),
	ask: z.number().positive().optional().describe("卖一价，用于价差风控"),
	depthUsdt: z.number().positive().optional().describe("可成交订单簿深度，单位 USDT"),
	referencePrice: z
		.number()
		.positive()
		.optional()
		.describe("底层美股参考价，盘中缺失会被硬风控拦截"),
	referenceStale: z
		.boolean()
		.optional()
		.describe("底层参考价是否过期；夜盘会降级为警告"),
	referenceAgeMinutes: z.number().nonnegative().optional(),
});

function toMarket(input: z.infer<typeof marketInputSchema>): TokenizedStockContractMarketInput {
	return {
		price: input.price,
		bid: input.bid,
		ask: input.ask,
		depthUsdt: input.depthUsdt,
		referencePrice: input.referencePrice,
		referenceStale: input.referenceStale,
		referenceAgeMinutes: input.referenceAgeMinutes,
	};
}

export const getTokenizedStockContractMarketTool = createTool({
	name: "getTokenizedStockContractMarket",
	description:
		"从美股代币合约当前 executionMode 对应的交易所环境读取可信 ticker、盘口和 K 线，不会下单。",
	parameters: z.object({
		symbol: z.string().describe("美股代币合约符号，例如 SPCXUSDT"),
		interval: z.enum(["1m", "3m", "5m", "15m", "30m", "1h", "4h", "1d"]).default("5m"),
		limit: z.number().int().min(20).max(200).default(100),
	}),
	execute: async ({ symbol, interval, limit }) => {
		const settings = await getTokenizedStockContractSettings();
		const client = settings.executionMode === "dry_run"
			? createExchangeClient()
			: createExchangeClientForExecutionMode(settings.executionMode);
		const normalized = normalizeTokenizedStockContract(symbol);
		const [ticker, orderBook, candles] = await Promise.all([
			client.getFuturesTicker(normalized.contract),
			client.getOrderBook(normalized.contract, 10),
			client.getFuturesCandles(normalized.contract, interval, limit),
		]);
		const referencePrice = Number(
			ticker?.indexPrice ?? ticker?.index_price ?? 0,
		);
		return {
			symbol: normalized.symbol,
			contract: normalized.contract,
			executionMode: settings.executionMode,
			referencePrice:
				Number.isFinite(referencePrice) && referencePrice > 0
					? referencePrice
					: undefined,
			referenceStale: !(Number.isFinite(referencePrice) && referencePrice > 0),
			referenceSource: "exchange_index",
			ticker,
			orderBook,
			candles,
		};
	},
});

export const getTokenizedStockContractStatusTool = createTool({
	name: "getTokenizedStockContractStatus",
	description:
		"读取美股代币合约模块状态、当前美东交易时段、时段风控参数、独立持仓账本和模块配置。只读工具，不会下单。",
	parameters: z.object({}),
	execute: async () => {
		const session = classifyTokenizedStockSession();
		return {
			settings: await getTokenizedStockContractSettings(),
			session,
			sessionRisk: getSessionRiskProfile(session),
			state: await getTokenizedStockContractState({ refreshMarket: true }),
		};
	},
});

export const checkTokenizedStockContractRiskTool = createTool({
	name: "checkTokenizedStockContractRisk",
	description:
		"检查 SPAXUSDT 等美股代币合约开仓前的白名单、预算、杠杆、时段、价差、深度、底层参考价和 LLM 置信度风控。testnet/live 会重新读取交易所可信行情，不采信模型传入的价格与参考价。只读工具，不会下单。",
	parameters: marketInputSchema,
	execute: async (input) => {
		const settings = await getTokenizedStockContractSettings();
		let market = toMarket(input);
		let marketDataError: string | undefined;
		if (settings.executionMode !== "dry_run") {
			try {
				market = await resolveTokenizedStockContractTrustedMarket(input.symbol);
			} catch (error) {
				marketDataError =
					error instanceof Error ? error.message : String(error);
				// 中文注释：可信行情失败时使用空行情触发硬阻断，不能降级采信 LLM 参数。
				market = { price: 0 };
			}
		}
		const risk = await evaluateTokenizedStockContractRisk({
			symbol: input.symbol,
			side: input.side,
			leverage: input.leverage,
			marginUsdt: input.marginUsdt,
			confidence: input.confidence,
			market,
		});
		return marketDataError ? { ...risk, marketDataError } : risk;
	},
});

export const closeTokenizedStockContractTool = createTool({
	name: "closeTokenizedStockContract",
	description:
		"按 positionId 对美股代币合约持仓执行 reduceOnly 平仓，可全平或部分平仓。平仓不受新开仓时段限制。",
	parameters: z.object({
		positionId: z.string().min(1).describe("独立账本中的持仓 ID"),
		percent: z.number().positive().max(100).default(100).describe("平仓比例，1-100"),
		price: z.number().positive().optional().describe("仅供 dry_run 记账使用的平仓价"),
		llmDecisionId: z.string().optional().describe("LLM 决策 ID"),
		idempotencyKey: z.string().optional().describe("平仓幂等键"),
		reason: z.string().optional().describe("平仓理由摘要"),
	}),
	execute: async (input) =>
		executeTokenizedStockContractClose({
			positionId: input.positionId,
			percent: input.percent,
			price: input.price,
			source: "agent_tokenized_stock_contract_tool",
			llmDecisionId: input.llmDecisionId,
			idempotencyKey: input.idempotencyKey,
		}),
});

export const openTokenizedStockContractTool = createTool({
	name: "openTokenizedStockContract",
	description:
		"开仓美股代币合约，必须先通过模块专用风控；dry_run/testnet/live 由 TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE 控制，不复用加密合约主交易循环。",
	parameters: marketInputSchema.extend({
		llmDecisionId: z.string().optional().describe("LLM 决策 ID，用于审计追踪"),
		idempotencyKey: z.string().optional().describe("信号/决策去重键，防止重复开仓"),
		reason: z.string().optional().describe("LLM 交易理由摘要"),
	}),
	execute: async (input) =>
		executeTokenizedStockContractOpen({
			symbol: input.symbol,
			side: input.side,
			leverage: input.leverage,
			marginUsdt: input.marginUsdt,
			confidence: input.confidence,
			market: toMarket(input),
			source: "agent_tokenized_stock_contract_tool",
			llmDecisionId: input.llmDecisionId,
			idempotencyKey: input.idempotencyKey,
		}),
});
