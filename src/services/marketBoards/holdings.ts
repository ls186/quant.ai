import type { Client } from "@libsql/client";
import { getExchangeCapabilities } from "../exchangeCapabilities";
import type { MarketBoardExchange, MarketBoardRow } from "./types";

type BoardHolding = { symbol: string; side: "long" | "short"; quantity: string };

/** Read only the local ledger for the selected asset class and active account.
 * Never initialize a trading table, trigger reconciliation, or read another venue as fallback. */
export async function readBoardHoldings(
	db: Pick<Client, "execute"> | undefined,
	activeExchange: MarketBoardExchange,
	assetClass: MarketBoardRow["assetClass"],
): Promise<BoardHolding[] | null> {
	const equity = assetClass === "us_equity";
	if (!db || (equity && !getExchangeCapabilities(activeExchange).supportsTradFiEquityPerp)) return null;
	try {
		const result = await db.execute(equity ? {
			sql: "SELECT symbol, side, quantity FROM tokenized_stock_contract_positions " +
				"WHERE status = 'OPEN' AND asset_class = 'tokenized_equity_derivative' AND ABS(quantity) > 0 ORDER BY symbol, side, quantity",
			args: [],
		} : {
			sql: "SELECT symbol, side, quantity FROM positions " +
				"WHERE LOWER(exchange) = ? AND ABS(quantity) > 0 ORDER BY symbol, side, quantity",
			args: [activeExchange],
		});
		const holdings: BoardHolding[] = [];
		for (const row of result.rows) {
			const symbol = String(row.symbol ?? "").trim().toUpperCase().replace(/-USDT-SWAP$|[-_]?USDT$/, "");
			const quantity = Number(row.quantity);
			const side = String(row.side ?? "").toLowerCase();
			if (!symbol || !Number.isFinite(quantity) || !quantity || !["long", "short"].includes(side)) return null;
			holdings.push({ symbol, side: side === "short" || quantity < 0 ? "short" : "long", quantity: String(row.quantity) });
		}
		return holdings;
	} catch {
		return null;
	}
}
