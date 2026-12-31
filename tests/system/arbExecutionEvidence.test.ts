import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { alignCrossExchangeSizing, sizeConfirmedHedge } from "../../src/services/arbPaper/sizingAligner";
import { openIsolatedArbDb } from "../../src/arbExec/db";
import { ArbExecError, ArbExecutionEngine } from "../../src/arbExec/executionEngine";
import type { ServerSizingReader } from "../../src/arbExec/executionSizing";
import { ArbPrivateStreamPool } from "../../src/arbExec/privateStreamPool";
import { createArbExecServerApp } from "../../src/arbExec/server";
import { signIpcRequest, StepUpAuthService } from "../../src/arbExec/stepUpAuth";
import { ARB_CONFIRM_PHRASES } from "../../src/arbExec/types";
import type { ArbVenueTransport, VenueProtocolPayload, TransportOrderSubmitResult, TransportOrderQueryResult } from "../../src/arbExec/venueAdapters";
import { makeSizingInput, makeValidTestnetProof, mockSizingReader, planRequest } from "./helpers/arbSizing";

type Snapshot = Awaited<ReturnType<ServerSizingReader>>;
type Stage = Parameters<ServerSizingReader>[0]["stage"];

async function fixture() {
	let clock = Date.now();
	const nowMs = () => clock;
	const db = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", nowMs });
	const password = randomUUID();
	const stepUpAuth = new StepUpAuthService({ adminPassword: password, nowMs });
	const streamPool = new ArbPrivateStreamPool(nowMs);
	const submitted: VenueProtocolPayload[] = [];
	const reads: Stage[] = [];
	const operatorId = "fixture";
	const issue = (action: "open" | "close" | "binding_save", targetScope: string) =>
		stepUpAuth.issueStepUpToken({ operatorId, action, password, targetScope }).token;
	const validFill = (quantity: string, status: "FILLED" | "CANCELLED_VERIFIED" | "PARTIALLY_FILLED" = "FILLED"): TransportOrderSubmitResult => ({
		kind: "ACKED_OR_FILLED", exchangeOrderId: `order${submitted.length}`, status,
		filledBaseQty: quantity, avgFillPrice: "100", feeUsdt: 0.01, fills: [
			{ exchangeFillId: `fill${submitted.length}`, fillBaseQty: quantity, fillPrice: "100", feeUsdt: 0.01, fillTimeMs: clock },
		],
	});
	let queries = 0;
	const controls = {
		edit: (_stage: Stage, _snap: Snapshot) => {},
		first: (): TransportOrderSubmitResult => validFill("2"),
		query: (): TransportOrderQueryResult => ({ kind: "NOT_FOUND" }),
		loss: 0,
	};
	const transport: ArbVenueTransport = {
		async submitOrder(p) {
			submitted.push(p);
			if (submitted.length === 1) return controls.first();
			return validFill(String(p.body.sz ?? p.body.quantity));
		},
		async queryOrder() { queries++; return controls.query(); },
		async cancelOrder() { throw new Error("unexpected cancel"); },
		async fetchAccountSnapshot(req) {
			return {
				...req, observedAt: clock, positions: [],
				openOrderIds: [], openConditionalOrderIds: [], riskMetrics: {
					availableBalanceUsdt: 5000, equityUsdt: 5000, maintenanceMarginUsdt: 5,
					rawMarginMetric: 1, rawMarginMetricName: "marginRatioPct", rawDirection: "higher_is_riskier",
				},
			};
		},
	};
	const read = mockSizingReader(nowMs, makeSizingInput);
	const engine = new ArbExecutionEngine({
		mode: "testnet", transport, db, stepUpAuth, streamPool, nowMs,
		serverSizingReader: async ctx => {
			reads.push(ctx.stage);
			const snap = await read(ctx);
			controls.edit(ctx.stage, snap);
			return snap;
		},
		dailyLossReader: async () => controls.loss,
	});
	for (const exchange of ["binance", "okx"] as const) {
		const binding = await engine.saveAccountBinding({
			operatorId, confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
			proof: makeValidTestnetProof(exchange, clock), stepUpToken: issue("binding_save", exchange),
		});
		streamPool.markConnected(binding.record.identityKey, true);
		streamPool.confirmRestReconciled(binding.record.identityKey);
	}
	const preview = () => engine.createExecutionPlan({ operatorId, request: planRequest() });
	const send = (planToken: string) => engine.submitOpenPosition({
		operatorId, idempotencyKey: `open_${planToken}`, planToken,
		stepUpToken: issue("open", "SOL"), confirmPhrase: ARB_CONFIRM_PHRASES.open,
	});
	const close = (positionId: string) => engine.submitClosePosition({
		operatorId, positionId, idempotencyKey: `close_${positionId}`, longCloseLimitPrice: "99", shortCloseLimitPrice: "101",
		stepUpToken: issue("close", positionId), confirmPhrase: ARB_CONFIRM_PHRASES.close,
	});
	return { db, engine, nowMs, advance: (ms: number) => { clock += ms; }, controls, submitted, reads, transport,
		preview, send, close, validFill, queryCount: () => queries };
}

async function testSizing() {
	const fx = await fixture();
	try {
		const ipcSecret = randomUUID();
		const app = createArbExecServerApp({ engine: fx.engine, nowMs: fx.nowMs, ipcSecret });
		const post = (raw: unknown) => {
			const path = "/positions/preview";
			const body = JSON.stringify(raw);
			const headers = { ...signIpcRequest(ipcSecret, "POST", path, "fixture", body, fx.nowMs()) };
			return app.request(path, { method: "POST", headers, body });
		};
		const forged = makeSizingInput(fx.nowMs(), "210");
		forged.shortSpec.contractSize = "0.1";
		for (const bad of [{ sizingInput: forged }, { ...planRequest(), shortSpec: forged.shortSpec },
			{ ...planRequest(), shortExchange: "binance" }, { ...planRequest(), targetNotionalUsdt: "NaN" }]) {
			assert.equal((await post(bad)).status, 400);
		}
		assert.deepEqual(fx.reads, []);
		assert.equal((await post(planRequest())).status, 200);
		const plan = await fx.preview();
		assert.equal(plan.alignment.shortLeg?.nativeQty, "2");
		const edits: ((s: Snapshot) => void)[] = [
			s => { s.input.shortSpec.contractSize = "0.1"; },
			s => { s.input.longSpec.ruleVersion = "changed"; },
			s => { s.input.shortSpec.availableBalanceUsdt = 0; },
			s => { s.input.shortSpec.takerFeeBps += 1; },
			s => { s.input.longAsks[0].qty = "0.5"; },
			s => { s.input.shortBids[0].price = "92"; },
			s => { s.input.longMarkPrice = null; },
			s => { s.short.network = "mainnet"; },
			s => { s.long.credentialGeneration++; },
			s => { s.long.rulesAt -= 5_001; },
			s => { s.short.bookAt += 1; },
			s => { s.short.balanceAt = Number.NaN; },
		];
		for (const change of edits) {
			fx.controls.edit = (_, s) => change(s);
			await assert.rejects(() => fx.send(plan.planToken), (e: unknown) => e instanceof ArbExecError && [409, 503].includes(e.status));
			assert.equal(fx.submitted.length, 0);
		}
		fx.controls.edit = stage => { if (stage === "submit") fx.controls.loss = Number.NaN; };
		await assert.rejects(() => fx.send(plan.planToken), (e: unknown) => e instanceof ArbExecError && e.code === "daily_loss_unavailable");
		assert.equal(fx.submitted.length, 0);
		assert.equal((await fx.engine.getStatus()).dailyLossUsdt, null, "de-risk and status remain available");
		fx.controls.loss = 0;
		fx.controls.edit = () => { fx.advance(5_001); };
		await assert.rejects(() => fx.send(plan.planToken), (e: unknown) => e instanceof ArbExecError && e.code === "repreview_required");
		assert.equal(fx.submitted.length, 0);
	} finally { await fx.db.close(); }
}

async function testFirstLeg() {
	for (const scenario of ["reject", "zero", "unknown", "partial_pending", "partial_final", "verified_after_query", "book_changed", "halted", "loss", "no_fills", "overfill", "invalid_price", "invalid_id", "different_order", "loss_while_reading", "full"] as const) {
		const fx = await fixture();
		try {
			const plan = await fx.preview();
			fx.controls.first = () => {
				switch (scenario) {
					case "reject": return { kind: "REJECTED_EXPLICIT", errorCode: "rejected", message: "fixture" };
					case "zero": return { kind: "ACKED_OR_FILLED", status: "CANCELLED_VERIFIED", exchangeOrderId: "cancel",
						filledBaseQty: "0", feeUsdt: 0, avgFillPrice: null };
					case "unknown":
					case "verified_after_query": return { kind: "UNKNOWN_OUTCOME", reason: "http_503" };
					case "invalid_price":
					case "invalid_id": {
						const fill = fx.validFill("2");
						if (fill.kind !== "ACKED_OR_FILLED") throw new Error();
						assert.ok(fill.fills?.length);
						if (scenario === "invalid_price") fill.fills[0].fillPrice = "0";
						else fill.exchangeOrderId = undefined as unknown as string;
						return fill;
					}
					case "different_order":
					case "partial_pending": return fx.validFill("1", "PARTIALLY_FILLED");
					case "partial_final": return fx.validFill("1", "CANCELLED_VERIFIED");
					case "overfill": return fx.validFill("3");
					case "no_fills": return { kind: "ACKED_OR_FILLED", status: "FILLED", exchangeOrderId: "summary",
						filledBaseQty: "2", feeUsdt: 0.01, avgFillPrice: "100" };
					case "loss": fx.controls.loss = Number.NaN; break;
				}
				return fx.validFill("2");
			};
			fx.controls.edit = (stage, snap) => {
				if (stage === "hedge" && scenario === "loss_while_reading") fx.controls.loss = Number.NaN;
				if (stage === "hedge" && scenario === "book_changed") snap.input.shortBids = [{ price: "85", qty: 500 }];
			};
			if (scenario === "different_order") fx.controls.query = () => ({
				kind: "FOUND", exchangeOrderId: "other_order", status: "CANCELLED_VERIFIED", filledBaseQty: "1",
			});
			if (scenario === "verified_after_query") fx.controls.query = () => {
				const fill = fx.validFill("1", "CANCELLED_VERIFIED");
				if (fill.kind !== "ACKED_OR_FILLED") throw new Error();
				return { ...fill, kind: "FOUND" };
			};
			if (scenario === "halted") {
				const submit = fx.transport.submitOrder;
				fx.transport.submitOrder = async (p, ctx) => {
					const result = await submit(p, ctx);
					await fx.engine.triggerHalt({ operatorId: "fixture", reason: "between_legs", systemAuto: true });
					return result;
				};
			}
			const opened = await fx.send(plan.planToken);
			const shouldHedge = ["partial_final", "verified_after_query", "full"].includes(scenario);
			const expected = shouldHedge ? 2 : 1;
			assert.equal(fx.submitted.length, expected, scenario);
			if (shouldHedge) {
				assert.equal(fx.submitted[1].body.sz, scenario === "full" ? "2" : "1");
				assert.equal(opened.positionStatus, "HEDGED_ACTIVE");
				assert.deepEqual(fx.reads, ["preview", "submit", "hedge"]);
			} else {
				assert.equal(opened.shortIntentStatus, "CANCELLED_VERIFIED");
				assert.notEqual(opened.positionStatus, "HEDGED_ACTIVE");
				if (["unknown", "no_fills", "partial_pending", "different_order", "invalid_price", "invalid_id"].includes(scenario)) {
					assert.ok(fx.queryCount() > 0);
					assert.equal(opened.positionStatus, "RECONCILING_UNKNOWN");
				}
			}
			assert.equal((await fx.send(plan.planToken)).replayed, true);
			await fx.engine.recoverOnStartup();
			assert.equal(fx.submitted.length, expected, "never replay an opening order during recovery");
		} finally { await fx.db.close(); }
	}
}

async function testPrivateEventAttribution() {
	const fx = await fixture();
	try {
		const opened = await fx.send((await fx.preview()).planToken);
		const [first] = await fx.engine.listIntentsByPosition(opened.positionId);
		const event = {
			eventId: "wrong-account", exchange: first.exchange, network: first.network, sequence: 1,
			eventTimeMs: fx.nowMs(), receivedAtMs: fx.nowMs(), contractId: first.contractId,
			positionSide: first.positionSide, accountKey: first.accountIdentityKey,
		};
		await fx.engine.handlePrivateStreamEvent({
			...event, category: "adl", accountKey: "binance:testnet:other:other", positionBaseQtyAfter: "0",
		});
		assert.equal((await fx.engine.getPosition(opened.positionId))?.longConfirmedBaseQty, "2");
		assert.ok(first.exchangeOrderId);
		const fill = {
			...event, category: "fill" as const, side: first.side, clientOrderId: first.clientOrderId,
			exchangeOrderId: first.exchangeOrderId, exchangeFillId: "foreign", fillBaseQty: "1", fillPrice: "100", feeUsdt: 0.01,
		};
		await fx.engine.handlePrivateStreamEvent({ ...fill, eventId: "wrong-contract", contractId: "ETHUSDT" });
		await fx.engine.handlePrivateStreamEvent({
			...fill, sequence: 2, eventId: "wrong-order", exchangeOrderId: "other", exchangeFillId: "foreign2",
		});
		assert.equal((await fx.engine.getPosition(opened.positionId))?.longConfirmedBaseQty, "2");
		const bill = {
			network: first.network, exchange: first.exchange, accountKey: first.accountIdentityKey, contractId: first.contractId,
			externalBillId: "funding_1", positionId: first.positionId, amountUsdt: 0.33, fundingTimeMs: fx.nowMs(),
		};
		await fx.engine.recordFundingBillImmutable(bill);
		assert.equal((await fx.engine.recordFundingBillImmutable({ ...bill, contractId: "ETHUSDT" })).ledgerId, null);
		assert.equal((await fx.engine.getPosition(opened.positionId))?.accountingStatus, "CONFLICT_REVIEW_REQUIRED");
	} finally { await fx.db.close(); }
}

function testGateSizing() {
	const sizing = makeSizingInput(Date.now(), "210");
	sizing.shortSpec = { ...sizing.shortSpec, exchange: "gate", contractId: "SOL_USDT", contractSize: "0.25" };
	sizing.residualLimits = { maxRelativeResidualPct: 1, maxAbsoluteResidualUsdt: 25 };
	const plan = alignCrossExchangeSizing(sizing);
	assert.equal(plan.shortLeg?.nativeQty, "8");
	const { shortLeg, worstCase } = plan;
	assert.ok(shortLeg && worstCase);
	const hedge = (qty: string) => sizeConfirmedHedge(sizing, shortLeg, qty, worstCase.conservativeRefPrice);
	assert.deepEqual(hedge("1"), { base: "1", native: "4" });
	assert.equal(hedge("1.15"), null, "flooring to the Gate contract step exceeds the residual limit");
	assert.equal(hedge("0.01"), null);
}

async function testAccounting() {
	for (const scenario of ["unsupported", "bills_error", "legacy_array", "gap", "pending_bills", "foreign_bill",
		"fills_error", "fees", "missing_fill", "wrong_order", "wrong_side", "wrong_fee", "wrong_scope", "conditional",
		"stale", "wrong_account", "opposite_side", "duplicate", "race", "clean"] as const) {
		const fx = await fixture();
		try {
			const { positionId: id } = await fx.send((await fx.preview()).planToken);
			const opened = await fx.engine.getPosition(id);
			assert.ok(opened?.shortAccountKey);
			const close = await fx.close(id);
			assert.equal(close.positionStatus, "FLAT_PENDING_ACCOUNTING");
			const at = fx.nowMs();
			fx.advance(500);
			let retry = false;
			const fault = (name: string) => !retry && scenario === name;
			const slot = async () => (await fx.db.client.execute({
				sql: "SELECT active_slot_key FROM arb_positions WHERE position_id=?", args: [id],
			})).rows[0].active_slot_key;
			const snapshot = fx.transport.fetchAccountSnapshot;
			fx.transport.fetchAccountSnapshot = async req => {
				const snap = await snapshot(req);
				if (req.exchange === "okx") {
					assert.equal(req.accountKey, opened.shortAccountKey);
					if (fault("conditional")) snap.openConditionalOrderIds = ["stop"];
					if (fault("stale")) snap.observedAt -= 5001;
					if (fault("wrong_account")) snap.accountKey = "unrelated";
					if (fault("opposite_side")) snap.positions.push({
						contractId: "SOL-USDT-SWAP", positionSide: "LONG", baseQty: "0.1",
						markPrice: "100", entryPrice: "100", liquidationPrice: null, unrealizedPnlUsdt: 0,
					});
					if (fault("race")) await fx.engine.recordFundingBillImmutable({
						...req, accountKey: opened.shortAccountKey, contractId: "SOL-USDT-SWAP", fundingTimeMs: at, positionId: id,
						externalBillId: "bill1", amountUsdt: 0.3,
					});
				}
				return snap;
			};
			const support = () => {
				fx.transport.fetchFills = async req => {
					const records = fx.submitted.flatMap((p, i) => p.exchange === req.exchange ? [{
						exchangeOrderId: `order${i + 1}`, exchangeFillId: `fill${i + 1}`,
						clientOrderId: p.clientOrderId, side: p.side, fillBaseQty: "2", fillPrice: "100", feeUsdt: 0.01, fillTimeMs: at,
					}] : []);
					if (req.exchange === "okx") {
						if (fault("fills_error")) throw new Error("page 2");
						if (fault("missing_fill")) records.pop();
						if (fault("wrong_side")) records[0].side = "BUY";
						if (fault("wrong_order")) records[0].exchangeOrderId = "other";
						if (fault("wrong_fee")) records[1].feeUsdt = Number.NaN;
						if (fault("duplicate")) records.push({ ...records[0] });
						if (fault("legacy_array")) return records;
					}
					return { ...req, records, complete: true, feesComplete: !fault("fees"),
						accountKey: fault("wrong_scope") ? "unrelated" : req.accountKey };
				};
				fx.transport.fetchFundingBills = async req => {
					if (req.exchange === "okx" && fault("bills_error")) throw new Error("page 2");
					const records = req.exchange === "okx" && (!fault("race") && scenario !== "clean") ? [{
						externalBillId: "bill1", contractId: fault("foreign_bill") ? "ETH-USDT-SWAP" : req.contractId,
						amountUsdt: 0.3, fundingTimeMs: at,
					}] : [];
					return { ...req, records, complete: true, settlementsFinal: !fault("pending_bills"),
						throughMs: req.throughMs - (fault("gap") ? 1 : 0) };
				};
			};
			const finalize = () => fx.engine.reconcilePosition(id, { finalizeAccountingIfClean: true });
			if (scenario !== "unsupported") support();
			if (scenario !== "clean") {
				const pos = await finalize();
				assert.equal(pos.positionStatus, "FLAT_PENDING_ACCOUNTING", scenario);
				assert.notEqual(pos.accountingStatus, "RECONCILED", scenario);
				assert.ok(await slot(), scenario);
				assert.ok(pos.accountingCoverage && Object.values(pos.accountingCoverage).includes(false), scenario);
				if (scenario === "foreign_bill") assert.equal(pos.realizedFundingUsdt, 0);
				if (scenario === "bills_error") assert.equal(pos.accountingCoverage.funding, false);
				if (scenario === "fees") assert.equal(pos.accountingCoverage.fees, false);
				retry = true;
				support();
			}
			const final = await finalize();
			assert.equal(final.positionStatus, "CLOSED_RECONCILED", scenario);
			assert.equal(final.realizedFundingUsdt, scenario === "clean" ? 0 : 0.3, scenario);
			assert.equal(final.realizedFeeUsdt, 0.04);
			assert.equal(await slot(), null);
			assert.equal((await fx.engine.reconcilePosition(id)).positionStatus, "CLOSED_RECONCILED");
			assert.equal((await finalize()).realizedFundingUsdt, final.realizedFundingUsdt);
			if (scenario === "clean") {
				const release = fx.nowMs();
				for (let i = 0; i < 60; i++) {
					fx.advance(1000);
					await fx.db.heartbeat();
				}
				const late = {
					contractId: final.shortContractId, externalBillId: "late-original", amountUsdt: 0.3, fundingTimeMs: at,
				};
				await fx.engine.recordFundingBillImmutable({
					...late, positionId: id, network: "testnet", accountKey: final.shortAccountKey, exchange: "okx",
				});
				const seen: number[] = [];
				fx.transport.fetchFundingBills = async req => {
					seen.push(req.throughMs);
					const following = { ...late, externalBillId: "next-trade", amountUsdt: 9, fundingTimeMs: release + 20_000 };
					const records = req.exchange === "okx" ? [late, following].filter(b => b.fundingTimeMs <= req.throughMs) : [];
					return { ...req, records, complete: true, settlementsFinal: true };
				};
				const revised = await finalize();
				assert.equal(revised.realizedFundingUsdt, 0.3, "late review cannot absorb the next trade's bill");
				assert.equal(revised.accountingStatus, "RECONCILED");
				assert.deepEqual(seen, [release, release]);
				assert.equal(await slot(), null);
			}
			assert.equal(fx.submitted.length, 4);
		} finally { await fx.db.close(); }
	}
}

testGateSizing();
await testSizing();
await testFirstLeg();
await testAccounting();
await testPrivateEventAttribution();
console.log("PASS arbExecutionEvidence.test.ts");
