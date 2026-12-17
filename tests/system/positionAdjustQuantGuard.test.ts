import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const { resolvePositionMonitorOwnership, shouldBypassDynamicPositionAdjust } = await import("../../src/quant/executionContext");

// 1. 4H 中长线趋势引擎单：无论 pureRangeExitEnabled 开关状态，始终全量豁免动态仓位（防 1h 指标误加仓/减仓/低效强平）
const midTermIntent = JSON.stringify({
	midTermTrend4h: {
		strategy: "midterm_4h_ema20_gtx",
		adx14: 29.76,
		er20: 0.438,
		ema20: 58.27,
		stopPct: 0.0558,
		tpR: 3,
	},
});
assert.deepEqual(
	shouldBypassDynamicPositionAdjust({
		pureRangeExitEnabled: false,
		intentNote: midTermIntent,
		openedStrategy: "midterm_4h_ema20_gtx",
	}),
	{ bypass: true, reason: "midterm_4h_trend_engine" },
	"4H mid-term trend position must always bypass dynamic position adjust",
);
assert.deepEqual(
	shouldBypassDynamicPositionAdjust({
		pureRangeExitEnabled: true,
		intentNote: "",
		openedStrategy: "midterm_4h_ema20_gtx",
	}),
	{ bypass: true, reason: "midterm_4h_trend_engine" },
	"4H mid-term trend position identified by openedStrategy must bypass",
);

// 2. 15m Pure Exit 区间回归量化单：开启 QUANT_RANGE_PURE_EXIT_ENABLED 时必须全量豁免
const pureQuantIntent = JSON.stringify({
	multiQuant: {
		strategy: "range_reversion",
		exitPolicy: {
			stopPrice: 61.72,
			targetPrice: 60.15,
			maxHoldingHours: 2,
		},
	},
});
assert.deepEqual(
	shouldBypassDynamicPositionAdjust({
		pureRangeExitEnabled: true,
		intentNote: pureQuantIntent,
		openedStrategy: "multi_quant:range_reversion",
	}),
	{ bypass: true, reason: "pure_quant_range_exit" },
	"15m pure-exit range reversion position must bypass when QUANT_RANGE_PURE_EXIT_ENABLED=true",
);
assert.deepEqual(
	shouldBypassDynamicPositionAdjust({
		pureRangeExitEnabled: false,
		intentNote: pureQuantIntent,
		openedStrategy: "multi_quant:range_reversion",
	}),
	{ bypass: false },
	"15m range reversion should not bypass pure-exit guard when QUANT_RANGE_PURE_EXIT_ENABLED=false",
);

// 3. 普通 AI / 扫描器仓位：不受豁免，继续享受动态仓位管理
assert.deepEqual(
	shouldBypassDynamicPositionAdjust({
		pureRangeExitEnabled: true,
		intentNote: "AI 自主分析趋势突破做多",
		openedStrategy: "ai_autonomous",
	}),
	{ bypass: false },
	"AI / scanner managed positions must remain eligible for dynamic position adjust",
);

// 4. 统一持仓退出监控所有权矩阵校验
const own4h = resolvePositionMonitorOwnership({ pureRangeExitEnabled: true, intentNote: midTermIntent, openedStrategy: "midterm_4h_ema20_gtx" });
assert.deepEqual(own4h, {
	owner: "midterm_4h",
	allowGeneralPartialProfit: false,
	allowMidTerm4hTp1: true,
	allowTrailingStop: false,
	allowDynamicAdjust: false,
	allowGeneralSoftStopLoss: false,
	reason: "midterm_4h_trend_engine",
});
const own15m = resolvePositionMonitorOwnership({ pureRangeExitEnabled: true, intentNote: pureQuantIntent, openedStrategy: "multi_quant:range_reversion" });
assert.deepEqual(own15m, {
	owner: "quant_15m_pure",
	allowGeneralPartialProfit: false,
	allowMidTerm4hTp1: false,
	allowTrailingStop: false,
	allowDynamicAdjust: false,
	allowGeneralSoftStopLoss: false,
	reason: "pure_quant_range_exit",
});
const ownGeneral = resolvePositionMonitorOwnership({ pureRangeExitEnabled: true, intentNote: "AI", openedStrategy: "ai_autonomous" });
assert.deepEqual(ownGeneral, {
	owner: "general",
	allowGeneralPartialProfit: true,
	allowMidTerm4hTp1: false,
	allowTrailingStop: true,
	allowDynamicAdjust: true,
	allowGeneralSoftStopLoss: true,
});

// 5. 全部加密持仓监控器必须过滤美股永续独立台账持仓，禁止越权加仓/减仓/平仓
for (const monitorFile of [
	"stopLossMonitor.ts",
	"trailingStopMonitor.ts",
	"partialProfitMonitor.ts",
	"positionAdjustMonitor.ts",
]) {
	const src = readFileSync(path.resolve("src/scheduler", monitorFile), "utf8");
	assert.ok(
		src.includes("filterOutTokenizedStockExchangePositions("),
		`${monitorFile} must filter out tokenized stock exchange positions`,
	);
}

console.log("PASS positionAdjustQuantGuard: ownership matrix, 4H midterm, 15m pure-exit & US equity monitor isolation verified");
