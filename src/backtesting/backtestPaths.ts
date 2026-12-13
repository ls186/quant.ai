import fs from "node:fs";
import path from "node:path";

/** Persist/display slash paths; resolve using the server's filesystem, never the browser OS. */
export function resolveBacktestCsvPath(value: string): string {
	const portable = String(value || "").trim().replaceAll("\\", "/");
	if (!portable) throw new Error("回测 CSV 路径不能为空");
	if (process.platform !== "win32" && (/^[a-z]:/i.test(portable) || portable.startsWith("//"))) {
		throw new Error("回测 CSV 路径属于 Windows，请改为服务器路径或 data_cache/ 下的相对路径");
	}
	return path.resolve(portable);
}

export function assertBacktestCsvIdentity(file: string, symbol: string, timeframe: string): string {
	const resolved = resolveBacktestCsvPath(file);
	const identity = resolved.replaceAll("\\", "/").match(/(?:^|\/)data_cache\/(?:backtest\/)?([A-Z0-9]+)USDT\/([0-9]+[mhdw])\.csv$/i);
	const base = symbol.trim().toUpperCase().replace(/(?:[_-]?USDT)$/, "");
	if (identity && (identity[1].toUpperCase() !== base || identity[2].toLowerCase() !== timeframe.toLowerCase())) {
		throw new Error(`回测 ${symbol} ${timeframe} 与 CSV 路径 ${identity[1]} ${identity[2]} 不匹配：${resolved}；请同时修正币种、周期和路径，禁止混写数据`);
	}
	return resolved;
}

/** Do not silently start a new history while a legacy Linux backslash file is stranded. */
export function assertNoLegacyBacktestCsv(file: string): void {
	if (process.platform === "win32") return;
	const relative = path.relative(process.cwd(), file);
	if (!relative.startsWith(`data_cache${path.sep}`)) return;
	const parts = relative.split(path.sep);
	for (let i = 0; i < parts.length - 1; i++) {
		const legacy = path.resolve(...parts.slice(0, i), parts.slice(i).join("\\"));
		if (fs.existsSync(legacy)) throw new Error(`发现旧反斜杠 CSV 文件：${legacy}；请先运行 scripts/migrate-backtest-csv-paths.mjs 检查并迁移，核对后归档旧文件`);
	}
}
