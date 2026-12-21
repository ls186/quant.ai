import "../tests/system/helpers/offlineTrading.mjs";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../src/database/schema";
import { runNativeProtectionCheck } from "../src/services/nativeProtection";
import { stopDetails } from "../tests/system/helpers/protectiveStops";

export async function protectionProbe() {
	const url =
		"file:" +
		join(
			mkdtempSync(join(tmpdir(), "discovery-probe-")),
			"positions.db",
		).replaceAll("\\", "/");
	const db = createClient({ url });
	const symbols = ["BTC", "ETH"];
	try {
		await db.executeMultiple(CREATE_TABLES_SQL);
		for (const symbol of symbols)
			await db.execute({
				sql: `INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile)
VALUES(?,?,'long',1,100,100,50,0,20,?,?,'scalp')`,
				args: [symbol, symbol, symbol, new Date().toISOString()],
			});
	} finally {
		db.close();
	}
	let writes = 0;
	const checked = new Set<string>();
	const stops = new Map<string, ReturnType<typeof stopDetails>>();
	const client = {
		getPositions: async () =>
			symbols.map((s) => ({
				contract: s + "_USDT",
				size: 1,
				entryPrice: 100,
				leverage: 20,
			})),
		getContractInfo: async () => ({ priceTick: 0.01 }),
		placeProtectiveStop: async (
			contract: string,
			side: "long" | "short",
			price: number,
		) => {
			const id = String(++writes);
			assert(writes <= 2, "unexpected stop replacement");
			stops.set(id, stopDetails(contract, id, side, price));
			return id;
		},
		getProtectiveStop: async (contract: string, id: string) => {
			const stop = stops.get(id);
			assert(stop && stop.contract === contract);
			checked.add(contract);
			return { ...stop };
		},
		cancelProtectiveStop: async () => assert.fail("unexpected cancellation"),
	};
	async function task() {
		const connection = createClient({ url });
		try {
			await runNativeProtectionCheck(connection, client as any);
		} finally {
			connection.close();
		}
	}
	await task();
	assert.equal(writes, 2);
	return async () => {
		checked.clear();
		await task();
		assert.deepEqual(checked, new Set(symbols.map((s) => s + "_USDT")));
		assert.equal(writes, 2);
	};
}
