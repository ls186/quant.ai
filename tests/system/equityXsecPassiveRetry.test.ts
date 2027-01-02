import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { equitySupplyFixture } from "./helpers/equitySupplyFixture";

const { db, client, change, now } = await equitySupplyFixture(true);
const { bindRuntimeOwner } = await import("../../src/quant/environment");
const { initPortfolio } = await import("../../src/portfolio/store");
const { setRuntimeConfigOverrides, clearRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");
const { runUsEquityPortfolioCycle } = await import("../../src/services/tokenizedStockPortfolioPlanner");
const { OrderNotSubmittedError } = await import("../../src/services/orderSubmissionError");
const originalNow = Date.now;
const book = client.getOrderBook.bind(client);
const ticker = client.getFuturesTicker.bind(client);
const info = client.getContractInfo.bind(client);
type Scenario = "cross" | "revoked" | "revision" | "runtime" | "local" | "beforeSend" | "timeout" | "expired" | "cancelled" | "rejected" |
	"partial" | "noTick" | "repeat" | "missingFill" | "unrelated";
type Request = { contract: string; price: number; size: number; tif: string; clientOrderId: string };
let sequence = 0;

async function run(scenario: Scenario, rejectedLeg = 1, mid = 100) {
	const at = now + ++sequence;
	Date.now = () => at;
	if (sequence > 1) await db.execute("DELETE FROM tokenized_stock_resting_orders");
	await change("authorized");
	const sent: Request[] = [];
	const cancelled: string[] = [];
	let retryBooks = 0;
	const isRetry = (contract: string) => sent.length >= rejectedLeg && sent[rejectedLeg-1].contract === contract;
	client.getOrderBook = async (contract: string, n: number) => {
		if (!isRetry(contract)) return book(contract, n);
		retryBooks++;
		return { bids: [{p: String(mid-0.01), s:"500"}], asks: [{p: String(mid+0.01), s:"500"}], exchangeTimestamp: at };
	};
	client.getFuturesTicker = async (contract: string) => isRetry(contract)
		? { last:mid, indexPrice:mid, markPrice:mid } : ticker(contract);
	client.getContractInfo = async (contract: string) => {
		const data = await info(contract);
		return scenario === "noTick" && isRetry(contract)
			? { ...data, priceTick: undefined, tickSize: undefined, price_tick: undefined } : data;
	};
	client.cancelOrder = async (id: string) => { cancelled.push(id); };
	client.getOrder = async (id: string) => ({
		...sent[Number(id)-9001], id, status:"cancelled", filled:0,
	});
	client.placeOrder = async (req: Request & { beforeSend: () => Promise<void> }) => {
		if (scenario === "beforeSend" && isRetry(req.contract)) await change("off");
		if (scenario === "revision" && isRetry(req.contract)) {
			await change("off");
			await change("authorized");
		}
		if (scenario === "local" && isRetry(req.contract))
			setRuntimeConfigOverrides({TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES:"crypto_proxy_zscore"});
		if (scenario === "runtime" && isRetry(req.contract)) {
			await db.execute(`INSERT OR REPLACE INTO system_config(key,value,updated_at)
				VALUES ('runtime:TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES','crypto_proxy_zscore',datetime('now'))`);
		}
		await req.beforeSend();
		sent.push(req);
		const id = String(9000 + sent.length);
		if (sent.length === rejectedLeg || scenario === "repeat") {
			if (scenario === "timeout") throw Error("timeout");
			if (scenario === "unrelated") throw Error("failed: 400 (code -50220)");
			if (scenario === "missingFill") return {id, status:"expired"};
			if (scenario === "partial") return {id, status:"expired", submissionReceipt:{filled:0.01}};
			if (["cancelled", "expired", "rejected"].includes(scenario)) return {id, status:scenario, submissionReceipt:{filled:0}};
			if (scenario === "revoked") await change("off");
			throw new OrderNotSubmittedError("Binance POST /fapi/v1/order failed: 400 (code -5022)");
		}
		return {id, status:"new", submissionReceipt:{filled:0}};
	};
	const result = await runUsEquityPortfolioCycle({client, nowMs:at});
	if (scenario === "local") clearRuntimeConfigOverrides(["TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES"]);
	if (scenario === "runtime") await db.execute("DELETE FROM system_config WHERE key='runtime:TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES'");
	const rows = (await db.execute("SELECT id, status, quantity, limit_price, stop_loss, margin_usdt, invalidation_price FROM tokenized_stock_resting_orders ORDER BY rowid")).rows;
	assert(sent.length > 0 && sent.every(req => req.tif === "gtx"), scenario + " must exercise real GTX submission logic");
	return {sent, rows, cancelled, retryBooks, result};
}

try {
	Date.now = () => now;
	await bindRuntimeOwner(db);
	await initPortfolio(db);
	client.getOpenConditionalOrders = async () => [];
	client.getFuturesAccount = async () => ({total:"1000", unrealisedPnl:"0", available:"1000"});
	client.getPendingOrderRisk = async () => [];
	client.getPositions = async () => [];
	client.setLeverage = async () => ({leverage:2});

	for (const scenario of ["cancelled","expired","rejected","timeout","partial","missingFill","unrelated","noTick"] as const) {
		const {sent, rows} = await run(scenario);
		assert.equal(sent.length, 1, scenario + " must never be resubmitted");
		if (["timeout","partial","missingFill","unrelated"].includes(scenario)) assert.equal(rows[0].status, "uncertain");
	}
	for (const scenario of ["revoked", "beforeSend", "revision", "runtime", "local"] as const) {
		for (const leg of [1, 2]) {
			const {sent, rows, cancelled, retryBooks, result} = await run(scenario, leg);
			assert.equal(sent.length, leg, scenario + " must stop the retry");
			if (scenario === "revoked") assert.equal(retryBooks, 0);
			assert(!rows.some(r => ["open","preparing","uncertain"].includes(String(r.status))));
			assert.deepEqual(cancelled, leg === 2 ? ["9001"] : [], "cancel only this pair's orphan");
			if (leg === 2) assert(result.actions.some(a => a.type === "cancel_limit" && a.success));
		}
	}
	for (const [leg, mid, original, expected] of [[1,100,99.96,99.95],[2,100,100.05,100.06],[1,97,99.96,96.95]]) {
		const {sent, rows, retryBooks} = await run("cross", leg, mid);
		assert.equal(sent.length, 3, "one rejection, one retry, one peer");
		const first = sent[leg-1], retry = sent[leg];
		assert.equal(first.price, original);
		assert.equal(retry.price, expected, "final trusted quote must retain the extra passive tick");
		assert.equal(retryBooks, 1, "only one fresh execution book per retry");
		assert.equal(retry.contract, first.contract);
		assert.notEqual(retry.clientOrderId, first.clientOrderId);
		const initial = rows.find(r => r.id === first.clientOrderId)!;
		const actual = rows.find(r => r.id === retry.clientOrderId)!;
		assert.equal(initial.status, "cancelled");
		assert.equal(actual.status, "open");
		assert.equal(actual.limit_price, retry.price);
		assert(leg === 1
			? Number(actual.invalidation_price) >= Number(initial.invalidation_price)
			: Number(actual.invalidation_price) <= Number(initial.invalidation_price));
		assert.equal(actual.quantity, Math.abs(retry.size));
		const risk = (row: typeof actual) => Number(row.quantity) * Math.abs(Number(row.limit_price) - Number(row.stop_loss));
		assert(risk(actual) <= risk(initial) + 1e-8, "repricing cannot enlarge the approved stop loss");
		assert(Number(actual.margin_usdt) <= Number(initial.margin_usdt) + 1e-8);
		assert(Math.abs(retry.size) <= Math.abs(first.size));
		if (leg === 1) assert.equal(retry.size, first.size, "equal tick distances cannot lose a lot to binary subtraction");
		else assert(Math.abs(retry.size) < Math.abs(first.size), "higher short price must respect original margin");
	}
	// Daily bounds still allow this quote, but the extra tick would cross the original plan stop.
	assert.equal((await run("cross", 1, 90.97)).sent.length, 1, "respect the original stop, not just the daily signal");
	assert.equal((await run("repeat")).sent.length, 2, "never retry the retry");
	console.log("equityXsecPassiveRetry.test.ts PASS");
} finally {
	Date.now = originalNow;
	db.close();
}
