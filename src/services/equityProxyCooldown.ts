import type { Client } from "@libsql/client";
import type { TokenizedStockContractSettings } from "./tokenizedStockContractConfig";
import { US_EQUITY_CROSS_PROXY_MIN_COOLDOWN_MINUTES, US_EQUITY_CRYPTO_PROXY_BASES } from "./usEquityThreeEngines";

type Stops = ReadonlySet<string> | null;
const stopSources = new Set(["equity_stop_loss", "stop_loss", "native_stop_triggered"]);

export function isProxyEntry(source: string | undefined): boolean {
	return /^(?:us_equity_quant(?:_ai)?:)?crypto_proxy_zscore(?::gtx)?$/i.test(String(source || "").trim());
}

export const proxyMessages = {
	equity_proxy_stop_cooldown: "跨市场残差同向止损冷却中（6 小时）",
	equity_proxy_cooldown_unavailable: "跨市场残差止损记录待核验",
};

export function proxyStopBlock(stops: Stops, symbol: string, side: string) {
	if (!stops) return "equity_proxy_cooldown_unavailable";
	return stops.has(`${symbol}:${side}`) ? "equity_proxy_stop_cooldown" : undefined;
}

// Native closes carry the exit source and fills, but may only identify the
// opening strategy through the position. Free-form notes are never exit codes.
export async function readProxyStops(db: Pick<Client, "execute">,
	mode: TokenizedStockContractSettings["executionMode"], environment: string, now: number): Promise<Stops> {
	try {
		const since = new Date(now - US_EQUITY_CROSS_PROXY_MIN_COOLDOWN_MINUTES * 60_000).toISOString();
		const { rows } = await db.execute({
			sql: `SELECT t.symbol,t.side,t.source,t.metadata_json,p.source AS opened_by,p.metadata_json AS position_meta
				FROM tokenized_stock_contract_trades t
				LEFT JOIN tokenized_stock_contract_positions p ON p.position_id=t.position_id
				WHERE t.type='close' AND julianday(t.timestamp)>julianday(?) AND julianday(t.timestamp)<=julianday(?)`,
			args: [since, new Date(now).toISOString()],
		});
		const stopped = new Set<string>();
		for (const row of rows) {
			const symbol = String(row.symbol).toUpperCase();
			if (!US_EQUITY_CRYPTO_PROXY_BASES.has(symbol.replace(/_?USDT$/, ""))) continue;
			// The authoritative exit always takes precedence over stale metadata.
			if (["equity_take_profit", "native_take_profit", "take_profit"].includes(String(row.source).toLowerCase())) continue;
			const trade = JSON.parse(String(row.metadata_json || "{}"));
			const position = JSON.parse(String(row.position_meta || "{}"));
			const scope = trade.executionEnvironment ?? position.executionEnvironment;
			const execution = trade.executionMode ?? position.executionMode;
			if ((scope && scope !== environment) || (execution && execution !== mode)) continue;
			const strategy = position.strategy || trade.strategy;
			if (strategy && !isProxyEntry(strategy)) continue;
			if (!strategy && row.opened_by && !isProxyEntry(String(row.opened_by))) continue;
			if (![row.source, trade.source, trade.reason, trade.reasonCode, trade.exitReason, trade.closeReason]
				.some(code => stopSources.has(String(code || "").toLowerCase()))) continue;
			stopped.add(`${symbol}:${String(row.side).toLowerCase()}`);
		}
		return stopped;
	} catch {
		return null;
	}
}
