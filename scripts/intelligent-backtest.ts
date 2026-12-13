import "dotenv/config";
import path from "node:path";
import {
	loadCandlesFromCsv,
	runIntelligentBacktest,
	writeBacktestReport,
	type IntelligentBacktestResult,
} from "../src/backtesting/intelligentBacktest";

interface CliOptions {
	csv: string;
	symbol: string;
	timeframeMinutes: number;
	horizonBars: number;
	feeRate: number;
	minTrades: number;
	minWinRate: number;
	minProfitFactor: number;
	minExpectancyPct: number;
	topN: number;
	maxGridSeeds: number;
	useLlm: boolean;
	apply: boolean;
	out?: string;
}

function readArg(name: string): string | undefined {
	const prefix = `--${name}=`;
	const inline = process.argv.find((arg) => arg.startsWith(prefix));
	if (inline) return inline.slice(prefix.length);
	const index = process.argv.indexOf(`--${name}`);
	if (index >= 0) return process.argv[index + 1];
	return undefined;
}

function hasFlag(name: string): boolean {
	return process.argv.includes(`--${name}`);
}

function parseOptions(): CliOptions {
	const csv = readArg("csv") || path.resolve("data_cache", "BTCUSDT", "15m.csv");
	return {
		csv,
		symbol: readArg("symbol") || "BTC_USDT",
		timeframeMinutes: Number.parseInt(readArg("timeframe") || "15", 10),
		horizonBars: Number.parseInt(readArg("horizon-bars") || "4", 10),
		feeRate: Number.parseFloat(readArg("fee-rate") || "0.0005"),
		minTrades: Number.parseInt(readArg("min-trades") || "20", 10),
		minWinRate: Number.parseFloat(readArg("min-win-rate") || "0.52"),
		minProfitFactor: Number.parseFloat(readArg("min-profit-factor") || "1.2"),
		minExpectancyPct: Number.parseFloat(readArg("min-expectancy") || "0.05"),
		topN: Number.parseInt(readArg("top") || "10", 10),
		maxGridSeeds: Number.parseInt(readArg("max-grid-seeds") || process.env.INTELLIGENT_BACKTEST_MAX_GRID_SEEDS || "96", 10),
		useLlm: hasFlag("llm"),
		apply: hasFlag("apply"),
		out: readArg("out"),
	};
}

function pct(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

function printResult(result: IntelligentBacktestResult): void {
	console.log("\n=== 智能回测候选 Top ===");
	result.candidates.forEach((candidate, index) => {
		const m = candidate.metrics;
		console.log(
			[
				`#${index}`,
				candidate.proposal.name,
				`评分=${m.score.toFixed(2)}`,
				`交易=${m.trades}`,
				`胜率=${pct(m.winRate)}`,
				`期望=${m.expectancyPct.toFixed(3)}%`,
				`PF=${m.profitFactor.toFixed(2)}`,
				`回撤=${m.maxDrawdownPct.toFixed(2)}%`,
				`多/空=${m.longTrades}/${m.shortTrades}`,
			].join(" | "),
		);
	});

	if (result.llmDecision) {
		console.log("\n=== LLM 裁决 ===");
		console.log(`选择候选: #${result.llmDecision.selectedIndex}`);
		console.log(`理由: ${result.llmDecision.reason}`);
		if (result.llmDecision.warnings.length > 0) {
			console.log(`风险提示: ${result.llmDecision.warnings.join("；")}`);
		}
	}

	const selected = result.selected;
	console.log("\n=== 最终选择 ===");
	console.log(`方案: ${selected.proposal.name}`);
	console.log(`指标: 交易=${selected.metrics.trades}, 胜率=${pct(selected.metrics.winRate)}, 期望=${selected.metrics.expectancyPct.toFixed(3)}%, PF=${selected.metrics.profitFactor.toFixed(2)}, 最大回撤=${selected.metrics.maxDrawdownPct.toFixed(2)}%`);
	console.log("运行时参数:");
	console.log(JSON.stringify(selected.proposal.runtime, null, 2));
	console.log(result.qualityGate.passed ? "质量门槛: 通过" : `质量门槛: 未通过，${result.qualityGate.reasons.join("；")}`);
	console.log("过滤器链:");
	console.log(JSON.stringify(selected.proposal.filters, null, 2));
	console.log(result.applied ? "\n已写入 scanner_config 和 system_config。" : "\n未写入数据库；确认后可追加 --apply 应用。");
}

async function main() {
	const options = parseOptions();
	const candles = loadCandlesFromCsv(options.csv);
	console.log(`读取K线: ${options.csv}，数量=${candles.length}`);
	console.log(`参数: symbol=${options.symbol}, timeframe=${options.timeframeMinutes}m, horizonBars=${options.horizonBars}, llm=${options.useLlm}, apply=${options.apply}`);

	const result = await runIntelligentBacktest({
		symbol: options.symbol,
		candles,
		timeframeMinutes: options.timeframeMinutes,
		horizonBars: options.horizonBars,
		feeRate: options.feeRate,
		minTrades: options.minTrades,
		minWinRate: options.minWinRate,
		minProfitFactor: options.minProfitFactor,
		minExpectancyPct: options.minExpectancyPct,
		topN: options.topN,
		maxGridSeeds: options.maxGridSeeds,
		useLlm: options.useLlm,
		apply: options.apply,
	});

	printResult(result);
	if (options.out) {
		writeBacktestReport(options.out, result);
		console.log(`\n报告已写入: ${options.out}`);
	}
}

main().catch((error) => {
	console.error("智能回测失败:", error);
	process.exit(1);
});
