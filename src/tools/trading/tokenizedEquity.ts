import { createTool } from "@voltagent/core";
import { z } from "zod";
import {
	buyTokenizedEquityPaper,
	getTokenizedEquityPaperState,
	getTokenizedEquityRisk,
	sellTokenizedEquityPaper,
} from "../../services/paperTradingService";
import {
	normalizeTokenizedEquitySymbol,
	XStocksClient,
} from "../../services/xstocksClient";
import {
	getTokenizedEquityAutoPolicy,
	getTokenizedEquityHealth,
	getTokenizedEquityReference,
} from "../../services/tokenizedEquityDataSyncService";
import {
	getTokenizedEquityRebalancePolicy,
	getTokenizedEquityRebalancePreview,
} from "../../services/tokenizedEquityRebalanceService";

const tokenizedSymbolSchema = z
	.string()
	.transform((value) => normalizeTokenizedEquitySymbol(value))
	.refine((symbol) => /^[A-Z0-9]{1,12}x$/.test(symbol), {
		message: "xStocks symbol 格式应类似 AAPLx/NVDAx/SPYx",
	});

export const getTokenizedEquityInfoTool = createTool({
	name: "getTokenizedEquityInfo",
	description:
		"读取 xStocks 代币化股票/ETF 的资产信息、底层符号、交易状态和 multiplier。只读工具，不会下单。",
	parameters: z.object({
		symbol: tokenizedSymbolSchema.describe("xStocks 符号，例如 AAPLx"),
	}),
	execute: async ({ symbol }) => {
		const client = await XStocksClient.create();
		const [asset, quote, proof] = await Promise.all([
			client.getAsset(symbol),
			client.getQuote(symbol),
			client.getProofOfReserves(symbol).catch(() => undefined),
		]);
		return {
			assetClass: "tokenized_equity_spot",
			instrument: asset,
			quote,
			proofOfReserves: proof,
			liveTradingImplemented: false,
			note: "第一版仅支持 xStocks 公共数据和影子账户，不做真实下单。",
		};
	},
});

export const getTokenizedEquityQuoteTool = createTool({
	name: "getTokenizedEquityQuote",
	description:
		"读取 xStocks 代币化股票/ETF 的最新 indicative quote 和 multiplier。只读工具，不会下单。",
	parameters: z.object({
		symbol: tokenizedSymbolSchema.describe("xStocks 符号，例如 NVDAx"),
	}),
	execute: async ({ symbol }) => {
		const client = await XStocksClient.create();
		return client.getQuote(symbol);
	},
});

export const getTokenizedEquityReferenceTool = createTool({
	name: "getTokenizedEquityReference",
	description:
		"读取代币化股票底层股票/ETF 的参考价，用于 xStocks 偏离风控。只读工具，不会下单。",
	parameters: z.object({
		symbol: tokenizedSymbolSchema.describe("xStocks 符号，例如 AAPLx"),
	}),
	execute: async ({ symbol }) => getTokenizedEquityReference(symbol),
});

export const getTokenizedEquityHealthTool = createTool({
	name: "getTokenizedEquityHealth",
	description:
		"读取代币化股票数据健康状态，包括 quote、底层参考价、偏离、储备证明、系统状态和自动影子准入原因。",
	parameters: z.object({
		symbol: tokenizedSymbolSchema.optional().describe("可选 xStocks 符号，例如 AAPLx"),
	}),
	execute: async ({ symbol }) => getTokenizedEquityHealth(symbol),
});

export const getTokenizedEquityAutoPolicyTool = createTool({
	name: "getTokenizedEquityAutoPolicy",
	description:
		"读取代币化股票影子自动执行策略，包括 watchlist、最低等级、单笔金额、冷却和参考价要求。只读工具。",
	parameters: z.object({}),
	execute: async () => getTokenizedEquityAutoPolicy(),
});

export const getTokenizedEquityRebalancePolicyTool = createTool({
	name: "getTokenizedEquityRebalancePolicy",
	description:
		"读取代币化股票目标权重与再平衡建议策略。该工具只返回 suggest_only 配置，不会执行买卖。",
	parameters: z.object({}),
	execute: async () => getTokenizedEquityRebalancePolicy(),
});

export const getTokenizedEquityRebalancePreviewTool = createTool({
	name: "getTokenizedEquityRebalancePreview",
	description:
		"生成代币化股票组合调仓建议预览，展示增配/减仓/保持和阻断原因。只读工具，不会调用买入或卖出。",
	parameters: z.object({
		refresh: z
			.boolean()
			.optional()
			.describe("是否刷新 xStocks 与参考价快照后再生成建议"),
	}),
	execute: async ({ refresh }) =>
		getTokenizedEquityRebalancePreview({ refresh: !!refresh }),
});

export const getTokenizedEquityRiskTool = createTool({
	name: "getTokenizedEquityRisk",
	description:
		"检查代币化股票影子买入前的配置、储备证明、multiplier、价格偏离和组合敞口风控。",
	parameters: z.object({
		symbol: tokenizedSymbolSchema.describe("xStocks 符号，例如 AAPLx"),
		amountUsdt: z.number().positive().default(100).describe("计划影子买入金额"),
		referencePrice: z
			.number()
			.positive()
			.optional()
			.describe("可选底层股票参考价，用于价格偏离检查"),
	}),
	execute: async ({ symbol, amountUsdt, referencePrice }) =>
		getTokenizedEquityRisk({ symbol, amountUsdt, referencePrice }),
});

export const buyTokenizedEquityPaperTool = createTool({
	name: "buyTokenizedEquityPaper",
	description:
		"在影子账户买入 xStocks 代币化股票现货。固定 1x、多头现货语义，不允许做空，不会真实下单。",
	parameters: z.object({
		symbol: tokenizedSymbolSchema.describe("xStocks 符号，例如 AAPLx"),
		amountUsdt: z.number().positive().describe("影子买入金额，单位 USD/USDT"),
		strategy: z.string().optional().describe("影子策略账户，默认 balanced"),
		referencePrice: z
			.number()
			.positive()
			.optional()
			.describe("可选底层股票参考价，用于价格偏离检查"),
		reason: z.string().optional().describe("买入原因"),
		idempotencyKey: z
			.string()
			.optional()
			.describe("重复信号去重键，例如扫描信号 ID"),
	}),
	execute: async ({ symbol, amountUsdt, strategy, referencePrice, reason, idempotencyKey }) =>
		buyTokenizedEquityPaper({
			symbol,
			amountUsdt,
			strategy,
			referencePrice,
			reason,
			idempotencyKey,
			source: "agent_tokenized_equity_tool",
			metadata: { tool: "buyTokenizedEquityPaper" },
		}),
});

export const sellTokenizedEquityPaperTool = createTool({
	name: "sellTokenizedEquityPaper",
	description:
		"在影子账户卖出/调仓 xStocks 代币化股票现货。不会真实下单，不支持 short。",
	parameters: z.object({
		symbol: tokenizedSymbolSchema.describe("xStocks 符号，例如 NVDAx"),
		strategy: z.string().optional().describe("影子策略账户，默认匹配全部策略"),
		quantity: z.number().positive().optional().describe("可选卖出 token 数量"),
		amountUsdt: z.number().positive().optional().describe("可选按金额卖出"),
		percent: z
			.number()
			.min(0)
			.max(100)
			.optional()
			.describe("可选按持仓百分比卖出，100 表示全卖"),
		reason: z.string().optional().describe("卖出/调仓原因"),
	}),
	execute: async ({ symbol, strategy, quantity, amountUsdt, percent, reason }) =>
		sellTokenizedEquityPaper({
			symbol,
			strategy,
			quantity,
			amountUsdt,
			percent,
			reason,
			source: "agent_tokenized_equity_tool",
			metadata: { tool: "sellTokenizedEquityPaper" },
		}),
});

export const getTokenizedEquityPaperStateTool = createTool({
	name: "getTokenizedEquityPaperState",
	description:
		"查看代币化股票影子组合、持仓、流水和敞口。不包含真实账户资产。",
	parameters: z.object({}),
	execute: async () => getTokenizedEquityPaperState({ tradesLimit: 50 }),
});
