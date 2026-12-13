import "dotenv/config";
import path from "node:path";
import type { FetchBacktestDataResult } from "../src/backtesting/backtestDataService";
import type {
	BacktestDataSmokeReport,
	BacktestDataSmokeReportFormat,
	BacktestDataSmokeReportOptions,
} from "../src/backtesting/backtestDataSmokeReport";
import type {
	BacktestInput,
	IntelligentBacktestResult,
	OhlcvCandle,
} from "../src/backtesting/intelligentBacktest";

const currentMaxListeners = process.getMaxListeners();
if (currentMaxListeners > 0 && currentMaxListeners < 50)
	process.setMaxListeners(50);

interface CliOptions {
	symbol: string;
	timeframe: string;
	timeframeMinutes: number;
	limit: number;
	csv?: string;
	savePath?: string;
	reportOut?: string;
	format: BacktestDataSmokeReportFormat;
	runBacktest: boolean;
	minCandles: number;
	minFundingCoveragePct: number;
	maxStaleHours?: number;
	maxGapHours: number;
	maxGaps: number;
	quiet: boolean;
}

interface RuntimeModules {
	fetchAndSaveBacktestData: (options: {
		symbol: string;
		timeframe: string;
		limit: number;
		savePath?: string;
		mergeExisting?: boolean;
		minLimit?: number;
		minRequiredCandles?: number;
	}) => Promise<FetchBacktestDataResult>;
	getDefaultBacktestCsvPath: (symbol: string, timeframe: string) => string;
	loadCandlesFromCsvFile: (filePath: string) => OhlcvCandle[];
	buildBacktestDataSmokeReport: (
		candles: OhlcvCandle[],
		options: BacktestDataSmokeReportOptions,
	) => BacktestDataSmokeReport;
	formatBacktestDataSmokeMarkdown: (report: BacktestDataSmokeReport) => string;
	writeBacktestDataSmokeReport: (
		filePath: string,
		report: BacktestDataSmokeReport,
		format?: BacktestDataSmokeReportFormat,
	) => void;
	runIntelligentBacktest: (
		input: BacktestInput,
	) => Promise<IntelligentBacktestResult>;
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
	const symbol = readArg("symbol") || "BTC_USDT";
	const timeframe = readArg("timeframe") || "15m";
	const format = parseFormat(readArg("format"));
	return {
		symbol,
		timeframe,
		timeframeMinutes: timeframeToMinutes(timeframe),
		limit: Number.parseInt(readArg("limit") || "300", 10),
		csv: readArg("csv"),
		savePath: readArg("save"),
		reportOut: readArg("out"),
		format,
		runBacktest: hasFlag("run-backtest"),
		minCandles: Number.parseInt(readArg("min-candles") || "200", 10),
		minFundingCoveragePct: Number.parseFloat(
			readArg("min-funding-coverage") || "0.8",
		),
		maxStaleHours: readArg("max-stale-hours")
			? Number.parseFloat(readArg("max-stale-hours") || "")
			: undefined,
		maxGapHours: Number.parseFloat(readArg("max-gap-hours") || "6"),
		maxGaps: Number.parseInt(readArg("max-gaps") || "20", 10),
		quiet: hasFlag("quiet") || (format === "json" && !hasFlag("verbose")),
	};
}

function parseFormat(value?: string): BacktestDataSmokeReportFormat {
	return String(value || "markdown").toLowerCase() === "json"
		? "json"
		: "markdown";
}

async function loadRuntimeModules(
	options: CliOptions,
): Promise<RuntimeModules> {
	if (options.quiet) {
		process.env.NOF1_LOG_LEVEL = process.env.NOF1_LOG_LEVEL || "error";
	}
	const [dataService, smokeReport, intelligentBacktest] = await Promise.all([
		import("../src/backtesting/backtestDataService"),
		import("../src/backtesting/backtestDataSmokeReport"),
		import("../src/backtesting/intelligentBacktest"),
	]);
	return {
		fetchAndSaveBacktestData: dataService.fetchAndSaveBacktestData,
		getDefaultBacktestCsvPath: dataService.getDefaultBacktestCsvPath,
		loadCandlesFromCsvFile: dataService.loadCandlesFromCsvFile,
		buildBacktestDataSmokeReport: smokeReport.buildBacktestDataSmokeReport,
		formatBacktestDataSmokeMarkdown:
			smokeReport.formatBacktestDataSmokeMarkdown,
		writeBacktestDataSmokeReport: smokeReport.writeBacktestDataSmokeReport,
		runIntelligentBacktest: intelligentBacktest.runIntelligentBacktest,
	};
}

function buildDefaultSmokeCsvPath(
	getDefaultBacktestCsvPath: RuntimeModules["getDefaultBacktestCsvPath"],
	symbol: string,
	timeframe: string,
): string {
	const base = getDefaultBacktestCsvPath(symbol, timeframe);
	const dataCacheRoot = path.dirname(path.dirname(path.dirname(base)));
	return path.resolve(
		dataCacheRoot,
		"backtest-smoke",
		path.basename(path.dirname(base)),
		path.basename(base),
	);
}

async function loadSmokeCandles(
	options: CliOptions,
	runtime: RuntimeModules,
): Promise<{
	candles: OhlcvCandle[];
	source: "csv" | "exchange";
	filePath?: string;
}> {
	if (options.csv) {
		return {
			candles: runtime.loadCandlesFromCsvFile(options.csv),
			source: "csv",
			filePath: path.resolve(options.csv),
		};
	}
	const fetched = await runtime.fetchAndSaveBacktestData({
		symbol: options.symbol,
		timeframe: options.timeframe,
		limit: options.limit,
		savePath:
			options.savePath ||
			buildDefaultSmokeCsvPath(
				runtime.getDefaultBacktestCsvPath,
				options.symbol,
				options.timeframe,
			),
		mergeExisting: false,
		minLimit: Math.min(50, Math.max(1, options.limit)),
		minRequiredCandles: Math.min(50, Math.max(1, options.limit)),
	});
	return {
		candles: fetched.candles,
		source: "exchange",
		filePath: fetched.savedPath,
	};
}

async function maybeRunBacktest(
	options: CliOptions,
	candles: OhlcvCandle[],
	runtime: RuntimeModules,
): Promise<IntelligentBacktestResult | undefined> {
	if (!options.runBacktest) return undefined;
	if (candles.length < 200) {
		throw new Error(
			"轻量回测至少需要 200 根 K 线；可增大 --limit 或先只做数据 smoke。",
		);
	}
	return runtime.runIntelligentBacktest({
		symbol: options.symbol,
		candles,
		timeframeMinutes: options.timeframeMinutes,
		horizonBars: Number.parseInt(readArg("horizon-bars") || "4", 10),
		feeRate: Number.parseFloat(readArg("fee-rate") || "0.0005"),
		minTrades: Number.parseInt(readArg("min-trades") || "5", 10),
		minWinRate: Number.parseFloat(readArg("min-win-rate") || "0.4"),
		minProfitFactor: Number.parseFloat(readArg("min-profit-factor") || "0.8"),
		minExpectancyPct: Number.parseFloat(readArg("min-expectancy") || "-0.2"),
		topN: Number.parseInt(readArg("top") || "5", 10),
		maxGridSeeds: Number.parseInt(readArg("max-grid-seeds") || "24", 10),
		useLlm: hasFlag("llm"),
		apply: false,
	});
}

async function main() {
	const options = parseOptions();
	const runtime = await loadRuntimeModules(options);
	const loaded = await loadSmokeCandles(options, runtime);
	let backtestResult: IntelligentBacktestResult | undefined;
	let backtestError: string | undefined;
	try {
		backtestResult = await maybeRunBacktest(options, loaded.candles, runtime);
	} catch (error) {
		backtestError = String((error as Error)?.message || error);
	}
	const report = runtime.buildBacktestDataSmokeReport(loaded.candles, {
		symbol: options.symbol,
		timeframeMinutes: options.timeframeMinutes,
		source: loaded.source,
		filePath: loaded.filePath,
		minCandles: options.minCandles,
		minFundingCoveragePct: options.minFundingCoveragePct,
		maxStaleHours: options.maxStaleHours,
		maxGapHours: options.maxGapHours,
		maxGaps: options.maxGaps,
		backtestResult,
		backtestError,
	});
	if (options.reportOut) {
		runtime.writeBacktestDataSmokeReport(
			options.reportOut,
			report,
			options.format,
		);
		console.log(`回测数据 Smoke 报告已写入: ${options.reportOut}`);
		if (!report.passed) process.exitCode = 2;
		return;
	}
	if (options.format === "json") {
		console.log(JSON.stringify(report, null, 2));
		if (!report.passed) process.exitCode = 2;
		return;
	}
	console.log(runtime.formatBacktestDataSmokeMarkdown(report));
	if (!report.passed) process.exitCode = 2;
}

function timeframeToMinutes(timeframe: string): number {
	const match = String(timeframe || "15m").match(/^(\d+)(m|h)$/);
	if (!match) return 15;
	const value = Number.parseInt(match[1], 10);
	return match[2] === "h" ? value * 60 : value;
}

main().catch((error) => {
	console.error("回测数据 Smoke 验证失败:", error);
	process.exit(1);
});
