import fs from "node:fs";
import path from "node:path";
import {
	getStrategySpecComparison,
	getStrategySpecLifecycle,
	getStrategySpecVersion,
} from "./backtestScheduler";

export interface StrategySpecAuditReportOptions {
	limit?: number;
	strategySpecId?: string;
	minTradeSamples?: number;
	minSignalSamples?: number;
	includeLifecycle?: boolean;
}

export interface StrategySpecAuditReport {
	generatedAt: string;
	limit: number;
	focusedStrategySpecId?: string;
	summary: {
		specs: number;
		applications: number;
		bestSpec?: StrategySpecAuditRow;
		currentApplication?: StrategySpecAuditApplication;
		warnings: string[];
	};
	comparison: StrategySpecAuditRow[];
	lifecycle: StrategySpecAuditApplication[];
	focusedSpec?: Record<string, unknown> | null;
}

export interface StrategySpecAuditRow {
	id: number;
	name: string;
	source: string;
	specHash: string;
	comparisonScore: number;
	applicationCount: number;
	lastAppliedAt?: string | null;
	lastSeenAt?: string | null;
	latestRun?: Record<string, unknown> | null;
	backtestMetrics: StrategySpecBacktestMetrics;
	tradePerformance: StrategySpecTradePerformance;
	signalReflection: StrategySpecSignalReflection;
}

export interface StrategySpecAuditApplication {
	id: number;
	createdAt: string;
	source: string;
	selectedName: string;
	strategySpecId?: number | null;
	strategySpecHash?: string | null;
	windowStart?: string | null;
	windowEnd?: string | null;
	isCurrent?: boolean;
	forced?: boolean;
	metrics: StrategySpecBacktestMetrics;
	tradePerformance: StrategySpecTradePerformance;
	signalReflection: StrategySpecSignalReflection;
}

export interface StrategySpecBacktestMetrics {
	trades: number;
	winRate: number;
	expectancyPct: number;
	profitFactor: number;
	maxDrawdownPct: number;
	score: number;
}

export interface StrategySpecTradePerformance {
	trades: number;
	winRate: number;
	netPnl: number;
	avgPnl: number;
	totalFees: number;
	profitFactor: number;
	attributionMode?: string;
	warnings: string[];
}

export interface StrategySpecSignalReflection {
	evaluated: number;
	accuracy: number;
	avgReturnPct: number;
	attributionMode?: string;
}

export type StrategySpecAuditReportFormat = "json" | "markdown";

export async function buildStrategySpecAuditReport(
	options: StrategySpecAuditReportOptions = {},
): Promise<StrategySpecAuditReport> {
	const limit = clampInt(options.limit, 1, 100, 30);
	const minTradeSamples = clampInt(options.minTradeSamples, 1, 500, 5);
	const minSignalSamples = clampInt(options.minSignalSamples, 1, 5000, 20);
	const [rawComparison, rawLifecycle, focusedSpec] = await Promise.all([
		getStrategySpecComparison(limit),
		options.includeLifecycle === false
			? Promise.resolve([])
			: getStrategySpecLifecycle(limit),
		options.strategySpecId
			? getStrategySpecVersion(options.strategySpecId)
			: Promise.resolve(undefined),
	]);
	const comparison = rawComparison.map(normalizeComparisonRow);
	const lifecycle = rawLifecycle.map(normalizeApplicationRow);
	const warnings = buildAuditWarnings({
		comparison,
		lifecycle,
		focusedSpec,
		focusedStrategySpecId: options.strategySpecId,
		minTradeSamples,
		minSignalSamples,
	});

	return {
		generatedAt: new Date().toISOString(),
		limit,
		focusedStrategySpecId: options.strategySpecId,
		summary: {
			specs: comparison.length,
			applications: lifecycle.length,
			bestSpec: comparison[0],
			currentApplication:
				lifecycle.find((item) => item.isCurrent) || lifecycle[0],
			warnings,
		},
		comparison,
		lifecycle,
		focusedSpec,
	};
}

export function formatStrategySpecAuditMarkdown(
	report: StrategySpecAuditReport,
): string {
	const lines: string[] = [];
	lines.push("# StrategySpec 审计报告");
	lines.push("");
	lines.push(`生成时间：${report.generatedAt}`);
	lines.push(`统计范围：最近 ${report.limit} 个版本/应用窗口`);
	if (report.focusedStrategySpecId)
		lines.push(`聚焦版本：${report.focusedStrategySpecId}`);
	lines.push("");
	lines.push("## 总览");
	lines.push("");
	lines.push(`- StrategySpec 版本数：${report.summary.specs}`);
	lines.push(`- 应用窗口数：${report.summary.applications}`);
	if (report.summary.bestSpec) {
		lines.push(
			`- 当前评分最高版本：#${report.summary.bestSpec.id} ${report.summary.bestSpec.name}，评分 ${formatNumber(report.summary.bestSpec.comparisonScore, 2)}`,
		);
	}
	if (report.summary.currentApplication) {
		const app = report.summary.currentApplication;
		lines.push(
			`- 当前应用窗口：#${app.id} ${app.selectedName}，${app.windowStart || app.createdAt} 至 ${app.windowEnd || "当前"}`,
		);
	}
	if (report.summary.warnings.length > 0) {
		lines.push("");
		lines.push("## 风险提示");
		lines.push("");
		for (const warning of report.summary.warnings) lines.push(`- ${warning}`);
	}
	lines.push("");
	lines.push("## 版本对比");
	lines.push("");
	lines.push("| ID | 名称 | 评分 | 应用 | 回测 | 真实交易 | 信号后验 |");
	lines.push("| --- | --- | ---: | ---: | --- | --- | --- |");
	for (const item of report.comparison) {
		lines.push(
			[
				`#${item.id}`,
				escapeMarkdownCell(item.name),
				formatNumber(item.comparisonScore, 2),
				String(item.applicationCount),
				escapeMarkdownCell(formatBacktestMetrics(item.backtestMetrics)),
				escapeMarkdownCell(formatTradePerformance(item.tradePerformance)),
				escapeMarkdownCell(formatSignalReflection(item.signalReflection)),
			]
				.join(" | ")
				.replace(/^/, "| ")
				.replace(/$/, " |"),
		);
	}
	lines.push("");
	lines.push("## 应用窗口");
	lines.push("");
	lines.push("| 应用 | 窗口 | 来源 | 回测 | 真实交易 | 信号后验 |");
	lines.push("| --- | --- | --- | --- | --- | --- |");
	for (const item of report.lifecycle) {
		const windowText = `${item.windowStart || item.createdAt} 至 ${item.windowEnd || "当前"}`;
		lines.push(
			[
				`#${item.id} ${escapeMarkdownCell(item.selectedName)}`,
				escapeMarkdownCell(windowText),
				escapeMarkdownCell(`${item.source}${item.forced ? " / 强制" : ""}`),
				escapeMarkdownCell(formatBacktestMetrics(item.metrics)),
				escapeMarkdownCell(formatTradePerformance(item.tradePerformance)),
				escapeMarkdownCell(formatSignalReflection(item.signalReflection)),
			]
				.join(" | ")
				.replace(/^/, "| ")
				.replace(/$/, " |"),
		);
	}
	if (report.focusedSpec) {
		lines.push("");
		lines.push("## 聚焦版本");
		lines.push("");
		lines.push(`- ID：${readNumber(report.focusedSpec, "id")}`);
		lines.push(`- 名称：${readText(report.focusedSpec, "name") || "--"}`);
		lines.push(`- Hash：${readText(report.focusedSpec, "specHash") || "--"}`);
		lines.push(
			`- 最近回测：${readArray(report.focusedSpec, "recentRuns").length} 次`,
		);
		lines.push(
			`- 最近应用：${readArray(report.focusedSpec, "recentApplications").length} 次`,
		);
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
}

export function writeStrategySpecAuditReport(
	filePath: string,
	report: StrategySpecAuditReport,
	format: StrategySpecAuditReportFormat = inferReportFormat(filePath),
): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const content =
		format === "json"
			? `${JSON.stringify(report, null, 2)}\n`
			: formatStrategySpecAuditMarkdown(report);
	fs.writeFileSync(filePath, content, "utf8");
}

function buildAuditWarnings(input: {
	comparison: StrategySpecAuditRow[];
	lifecycle: StrategySpecAuditApplication[];
	focusedSpec?: Record<string, unknown> | null;
	focusedStrategySpecId?: string;
	minTradeSamples: number;
	minSignalSamples: number;
}): string[] {
	const warnings: string[] = [];
	if (input.comparison.length === 0)
		warnings.push("尚未发现 StrategySpec 版本，无法做跨版本审计。");
	if (input.lifecycle.length === 0)
		warnings.push("尚未发现 StrategySpec 应用记录，无法评估应用后表现。");
	const current =
		input.lifecycle.find((item) => item.isCurrent) || input.lifecycle[0];
	if (current) {
		if (
			current.tradePerformance.trades > 0 &&
			current.tradePerformance.trades < input.minTradeSamples
		) {
			warnings.push(
				`当前应用窗口真实交易样本偏少：${current.tradePerformance.trades} < ${input.minTradeSamples}。`,
			);
		}
		if (
			current.tradePerformance.trades >= input.minTradeSamples &&
			current.tradePerformance.profitFactor < 1
		) {
			warnings.push(
				`当前应用窗口真实交易 PF 偏弱：${formatNumber(current.tradePerformance.profitFactor, 2)} < 1。`,
			);
		}
		if (current.tradePerformance.netPnl < 0) {
			warnings.push(
				`当前应用窗口真实交易净盈亏为负：${formatNumber(current.tradePerformance.netPnl, 2)} USDT。`,
			);
		}
		if (
			current.signalReflection.evaluated > 0 &&
			current.signalReflection.evaluated < input.minSignalSamples
		) {
			warnings.push(
				`当前应用窗口信号后验样本偏少：${current.signalReflection.evaluated} < ${input.minSignalSamples}。`,
			);
		}
		if (
			current.signalReflection.evaluated >= input.minSignalSamples &&
			current.signalReflection.accuracy < 0.5
		) {
			warnings.push(
				`当前应用窗口信号后验命中率偏低：${formatPct(current.signalReflection.accuracy)} < 50.0%。`,
			);
		}
	}
	const weakSpecs = input.comparison.filter(
		(item) =>
			item.applicationCount > 0 &&
			item.tradePerformance.trades >= input.minTradeSamples &&
			item.tradePerformance.netPnl < 0,
	);
	for (const item of weakSpecs.slice(0, 3)) {
		warnings.push(
			`版本 #${item.id} ${item.name} 应用后净盈亏为负：${formatNumber(item.tradePerformance.netPnl, 2)} USDT。`,
		);
	}
	if (input.focusedStrategySpecId && input.focusedSpec === null)
		warnings.push("指定的 StrategySpec 不存在。");
	return Array.from(new Set(warnings));
}

function normalizeComparisonRow(
	row: Record<string, unknown>,
): StrategySpecAuditRow {
	const tradePerformance = normalizeTradePerformance(
		readRecord(row, "tradePerformance"),
	);
	const signalReflection = normalizeSignalReflection(
		readRecord(row, "signalReflection"),
	);
	const latestRun = readRecord(row, "latestRun") || null;
	return {
		id: readNumber(row, "id"),
		name: readText(row, "name") || "--",
		source: readText(row, "source") || "--",
		specHash: readText(row, "specHash") || readText(row, "spec_hash") || "",
		comparisonScore: readNumber(row, "comparisonScore"),
		applicationCount: readNumber(row, "applicationCount"),
		lastAppliedAt: readText(row, "lastAppliedAt") || null,
		lastSeenAt: readText(row, "lastSeenAt") || null,
		latestRun,
		backtestMetrics: normalizeBacktestMetrics(
			readRecord(latestRun, "metrics") || {},
		),
		tradePerformance,
		signalReflection,
	};
}

function normalizeApplicationRow(
	row: Record<string, unknown>,
): StrategySpecAuditApplication {
	return {
		id: readNumber(row, "id"),
		createdAt: readText(row, "createdAt") || "",
		source: readText(row, "source") || "--",
		selectedName: readText(row, "selectedName") || "--",
		strategySpecId: readNumberOrNull(row, "strategySpecId"),
		strategySpecHash: readText(row, "strategySpecHash") || null,
		windowStart: readText(row, "windowStart") || null,
		windowEnd: readText(row, "windowEnd") || null,
		isCurrent: readBoolean(row, "isCurrent"),
		forced: readBoolean(row, "forced"),
		metrics: normalizeBacktestMetrics(readRecord(row, "metrics") || {}),
		tradePerformance: normalizeTradePerformance(
			readRecord(row, "tradePerformance"),
		),
		signalReflection: normalizeSignalReflection(
			readRecord(row, "signalReflection"),
		),
	};
}

function normalizeBacktestMetrics(
	metrics: Record<string, unknown>,
): StrategySpecBacktestMetrics {
	return {
		trades: readNumber(metrics, "trades"),
		winRate: readNumber(metrics, "winRate"),
		expectancyPct: readNumber(metrics, "expectancyPct"),
		profitFactor: readNumber(metrics, "profitFactor"),
		maxDrawdownPct: readNumber(metrics, "maxDrawdownPct"),
		score: readNumber(metrics, "score"),
	};
}

function normalizeTradePerformance(
	value: Record<string, unknown> | undefined,
): StrategySpecTradePerformance {
	const trade = value || {};
	return {
		trades: readNumber(trade, "trades"),
		winRate: readNumber(trade, "winRate"),
		netPnl: readNumber(trade, "netPnl"),
		avgPnl: readNumber(trade, "avgPnl"),
		totalFees: readNumber(trade, "totalFees"),
		profitFactor: readNumber(trade, "profitFactor"),
		attributionMode: readText(trade, "attributionMode"),
		warnings: readArray(trade, "warnings").map(String),
	};
}

function normalizeSignalReflection(
	value: Record<string, unknown> | undefined,
): StrategySpecSignalReflection {
	const reflection = value || {};
	return {
		evaluated: readNumber(reflection, "evaluated"),
		accuracy: readNumber(reflection, "accuracy"),
		avgReturnPct: readNumber(reflection, "avgReturnPct"),
		attributionMode: readText(reflection, "attributionMode"),
	};
}

function formatBacktestMetrics(metrics: StrategySpecBacktestMetrics): string {
	if (
		metrics.trades <= 0 &&
		metrics.profitFactor <= 0 &&
		metrics.expectancyPct === 0
	)
		return "无回测";
	return `交易 ${metrics.trades}，胜率 ${formatPct(metrics.winRate)}，期望 ${formatNumber(metrics.expectancyPct, 3)}%，PF ${formatNumber(metrics.profitFactor, 2)}`;
}

function formatTradePerformance(
	performance: StrategySpecTradePerformance,
): string {
	if (performance.trades <= 0)
		return `无强归因交易${performance.attributionMode ? `（${performance.attributionMode}）` : ""}`;
	return `交易 ${performance.trades}，胜率 ${formatPct(performance.winRate)}，净盈亏 ${formatNumber(performance.netPnl, 2)}U，PF ${formatNumber(performance.profitFactor, 2)}`;
}

function formatSignalReflection(
	reflection: StrategySpecSignalReflection,
): string {
	if (reflection.evaluated <= 0)
		return `无强归因后验${reflection.attributionMode ? `（${reflection.attributionMode}）` : ""}`;
	return `样本 ${reflection.evaluated}，命中 ${formatPct(reflection.accuracy)}，均值 ${formatNumber(reflection.avgReturnPct, 3)}%`;
}

function readNumber(row: Record<string, unknown>, key: string): number {
	const value = row[key];
	const n = Number.parseFloat(String(value ?? "0"));
	return Number.isFinite(n) ? n : 0;
}

function readNumberOrNull(
	row: Record<string, unknown>,
	key: string,
): number | null {
	if (row[key] === null || row[key] === undefined || row[key] === "")
		return null;
	return readNumber(row, key);
}

function readRecord(
	row: Record<string, unknown> | null | undefined,
	key: string,
): Record<string, unknown> | undefined {
	const value = row?.[key];
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	return value as Record<string, unknown>;
}

function readArray(row: Record<string, unknown>, key: string): unknown[] {
	const value = row[key];
	return Array.isArray(value) ? value : [];
}

function readBoolean(row: Record<string, unknown>, key: string): boolean {
	const value = row[key];
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	return ["true", "1", "yes"].includes(String(value || "").toLowerCase());
}

function readText(row: Record<string, unknown>, key: string): string {
	const value = row[key];
	return value === null || value === undefined ? "" : String(value);
}

function clampInt(
	value: unknown,
	min: number,
	max: number,
	fallback: number,
): number {
	const parsed = Math.floor(Number(value));
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(max, parsed));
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

function inferReportFormat(filePath: string): StrategySpecAuditReportFormat {
	return path.extname(filePath).toLowerCase() === ".json" ? "json" : "markdown";
}
