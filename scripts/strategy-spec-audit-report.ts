import "dotenv/config";
import {
	type StrategySpecAuditReportFormat,
	buildStrategySpecAuditReport,
	formatStrategySpecAuditMarkdown,
	writeStrategySpecAuditReport,
} from "../src/backtesting/strategySpecAuditReport";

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

function parseFormat(value?: string): StrategySpecAuditReportFormat {
	return String(value || "markdown").toLowerCase() === "json"
		? "json"
		: "markdown";
}

async function main() {
	const format = parseFormat(readArg("format"));
	const report = await buildStrategySpecAuditReport({
		limit: Number.parseInt(readArg("limit") || "30", 10),
		strategySpecId: readArg("id"),
		minTradeSamples: Number.parseInt(readArg("min-trades") || "5", 10),
		minSignalSamples: Number.parseInt(readArg("min-signals") || "20", 10),
		includeLifecycle: !hasFlag("no-lifecycle"),
	});
	const out = readArg("out");
	if (out) {
		writeStrategySpecAuditReport(out, report, format);
		console.log(`StrategySpec 审计报告已写入: ${out}`);
		return;
	}
	if (format === "json") {
		console.log(JSON.stringify(report, null, 2));
		return;
	}
	console.log(formatStrategySpecAuditMarkdown(report));
}

main().catch((error) => {
	console.error("StrategySpec 审计报告生成失败:", error);
	process.exit(1);
});
