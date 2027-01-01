import { observeInactiveStop, suspendStopBuffer } from "../services/nativeStopRevision";
import { readCryptoRiskRows } from "../services/cryptoRiskReads";
import { ManagedRestingOrders } from "../services/pendingOrderRisk";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import type { LiveAccountRisk } from "../services/accountSafety";
import { inspectAndApplyAccountSafety, getAccountHalt, readEntryEvidence, withEntryAccount } from "../services/accountSafety";
import { protectiveStopMatches } from "../services/protectiveStopDetails";
import { readTokenizedStockExecutionOwnership } from "../services/tokenizedStockOrderOwnership";
import { positionFingerprint } from "../services/decisionDispatch";
import { quantEnvironment } from "../quant/environment";
import {
	isQuantManagedPosition,
	getAiLoopMaxLeverage,
	getAiLoopMaxPositions,
} from "../quant/quantPositionOwnership";
import { exposure } from "../quant/portfolio";
import { isPositionAutoManagePaused } from "../quant/executionContext";
import { readQuantExitPolicy } from "../quant/exitPolicy";
import { effectiveLocalStopPrice } from "../quant/softStop";
import {
	type ExchangeMonitorPosition,
	decisionInventoryDifferences,
	getExchangePositionSide,
	type LogicalPositionRow,
} from "../utils/logicalPositionMonitorUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { readOptionsMacroContext } from "../services/optionsMacroService";
import { readAdaptationState } from "./adaptation";
import { readContractQuantityRules } from "../utils/orderUtils";
import { RISK_PARAMS } from "../config/riskParams";
import { getAccumulatedFundingByPosition } from "../scheduler/fundingRateMonitor";
import {
	buildPortfolioSnapshot,
	portfolioQuoteMaxAgeMs,
	type Holding,
	type HoldingFundingCost,
	type Market,
	type Reservation,
} from "./snapshot";
import type { Policy } from "./policy";
import { initPortfolio } from "./store";
import { dayLoss } from "./loss";

function positive(x: unknown) {
	const n = Number(x);
	if (!Number.isFinite(n) || n <= 0) throw Error("unverified_number");
	return n;
}
function optional(x: unknown) {
	return x == null || x === "" || !Number.isFinite(Number(x))
		? null
		: Number(x);
}
async function readMarketQuote(
	client: Pick<IExchangeClient, "getOrderBook">,
	contract: string,
	multiplier: number,
	now: () => number,
) {
	const book = await client.getOrderBook(contract, 5);
	const price = (row: any) => positive(row?.p ?? row?.[0]);
	const capacity = (row: any) =>
		price(row) * positive(row?.s ?? row?.[1]) * multiplier;
	return {
		observedAt: Number(book.exchangeTimestamp || now()),
		bid: price(book.bids[0]),
		ask: price(book.asks[0]),
		buyCapacity: capacity(book.asks[0]),
		sellCapacity: capacity(book.bids[0]),
	};
}
export async function readMarket(
	client: Pick<IExchangeClient,"getFuturesCandles"|"getContractInfo"|"getFundingRate"|"getOpenInterest"|"getOrderBook">,
	symbol: string,
	now: () => number,
): Promise<Market> {
	const contract = symbol + "_USDT";
	const [hourly, info, rate, oi] = await Promise.all([
		client.getFuturesCandles(contract, "1h", 240),
		client.getContractInfo(contract),
		client.getFundingRate(contract).catch(() => null),
		client.getOpenInterest(contract).catch(() => null),
	]);
	const rules = readContractQuantityRules(info);
	return {
		symbol,
		hourly,
		...(await readMarketQuote(client, contract, rules.multiplier, now)),
		tick: positive(info.priceTick ?? info.tickSize ?? info.price_tick),
		...rules,
		minNotional: positive(info.minNotional),
		funding: optional(rate?.r ?? rate?.fundingRate),
		openInterest: optional(oi?.openInterest),
	};
}
export async function exitPermission() {
	// Portfolio mode manages its own positions independently; never let a retired legacy
	// TRADING_STRATEGY (e.g. swing-trend with enableCodeLevelProtection=true) silently lock portfolio exits.
	const { getTradingStrategy } = await import("../agents/tradingAgent");
	return {
		strategy: getTradingStrategy(),
		allowed: true,
	};
}
function parseDbTimestampMs(raw: unknown): number | null {
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
		? trimmed.replace(" ", "T") + "Z"
		: trimmed;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : null;
}
export async function readBook(
	db: Client,
	client: IExchangeClient,
	environment: string,
	policy: Policy,
	now: number,
	selfIntent = "",
	preparingId = "",
	marketFundingBySymbol?: Map<string, number | null>,
) {
	const blocks: string[] = [];
	const ledger = (
		await db.execute(
			"SELECT * FROM positions WHERE ABS(CAST(quantity AS REAL))>0 ORDER BY position_uid",
		)
	).rows;
	const actual = await readCryptoRiskRows("positions", () => client.getPositions(2, { forceRefresh: true }));
	const tokenizedOwnership = await readTokenizedStockExecutionOwnership(db, environment).catch(() => ({
		pending: [],
		positions: [],
		legacyUnattributed: false,
		legacySymbols: [],
	}));
	if (tokenizedOwnership.legacyUnattributed) blocks.push("inventory_mismatch");
	const tokenizedQtyByKey = new Map<string, number>();
	for (const tp of tokenizedOwnership.positions) {
		const key = `${tp.contract}:${tp.side}`;
		tokenizedQtyByKey.set(key, (tokenizedQtyByKey.get(key) || 0) + tp.quantity);
	}
	const cryptoActual = actual.flatMap<ExchangeMonitorPosition>((row) => {
		const side = getExchangePositionSide(row);
		const key = `${row.contract}:${side}`;
		const ownedQty = tokenizedQtyByKey.get(key) || 0;
		if (!(ownedQty > 0)) return [row];
		const rawSize = Number(row.size || 0);
		const absSize = Math.abs(rawSize);
		const deduct = Math.min(absSize, ownedQty);
		tokenizedQtyByKey.set(key, Math.max(0, ownedQty - deduct));
		const remain = absSize - deduct;
		if (remain <= 1e-8 * Math.max(absSize, ownedQty, 1)) return [];
		return [{ ...row, size: rawSize < 0 ? -remain : remain }];
	});
	const differences = await decisionInventoryDifferences(
		cryptoActual,
		ledger as LogicalPositionRow[],
		async (c) => Number((await client.getContractInfo(c)).lotSize),
	);
	if (differences.length) blocks.push("inventory_mismatch");
	const tables = new Set(
		(
			await db.execute("SELECT name FROM sqlite_master WHERE type='table'")
		).rows.map((r) => String(r.name)),
	);
	const holdings: Holding[] = [];
	for (const row of ledger) {
		const symbol = String(row.symbol).replace(/_USDT$/, ""),
			contract = symbol + "_USDT",
			uid = String(row.position_uid ?? "");
		if (!uid || !["long", "short"].includes(String(row.side)))
			throw Error("invalid_ledger");
		const side = row.side as "long" | "short";
		const exchange = actual.find(
			(p) => p.contract === contract && getExchangePositionSide(p) === side,
		);
		const mark = positive(exchange?.markPrice ?? row.current_price),
			entry = positive(row.entry_price);
		const info = await client.getContractInfo(contract);
		const quantity = positive(Math.abs(Number(row.quantity)));
		const units =
			quantity * positive(info.quantoMultiplier ?? info.quanto_multiplier);
		const proof = (
			await db.execute({
				sql: "SELECT 1 FROM trades WHERE position_uid=? AND order_id=? AND symbol=? AND side=? AND type='open' AND status='filled' LIMIT 1",
				args: [uid, row.entry_order_id, row.symbol, side],
			})
		).rows.length;
		const owner = isQuantManagedPosition({
			source: row.source,
			opened_strategy: row.opened_strategy,
			intent_note: row.intent_note,
		})
			? "quant"
			: proof && row.source === "llm"
				? "ai"
				: proof && row.source === "scanner"
					? "scanner"
					: row.source === "manual"
						? "manual"
						: "unknown";
		const thesisRow = (
			await db.execute({
				sql: "SELECT thesis FROM ai_position_theses WHERE environment=? AND uid=? ORDER BY revision DESC LIMIT 1",
				args: [environment, uid],
			})
		).rows[0];
		const thesis = thesisRow ? JSON.parse(String(thesisRow.thesis)) : undefined;
		const native = tables.has("native_protection_intents")
			? (
					await db.execute({
						sql: "SELECT order_id,price FROM native_protection_intents WHERE environment=? AND contract=? AND side=? AND status='verified' ORDER BY updated_at DESC LIMIT 1",
						args: [environment, contract, side],
					})
				).rows[0]
			: null;
		const details =
			native?.order_id && client.getProtectiveStop
				? await client
						.getProtectiveStop(contract, String(native.order_id))
						.catch(() => null)
				: null;
		if (native?.order_id && client.getProtectiveStop) {
			if (details?.active === false && details.id === native.order_id && details.contract === contract && details.side === side) {
				await observeInactiveStop(db, environment, details);
			} else if (!details || details.id !== native.order_id ||
				!protectiveStopMatches(details, { contract, side, price: Number(native.price) })) {
				await suspendStopBuffer(db, environment, contract);
			}
		}
		const nativeStop = optional(row.stop_loss) ?? optional(native?.price);
		const strategyStop =
			readQuantExitPolicy(row.intent_note)?.strategyStopPrice ?? nativeStop;
		const protectedPosition = !!(
			exchange &&
			nativeStop &&
			strategyStop &&
			details &&
			details.id === native?.order_id &&
			protectiveStopMatches(details, { contract, side, price: nativeStop }, now) &&
			(mark - nativeStop) * (side === "long" ? 1 : -1) > 0
		);
		const stop = effectiveLocalStopPrice(side, nativeStop, row.intent_note) ?? nativeStop;
		const strategy = thesis
			? "portfolio"
			: String(row.opened_strategy || "unknown");
		const risk = protectedPosition
			? exposure(
					symbol,
					side,
					units,
					entry,
					mark,
					stop!,
					strategyStop!,
					policy.costBps / 2,
					0,
					policy.maxSpreadBps,
				).risk
			: units * mark;
		const openedAtMs = parseDbTimestampMs(row.opened_at);
		const actionReduceAtMs = tables.has("ai_portfolio_actions")
			? parseDbTimestampMs(
					(
						await db.execute({
							sql: "SELECT MAX(updated) AS ts FROM ai_portfolio_actions WHERE target=? AND action='reduce' AND status='settled'",
							args: ["position:" + uid],
						})
					).rows[0]?.ts,
				)
			: null;
		const tradeReduceAtMs = parseDbTimestampMs(
			(
				await db.execute({
					sql: "SELECT MAX(timestamp) AS ts FROM trades WHERE position_uid=? AND type='close' AND status='filled'",
					args: [uid],
				})
			).rows[0]?.ts,
		);
		const lastReduceAtMs =
			actionReduceAtMs !== null && tradeReduceAtMs !== null
				? Math.max(actionReduceAtMs, tradeReduceAtMs)
				: (actionReduceAtMs ?? tradeReduceAtMs);
		const lastAddAtMs = parseDbTimestampMs(
			(
				await db.execute({
					sql: "SELECT MAX(timestamp) AS ts FROM trades WHERE position_uid=? AND type='open' AND status='filled' AND order_id<>?",
					args: [uid, String(row.entry_order_id || "")],
				})
			).rows[0]?.ts,
		);
		const lastStopTightenAtMs = tables.has("ai_portfolio_actions")
			? parseDbTimestampMs(
					(
						await db.execute({
							sql: "SELECT MAX(updated) AS ts FROM ai_portfolio_actions WHERE target=? AND action='tighten_stop' AND status='settled'",
							args: ["position:" + uid],
						})
					).rows[0]?.ts,
				)
			: null;
		const rowLeverage = optional(row.leverage);
		const rowTakeProfit = optional(row.profit_target);
		const addCount = Math.max(0, Math.floor(Number(row.pyramid_layer_index || 0)));
		const accFunding = getAccumulatedFundingByPosition(uid, symbol, side);
		const rawCurrentRate = marketFundingBySymbol?.get(symbol) ?? null;
		const adverseCurrentRate =
			typeof rawCurrentRate === "number" && Number.isFinite(rawCurrentRate)
				? (side === "long" ? rawCurrentRate : -rawCurrentRate)
				: null;
		const accumulatedPercent = accFunding ? Number(accFunding.accumulatedPercent.toFixed(4)) : 0;
		const settlementCount = accFunding ? accFunding.settlementCount : 0;
		const holdingHours =
			accFunding && Number.isFinite(accFunding.openedAt)
				? Number((Math.max(0, now - accFunding.openedAt) / 3600_000).toFixed(1))
				: openedAtMs !== null
					? Number((Math.max(0, now - openedAtMs) / 3600_000).toFixed(1))
					: 0;
		const fundingLevel: HoldingFundingCost["level"] =
			accumulatedPercent >= 1.0 ||
			(accumulatedPercent >= 0.6 && adverseCurrentRate !== null && adverseCurrentRate >= 0.001)
				? "critical"
				: accumulatedPercent >= 0.5 ||
					  (adverseCurrentRate !== null && adverseCurrentRate >= 0.0008)
					? "warning"
					: "normal";
		const fundingCost: HoldingFundingCost | undefined =
			accFunding || (adverseCurrentRate !== null && Math.abs(adverseCurrentRate) >= 0.0003)
				? {
						adverseCurrentRate:
							adverseCurrentRate !== null ? Number(adverseCurrentRate.toFixed(6)) : null,
						accumulatedPercent,
						settlementCount,
						holdingHours,
						level: fundingLevel,
					}
				: undefined;
		holdings.push({
			uid,
			symbol,
			owner,
			side,
			strategy,
			quantity,
			entry,
			mark,
			stop,
			...(rowTakeProfit ? { takeProfit: rowTakeProfit } : {}),
			...(rowLeverage ? { leverage: rowLeverage } : {}),
			addCount,
			risk,
			notional: units * mark,
			protected: protectedPosition,
			fingerprint: positionFingerprint(row),
			profile: String(row.risk_profile),
			...(openedAtMs !== null ? { openedAtMs } : {}),
			...(lastReduceAtMs !== null ? { lastReduceAtMs } : {}),
			...(lastAddAtMs !== null ? { lastAddAtMs } : {}),
			...(lastStopTightenAtMs !== null ? { lastStopTightenAtMs } : {}),
			...(fundingCost ? { fundingCost } : {}),
			thesis,
			canExit: !!(
				proof &&
				thesis?.exitPermission?.allowed === true &&
				owner === "ai" &&
				row.opened_strategy === "portfolio" &&
				!isPositionAutoManagePaused(row.intent_note) &&
				!differences.length &&
				(await exitPermission()).allowed
			),
		});
	}
	for (const tp of tokenizedOwnership.positions) {
		const exchange = actual.find(
			(p) => p.contract === tp.contract && getExchangePositionSide(p) === tp.side,
		);
		const info = await client.getContractInfo(tp.contract).catch(() => null);
		const multRaw = Number(info?.quantoMultiplier ?? info?.quanto_multiplier ?? 1);
		const mult = Number.isFinite(multRaw) && multRaw > 0 ? multRaw : 1;
		const mark = optional(exchange?.markPrice) ?? tp.entryPrice ?? 0;
		const entry = tp.entryPrice ?? mark;
		if (!(mark > 0) || !(entry > 0)) continue;
		const units = tp.quantity * mult;
		const stop = tp.stopLoss ?? null;
		const details =
			tp.nativeStopOrderId && client.getProtectiveStop
				? await client
						.getProtectiveStop(tp.contract, tp.nativeStopOrderId)
						.catch(() => null)
				: null;
		const protectedPosition = !!(
			exchange &&
			stop &&
			details &&
			details.id === tp.nativeStopOrderId &&
			protectiveStopMatches(details, { contract: tp.contract, side: tp.side, price: stop }, now) &&
			(mark - stop) * (tp.side === "long" ? 1 : -1) > 0
		);
		const risk = protectedPosition
			? exposure(
					tp.symbol,
					tp.side,
					units,
					entry,
					mark,
					stop!,
					stop!,
					policy.costBps / 2,
					0,
					policy.maxSpreadBps,
				).risk
			: units * mark;
		holdings.push({
			uid: `equity:${tp.positionId}`,
			symbol: tp.symbol,
			owner: "equity_perp",
			side: tp.side,
			strategy: "us_equity_perp",
			quantity: tp.quantity,
			entry,
			mark,
			stop,
			risk,
			notional: units * mark,
			protected: protectedPosition,
			externalObserveOnly: Boolean(tp.externalObserveOnly),
			fingerprint: `equity:${tp.positionId}:${tp.quantity}`,
			profile: "us_equity_perp",
			canExit: false,
		});
	}
	const orders: Reservation[] = [];
	for (const r of (
		await db.execute({
			sql: "SELECT * FROM account_risk_reservations WHERE environment=? AND status NOT IN ('released','settled')",
			args: [environment],
		})
	).rows) {
		const ratio = positive(r.remaining) / positive(r.quantity);
		if (ratio > 1) throw Error("reservation_overflow");
		orders.push({
			id: String(r.id),
			remaining: Number(r.remaining),
			owner: String(r.owner),
			strategy: r.owner === "ai" ? "portfolio" : String(r.owner),
			symbol: String(r.symbol),
			side: r.side as "long" | "short",
			status: String(r.status),
			risk: positive(r.risk) * ratio,
			notional: positive(r.notional) * ratio,
		});
	}
	if (
		tables.has("quant_order_intents") &&
		(
			await db.execute(
				"SELECT 1 FROM quant_order_intents WHERE status NOT IN ('completed','unfilled','aborted') LIMIT 1",
			)
		).rows.length
	)
		blocks.push("quant_pending");
	const pending = await readCryptoRiskRows("resting_orders", () => client.getPendingOrderRisk({ entry: true }));
	const verifiedResting = new ManagedRestingOrders();
	if (tables.has("llm_resting_orders")) {
		const restingCols = new Set(
			(await db.execute("PRAGMA table_info(llm_resting_orders)")).rows.map((r) => String(r.name)),
		);
		const ownerSelect = restingCols.has("owner")
			? restingCols.has("intent_note")
				? "COALESCE(NULLIF(owner,''), CASE WHEN COALESCE(intent_note,'') LIKE '%midterm_4h%' THEN 'midterm_4h_trend' ELSE '' END) AS owner"
				: "owner"
			: restingCols.has("intent_note")
				? "CASE WHEN COALESCE(intent_note,'') LIKE '%midterm_4h%' THEN 'midterm_4h_trend' ELSE '' END AS owner"
				: "'' AS owner";
		const restingRows = await readCryptoRiskRows("resting_orders", async () => (
			await db.execute({
				sql: `SELECT id,symbol,contract,side,order_id,limit_price,quantity,filled_quantity,stop_loss,${ownerSelect},status,expires_at FROM llm_resting_orders WHERE environment=? AND status IN ('uncertain','preparing','open')`,
				args: [environment],
			})
		).rows);
		let hasBlockingResting = false;
		for (const row of restingRows) {
			const status = String(row.status);
			if (preparingId && row.id === preparingId && row.owner === "portfolio" && status === "preparing") continue;
			const portfolio = row.owner === "portfolio";
			const known =
				status === "open" &&
				(row.owner === "midterm_4h_trend" || portfolio) &&
				typeof row.order_id === "string" &&
				row.order_id.trim().length > 0 &&
				Number(row.limit_price) > 0 &&
				Number(row.stop_loss) > 0 &&
				Number(row.quantity) > Number(row.filled_quantity || 0);
			if (!known || (portfolio && (!Array.isArray(pending) ||
				!pending.some(p => !p.reduceOnly && p.kind === "regular" && p.id === row.order_id && p.contract.replace(/_?USDT$/, "") === row.symbol)))) {
				hasBlockingResting = true;
				continue;
			}
			const side = row.side === "short" ? "short" : "long";
			const entry = Number(row.limit_price);
			const stop = Number(row.stop_loss);
			const validStop = side === "short" ? stop > entry : stop < entry;
			if (!validStop) {
				hasBlockingResting = true;
				continue;
			}
			const symbol = String(row.symbol).replace(/_USDT$/, "");
			const remaining = Number(row.quantity) - Number(row.filled_quantity || 0);
			const info = await client.getContractInfo(symbol + "_USDT").catch(() => null);
			const mult = Number(info?.quantoMultiplier ?? info?.quanto_multiplier ?? 1);
			const units = remaining * (Number.isFinite(mult) && mult > 0 ? mult : 1);
			const notional = units * entry;
			const risk = exposure(
				symbol,
				side,
				units,
				entry,
				entry,
				stop,
				stop,
				policy.costBps / 2,
				0,
				policy.maxSpreadBps,
			).risk;
			verifiedResting.add(String(row.order_id), String(row.contract));
			orders.push({
				id: portfolio ? String(row.id) : "4h:" + String(row.id),
				remaining,
				owner: portfolio ? "ai" : "quant",
				strategy: portfolio ? "portfolio" : "midterm_4h",
				...(portfolio ? { limit: entry, stop, expires: Date.parse(String(row.expires_at)) } : {}),
				symbol,
				side,
				status: portfolio ? "resting" : "open",
				risk,
				notional,
			});
		}
		if (hasBlockingResting) blocks.push("resting_pending");
	}
	if (tables.has("tokenized_stock_resting_orders")) {
		const eqRestingRows = (
			await db.execute({
				sql: "SELECT id,symbol,contract,side,order_id,limit_price,quantity,filled_quantity,stop_loss,status,expires_at FROM tokenized_stock_resting_orders WHERE environment=? AND execution_mode<>'dry_run' AND status IN ('preparing','uncertain','open')",
				args: [environment],
			})
		).rows;
		for (const row of eqRestingRows) {
			const orderId = typeof row.order_id === "string" ? row.order_id.trim() : "";
			if (String(row.status) === "open" && orderId) {
				const symbol = String(row.symbol || "").replace(/_?USDT$/i, "");
				const side = row.side === "short" ? "short" : "long";
				const entry = Number(row.limit_price || 0);
				const stop = Number(row.stop_loss || 0);
				const remaining = Math.max(0, Number(row.quantity || 0) - Number(row.filled_quantity || 0));
				if (entry > 0 && remaining > 0) {
					const notional = remaining * entry;
					const validStop = side === "short" ? stop > entry : stop > 0 && stop < entry;
					if (validStop) verifiedResting.add(orderId, String(row.contract));
					const risk = validStop
						? exposure(symbol, side, remaining, entry, entry, stop, stop, policy.costBps / 2, 0, policy.maxSpreadBps).risk
						: notional * 0.03;
					orders.push({
						id: "eq:" + String(row.id),
						remaining,
						owner: "equity_perp",
						strategy: "us_equity_gtx",
						limit: entry,
						stop: validStop ? stop : undefined,
						expires: Date.parse(String(row.expires_at)),
						symbol,
						side,
						status: "open",
						risk,
						notional,
					});
				}
			}
		}
	}
	if (
		!Array.isArray(pending) ||
		pending.some((p) => p.reduceOnly !== true && !verifiedResting.matches(p))
	)
		blocks.push("pending_order");
	if (
		tables.has("position_action_intents") &&
		(
			await db.execute({
				sql: "SELECT 1 FROM position_action_intents WHERE status NOT IN ('failed','committed') AND intent_id<>? LIMIT 1",
				args: [selfIntent],
			})
		).rows.length
	)
		blocks.push("action_pending");
	return { holdings, orders, blocks };
}

export async function capturePortfolio(input: {
	db: Client;
	client: IExchangeClient;
	epoch: string;
	policy: Policy;
	cycle: string;
	signalBatch?: import("../scanner/portfolioSignals").SignalBatch;
	recheck?: import("./review").WaitWindow;
	reviewOnly?: boolean;
	reviewSignals?: import("../scanner/portfolioSignals").BridgeEvidence[];
	allowed: string[];
	risk: () => LiveAccountRisk | null;
	eventRisk: () => Promise<{ blocked: boolean; reasons: string[] }>;
	marketGate?: boolean;
	now?: () => number;
}) {
	const {
		db,
		client,
		epoch,
		policy,
		cycle,
		allowed,
		risk,
		eventRisk,
		now = Date.now,
	} = input;
	await initPortfolio(db);
	const environment = quantEnvironment().id;
	const symbols = [
		...new Set([
			"BTC",
			"ETH",
			...allowed,
			...(
				await db.execute(
					"SELECT symbol FROM positions WHERE ABS(CAST(quantity AS REAL))>0",
				)
			).rows.map((p) => String(p.symbol).replace(/_USDT$/, "")),
		]),
	].sort();
	const markets: Market[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: 4 }, async () => {
			while (next < symbols.length) {
				const symbol = symbols[next++];
				try {
					markets.push(await readMarket(client, symbol, now));
				} catch {
					/* Coverage and exclusion are recorded by the snapshot builder. */
				}
			}
		}),
	);
	const marketFundingBySymbol = new Map<string, number | null>(
		markets.map((m) => [m.symbol, m.funding]),
	);
	const { holdings, orders, blocks } = await readBook(
		db,
		client,
		environment,
		policy,
		now(),
		"",
		"",
		marketFundingBySymbol,
	);
	// Read the final book before filling gaps so out-of-universe resting orders
	// contribute real hourly returns without expanding the entry universe.
	const extraSeries = new Map<string, unknown[]>();
	const missing = [...new Set([...holdings,...orders].map(o=>o.symbol))].filter(symbol=>!markets.some(m=>m.symbol===symbol));
	for (let i=0; i<missing.length; i+=4) {
		await Promise.all(missing.slice(i,i+4).map(async symbol=>{
			const bars = await client.getFuturesCandles(symbol+"_USDT","1h",80).catch(()=>[]);
			extraSeries.set(symbol,bars);
		}));
	}
	// A review may use a wallet-only display snapshot alongside the independently
	// verified risk below. Never infer zero PnL from that partial display.
	const readAccount = async () => {
		const account = await readEntryEvidence(db, () => client.getFuturesAccount());
		const halt = account.unrealisedPnl === undefined
			? await getAccountHalt(db)
			: (await inspectAndApplyAccountSafety(db, account)).halt;
		return { account, halt };
	};
	const [{ account, halt }, [event, aiSlots, aiLeverage, maxPositions, mode]] =
		await withEntryAccount(readAccount(), () => Promise.all([
			eventRisk(),
			getAiLoopMaxPositions(),
			getAiLoopMaxLeverage(),
			getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS),
			getRuntimeString(
				"OPERATION_SAFETY_MODE",
				process.env.OPERATION_SAFETY_MODE || "normal",
			),
		]));
	const quoteCutoff = now() - portfolioQuoteMaxAgeMs;
	const expiredQuotes = markets.filter(
		(market) => market.observedAt < quoteCutoff,
	);
	let nextQuote = 0;
	await Promise.all(
		Array.from({ length: Math.min(4, expiredQuotes.length) }, async () => {
			while (nextQuote < expiredQuotes.length) {
				const market = expiredQuotes[nextQuote++];
				try {
					Object.assign(
						market,
						await readMarketQuote(client, market.symbol + "_USDT", market.multiplier, now),
					);
				} catch {
					// The snapshot still excludes the expired quote when the refresh fails.
				}
			}
		}),
	);
	const verified = risk();
	if (
		!verified ||
		verified.status !== "verified" ||
		quantEnvironment().id !== environment
	)
		throw Error("risk_unavailable");
	const asOf = now();
	const dailyLoss = await dayLoss(db, environment, asOf).catch(() => {
		blocks.push("daily_loss_unknown");
		return policy.dailyLoss;
	});
	const makerEnabled = policy.resting === true &&
		(await getRuntimeString("LLM_RESTING_LIMIT_ORDER_ENABLED", process.env.LLM_RESTING_LIMIT_ORDER_ENABLED || "false"))
			.trim().toLowerCase() === "true";
	const optionsMacroEnabled =
		(await getRuntimeString("PORTFOLIO_OPTIONS_MACRO_ENABLED", process.env.PORTFOLIO_OPTIONS_MACRO_ENABLED || "false"))
			.trim().toLowerCase() === "true";
	const optionsMacro = optionsMacroEnabled
		? await readOptionsMacroContext({ now: now() }).catch(() => null)
		: null;
	const adaptationState = await readAdaptationState(db, environment, asOf).catch(
		() => null,
	);
	if (event.blocked) blocks.push("event_risk");
	if (input.reviewOnly) blocks.push("review_only");
	if (halt || mode !== "normal") blocks.push("account_halt");
	return buildPortfolioSnapshot(
		{
			environment,
			epoch,
			policy,
			cycle,
			makerEnabled,
			...(optionsMacro ? { optionsMacro } : {}),
			...(adaptationState
				? {
						adaptation: {
							version: adaptationState.championVersion,
							knobs: adaptationState.championKnobs,
						},
					}
				: {}),
			signalBatch: input.signalBatch,
			reviewSignals: input.reviewSignals,
			recheck: input.recheck,
			extraSeries,
			allowed,
			holdings,
			orders,
			blocks,
			events: event.reasons,
			exitPermission: await exitPermission(),
			asOf,
			markets,
			account: {
				basis: verified.basis,
				asOf: Date.parse(verified.observedAt),
				equity: positive(verified.currentEquity),
				wallet: Number(account.total),
				available: Number(account.available),
				dailyLoss,
				remainingLoss: verified.remainingLossCapacity,
				blocked: verified.blockNew,
				warn: verified.warn,
				held: holdings.length,
				reserved: orders.length,
				maxPositions,
				aiHeld: holdings.filter((p) => p.owner === "ai" || p.owner === "scanner").length,
				aiReserved: orders.filter((p) => p.owner === "ai").length,
				aiSlots,
				aiLeverage,
			},
		},
		(input.marketGate ?? policy.mode === "execute")
			? (await import("../tools/trading/tradeExecution")).portfolioMarketGate
			: undefined,
	);
}
