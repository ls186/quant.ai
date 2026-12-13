import fs from "node:fs";
import path from "node:path";
import type {
	BacktestDiagnostics,
	BacktestMonteCarloValidation,
	IntelligentBacktestResult,
	OhlcvCandle,
} from "./intelligentBacktest";
import { analyzeBacktestDataHealth } from "./intelligentBacktest";

export interface BacktestDataSmokeReportOptions {
	symbol: string;
	timeframeMinutes: number;
	source: "csv" | "exchange";
	filePath?: string;
	minCandles?: number;
	minFundingCoveragePct?: number;
	maxStaleHours?: number;
	maxGapHours?: number;
	maxGaps?: number;
	backtestResult?: IntelligentBacktestResult;
	backtestError?: string;
}

export interface BacktestDataSmokeCheck {
	name: string;
	passed: boolean;
	severity: "error" | "warning" | "info";
	message: string;
	actual?: number | string;
	expected?: number | string;
}

export interface BacktestDataSmokeBacktestSummary {
	selectedName: string;
	qualityPassed: boolean;
	qualityReasons: string[];
	candidates: number;
	trades: number;
	winRate: number;
	expectancyPct: number;
	profitFactor: number;
	score: number;
	applied: boolean;
	monteCarloValidation?: BacktestMonteCarloValidation;
}

export interface BacktestDataSmokeReport {
	generatedAt: string;
	symbol: string;
	timeframeMinutes: number;
	source: "csv" | "exchange";
	filePath?: string;
	passed: boolean;
	checks: BacktestDataSmokeCheck[];
	health: BacktestDiagnostics["dataHealth"];
	backtest?: BacktestDataSmokeBacktestSummary;
	backtestError?: string;
}

export type BacktestDataSmokeReportFormat = "json" | "markdown";

export function buildBacktestDataSmokeReport(
	candles: OhlcvCandle[],
	options: BacktestDataSmokeReportOptions,
): BacktestDataSmokeReport {
	const timeframeMinutes = Math.max(
		1,
		Math.floor(Number(options.timeframeMinutes) || 15),
	);
	const health = analyzeBacktestDataHealth(candles, timeframeMinutes);
	const minCandles = Math.max(1, Math.floor(Number(options.minCandles) || 200));
	const minFundingCoveragePct = clampNumber(
		options.minFundingCoveragePct ?? 0.8,
		0,
		1,
	);
	const maxStaleHours = Math.max(
		0.1,
		Number.isFinite(Number(options.maxStaleHours))
			? Number(options.maxStaleHours)
			: Math.max(2, timeframeMinutes / 30),
	);
	const maxGapHours = Math.max(0.01, Number(options.maxGapHours || 6));
	const maxGaps = Math.max(0, Math.floor(Number(options.maxGaps ?? 20)));
	const checks: BacktestDataSmokeCheck[] = [
		buildCandleCountCheck(health, minCandles),
		buildStaleCheck(health, maxStaleHours),
		buildGapSizeCheck(health, maxGapHours),
		buildGapCountCheck(health, maxGaps),
		buildFundingCoverageCheck(health, minFundingCoveragePct),
	];
	const backtest = options.backtestResult
		? summarizeBacktestResult(options.backtestResult)
		: undefined;
	if (backtest) checks.push(buildBacktestQualityCheck(backtest));
	if (options.backtestError)
		checks.push(buildBacktestExecutionCheck(options.backtestError));

	return {
		generatedAt: new Date().toISOString(),
		symbol: options.symbol,
		timeframeMinutes,
		source: options.source,
		filePath: options.filePath,
		passed: checks.every((check) => check.severity !== "error" || check.passed),
		checks,
		health,
		backtest,
		backtestError: options.backtestError,
	};
}

export function formatBacktestDataSmokeMarkdown(
	report: BacktestDataSmokeReport,
): string {
	const lines: string[] = [];
	lines.push("# 回测数据 Smoke 报告");
	lines.push("");
	lines.push(`生成时间：${report.generatedAt}`);
	lines.push(`标的：${report.symbol}`);
	lines.push(`周期：${report.timeframeMinutes}m`);
	lines.push(
		`来源：${report.source === "exchange" ? "交易所拉取" : "CSV 文件"}`,
	);
	if (report.filePath) lines.push(`文件：${report.filePath}`);
	lines.push(`结果：${report.passed ? "通过" : "未通过"}`);
	lines.push("");
	lines.push("## 数据健康");
	lines.push("");
	lines.push(`- K线数量：${report.health.candles}`);
	lines.push(
		`- 时间范围：${report.health.startTime || "--"} 至 ${report.health.endTime || "--"}`,
	);
	lines.push(
		`- 连续片段：${report.health.segments} 段，最大片段 ${report.health.largestSegmentCandles} 根`,
	);
	lines.push(`- 新鲜度：${formatNumber(report.health.staleHours, 2)} 小时`);
	lines.push(
		`- 断档：${report.health.gaps} 处，最大 ${formatNumber(report.health.maxGapMs / 3_600_000, 2)} 小时`,
	);
	lines.push(
		`- 资金费率覆盖：${report.health.fundingRateCandles}/${report.health.candles}，${formatPct(report.health.fundingRateCoveragePct)}`,
	);
	lines.push("");
	lines.push("## 检查项");
	lines.push("");
	lines.push("| 检查 | 级别 | 结果 | 说明 |");
	lines.push("| --- | --- | --- | --- |");
	for (const check of report.checks) {
		lines.push(
			`| ${escapeMarkdownCell(check.name)} | ${check.severity} | ${check.passed ? "通过" : "未通过"} | ${escapeMarkdownCell(check.message)} |`,
		);
	}
	if (report.health.warnings.length > 0) {
		lines.push("");
		lines.push("## 数据告警");
		lines.push("");
		for (const warning of report.health.warnings) lines.push(`- ${warning}`);
	}
	if (report.health.gapDetails.length > 0) {
		lines.push("");
		lines.push("## 断档明细");
		lines.push("");
		for (const gap of report.health.gapDetails) {
			lines.push(
				`- ${gap.from} -> ${gap.to}，约 ${formatNumber(gap.gapHours, 2)} 小时`,
			);
		}
	}
	if (report.backtest) {
		lines.push("");
		lines.push("## 轻量回测");
		lines.push("");
		lines.push(`- 方案：${report.backtest.selectedName}`);
		lines.push(
			`- 质量门槛：${report.backtest.qualityPassed ? "通过" : "未通过"}`,
		);
		lines.push(`- 候选数：${report.backtest.candidates}`);
		lines.push(`- 交易：${report.backtest.trades}`);
		lines.push(`- 胜率：${formatPct(report.backtest.winRate)}`);
		lines.push(`- 期望：${formatNumber(report.backtest.expectancyPct, 3)}%`);
		lines.push(`- PF：${formatNumber(report.backtest.profitFactor, 2)}`);
		lines.push(`- 评分：${formatNumber(report.backtest.score, 2)}`);
		if (report.backtest.monteCarloValidation?.enabled) {
			const monteCarlo = report.backtest.monteCarloValidation;
			lines.push(
				`- 蒙特卡洛：${monteCarlo.stable ? "稳定" : "不稳定"}，P10 ${formatNumber(monteCarlo.p10TotalReturnPct, 3)}%，亏损概率 ${formatPct(monteCarlo.lossProbability)}，P90回撤 ${formatNumber(monteCarlo.p90MaxDrawdownPct, 3)}%`,
			);
		}
		if (report.backtest.qualityReasons.length > 0) {
			lines.push("");
			for (const reason of report.backtest.qualityReasons)
				lines.push(`- ${reason}`);
		}
	}
	if (report.backtestError) {
		lines.push("");
		lines.push("## 轻量回测失败");
		lines.push("");
		lines.push(`- ${report.backtestError}`);
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
}

export function writeBacktestDataSmokeReport(
	filePath: string,
	report: BacktestDataSmokeReport,
	format: BacktestDataSmokeReportFormat = inferReportFormat(filePath),
): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const content =
		format === "json"
			? `${JSON.stringify(report, null, 2)}\n`
			: formatBacktestDataSmokeMarkdown(report);
	fs.writeFileSync(filePath, content, "utf8");
}

function buildCandleCountCheck(
	health: BacktestDiagnostics["dataHealth"],
	minCandles: number,
): BacktestDataSmokeCheck {
	return {
		name: "K线数量",
		passed: health.candles >= minCandles,
		severity: "error",
		message: `${health.candles} / ${minCandles}`,
		actual: health.candles,
		expected: minCandles,
	};
}

function buildStaleCheck(
	health: BacktestDiagnostics["dataHealth"],
	maxStaleHours: number,
): BacktestDataSmokeCheck {
	return {
		name: "数据新鲜度",
		passed: health.staleHours <= maxStaleHours,
		severity: "error",
		message: `${formatNumber(health.staleHours, 2)}小时 / ${formatNumber(maxStaleHours, 2)}小时`,
		actual: Number(health.staleHours.toFixed(4)),
		expected: Number(maxStaleHours.toFixed(4)),
	};
}

function buildGapSizeCheck(
	health: BacktestDiagnostics["dataHealth"],
	maxGapHours: number,
): BacktestDataSmokeCheck {
	const actual = health.maxGapMs / 3_600_000;
	return {
		name: "最大断档",
		passed: actual <= maxGapHours,
		severity: "error",
		message: `${formatNumber(actual, 2)}小时 / ${formatNumber(maxGapHours, 2)}小时`,
		actual: Number(actual.toFixed(4)),
		expected: Number(maxGapHours.toFixed(4)),
	};
}

function buildGapCountCheck(
	health: BacktestDiagnostics["dataHealth"],
	maxGaps: number,
): BacktestDataSmokeCheck {
	return {
		name: "断档数量",
		passed: health.gaps <= maxGaps,
		severity: "error",
		message: `${health.gaps} / ${maxGaps}`,
		actual: health.gaps,
		expected: maxGaps,
	};
}

function buildFundingCoverageCheck(
	health: BacktestDiagnostics["dataHealth"],
	minFundingCoveragePct: number,
): BacktestDataSmokeCheck {
	return {
		name: "资金费率覆盖",
		passed:
			health.candles === 0 ||
			health.fundingRateCoveragePct >= minFundingCoveragePct,
		severity: "warning",
		message: `${formatPct(health.fundingRateCoveragePct)} / ${formatPct(minFundingCoveragePct)}`,
		actual: Number(health.fundingRateCoveragePct.toFixed(4)),
		expected: Number(minFundingCoveragePct.toFixed(4)),
	};
}

function buildBacktestQualityCheck(
	backtest: BacktestDataSmokeBacktestSummary,
): BacktestDataSmokeCheck {
	return {
		name: "轻量回测质量门槛",
		passed: backtest.qualityPassed,
		severity: "error",
		message: backtest.qualityPassed
			? "质量门槛通过"
			: backtest.qualityReasons.join("；") || "质量门槛未通过",
	};
}

function buildBacktestExecutionCheck(error: string): BacktestDataSmokeCheck {
	return {
		name: "轻量回测执行",
		passed: false,
		severity: "error",
		message: error,
	};
}

function summarizeBacktestResult(
	result: IntelligentBacktestResult,
): BacktestDataSmokeBacktestSummary {
	const metrics = result.selected.metrics;
	return {
		selectedName: result.selected.proposal.name,
		qualityPassed: Boolean(result.qualityGate?.passed),
		qualityReasons: result.qualityGate?.reasons || [],
		candidates: result.candidates.length,
		trades: metrics.trades,
		winRate: metrics.winRate,
		expectancyPct: metrics.expectancyPct,
		profitFactor: metrics.profitFactor,
		score: metrics.score,
		applied: Boolean(result.applied),
		monteCarloValidation: result.selected.monteCarloValidation,
	};
}

function clampNumber(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.max(min, Math.min(max, value));
}

function formatNumber(value: number, digits: number): string {
	return Number.isFinite(value) ? value.toFixed(digits) : "0";
}

function formatPct(value: number): string {
	return `${((Number.isFinite(value) ? value : 0) * 100).toFixed(1)}%`;
}

function escapeMarkdownCell(value: string): string {
	return value.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function inferReportFormat(filePath: string): BacktestDataSmokeReportFormat {
	return path.extname(filePath).toLowerCase() === ".json" ? "json" : "markdown";
}
