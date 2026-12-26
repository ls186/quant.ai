import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { bindExecutionOwner } from "../../src/quant/environment";
import {
	prepareQuantOrder,
	submitQuantOrder,
} from "../../src/quant/orderJournal";
import { confirmQuantOrder } from "../../src/quant/orderConfirmation";
import {
	DEFAULT_QUANT_CONFIG,
	type QuantSignal,
} from "../../src/quant/strategies";
import {
	checkOrderBeforeSend,
	OrderNotSubmittedError,
} from "../../src/services/orderSubmissionError";

Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_API_KEY: "offline",
	BINANCE_USE_TESTNET: "true",
});
// Supply the isolated policy store and contract catalogue used at dispatch.
Object.assign(process.env, { EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", TRADING_SYMBOLS: "BTC,ETH" });
const { quantDb } = await import("../../src/quant/storage");
await quantDb.execute("CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
const { BinanceClient } = await import("../../src/services/binanceClient");
BinanceClient.prototype.getAllContracts = async () => ["BTC","ETH"].map(s => ({
  name: s+"_USDT", status:"TRADING", contractType:"PERPETUAL", quoteAsset:"USDT", marginAsset:"USDT",
})) as any;
const scenarios = [
	"transport-expired",
	"submit-unknown",
	"expired",
	"old-intent",
	"deadline-read-failed",
	"cancel-raced-fill",
	"cancel-unknown",
	"fill-regressed",
	"wrong-order",
	"account-changed",
	"terminal",
	"validation",
	"5m",
] as const;

async function check(scenario: (typeof scenarios)[number]) {
	const db = createClient({ url: ":memory:" });
	const realNow = Date.now;
	const initial = Date.now();
	const expiresAt = initial + 60_000;
	let now = initial;
	Date.now = () => now;
	try {
		await db.executeMultiple(CREATE_TABLES_SQL);
		await bindExecutionOwner(db);
		const signal = {
			symbol: "BTC",
			strategy: "range_reversion",
			side: "long",
			entryCostMode: "maker",
			barClose: expiresAt - 900_000,
			expiresAt,
			...(scenario === "validation" ? { validation: "testnet_cadence" } : {}),
		} as QuantSignal;
		const id = await prepareQuantOrder(db, {
			symbol: "BTC",
			action: "open",
			execution: "testnet",
			request: {
				contract: "BTC_USDT",
				size: 2,
				price: 100,
				tif: "gtx",
				type: "limit",
			},
			context: {
				config: {
					...DEFAULT_QUANT_CONFIG,
					execution: "testnet",
					timeframe: scenario === "5m" ? "5m" : "15m",
				},
				signal,
				intentNote: "offline",
			},
		});
		let sends = 0;
		let reads = 0;
		let cancels = 0;
		let readsAtCancel = 0;
		const submit = () =>
			submitQuantOrder(
				db,
				{
					getOpenConditionalOrders: async () => [],
					placeOrder: async (request) => {
						await checkOrderBeforeSend(request.beforeSend);
						sends++;
						if (scenario === "submit-unknown") throw new Error("timeout");
						return { id: "order" };
					},
				},
				id,
				undefined,
				() => {
					if (scenario === "transport-expired") now = expiresAt;
				},
			);
		if (scenario === "transport-expired" || scenario === "submit-unknown") {
			const expired = scenario === "transport-expired";
			await assert.rejects(
				submit,
				expired ? OrderNotSubmittedError : /timeout/,
			);
			assert.equal(
				(await db.execute("SELECT status FROM quant_order_intents")).rows[0]
					.status,
				expired ? "aborted" : "uncertain",
			);
			await assert.rejects(submit, /禁止重发/);
			assert.equal(sends, expired ? 0 : 1);
			return;
		}
		if (scenario === "5m") {
			await assert.rejects(submit, /已退役/);
			assert.equal(sends, 0);
			return;
		}
		await submit();
		// Simulate latency after the one accepted submission, including scheduler and confirmation waits.
		now =
			scenario === "old-intent"
				? initial + 10_000
				: scenario === "deadline-read-failed"
					? expiresAt - 50
					: expiresAt;
		const confirm = () =>
			confirmQuantOrder(
				db,
				{
					async getOrder(orderId, contract) {
						reads++;
						now += 30;
						if (scenario === "account-changed")
							process.env.BINANCE_API_KEY = "other";
						if (scenario === "deadline-read-failed" && reads === 2)
							throw new Error("timeout");
						if (scenario === "cancel-unknown" && cancels)
							throw new Error("timeout");
						const terminal =
							scenario === "terminal" ||
							(cancels && scenario === "cancel-raced-fill");
						return {
							id: scenario === "wrong-order" ? "other" : orderId,
							contract,
							size: 2,
							status: terminal ? "filled" : cancels ? "cancelled" : "open",
							filled: terminal
								? 2
								: cancels && scenario === "fill-regressed"
									? 0
									: 1,
							fill_price: "100",
						};
					},
					async cancelOrder(orderId, contract) {
						assert.equal(orderId, "order");
						assert.equal(contract, "BTC_USDT");
						cancels++;
						readsAtCancel = reads;
						if (
							scenario === "cancel-raced-fill" ||
							scenario === "cancel-unknown"
						)
							throw new Error("unknown");
					},
				},
				id,
				0,
				{
					waitTtlMs: scenario === "deadline-read-failed" ? 120_000 : 90,
					pollIntervalMs: 20,
				},
			);
		if (
			[
				"cancel-unknown",
				"fill-regressed",
				"wrong-order",
				"account-changed",
			].includes(scenario)
		) {
			await assert.rejects(confirm);
			assert.equal(
				(await db.execute("SELECT status FROM quant_order_intents")).rows[0]
					.status,
				"uncertain",
			);
			assert.equal(
				cancels,
				["wrong-order", "account-changed"].includes(scenario) ? 0 : 1,
			);
		} else {
			const result = await confirm();
			assert.equal(result.isTerminal, true);
			assert.equal(
				result.filledSize,
				["cancel-raced-fill", "terminal"].includes(scenario) ? 2 : 1,
			);
			assert.equal(cancels, scenario === "terminal" ? 0 : 1);
			if (cancels)
				assert.equal(
					readsAtCancel,
					scenario === "deadline-read-failed"
						? 2
						: scenario === "validation"
							? 3
							: 1,
					scenario,
				);
		}
		if (scenario !== "wrong-order") {
			const proof = await db.execute(
				"SELECT payload FROM quant_order_observations",
			);
			assert(
				proof.rows.some(
					(row) => JSON.parse(String(row.payload)).filledSize > 0,
				),
			);
		}
		await assert.rejects(submit, /禁止重发/);
		assert.equal(sends, 1);
	} finally {
		Date.now = realNow;
		process.env.BINANCE_API_KEY = "offline";
		db.close();
	}
}

async function main() {
	for (const scenario of scenarios) await check(scenario);
	console.log(
		"PASS 15m GTX expiry, submit latency, final cancellation evidence, partial fills and no replay",
	);
}
main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
