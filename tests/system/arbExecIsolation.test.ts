/**
 * Batch 07 (M2.2b) Institutional Safety & Fault-Injection Regression Suite:
 * - Isolated DB (`arb.db`), single-writer process lock, immutable append-only ledger triggers
 * - Graded account identity isolation (off/paper/testnet/live, main collision, offline signed manifest, reverse invalidation)
 * - Single-host step-up auth (60s single-action token, no replay, no cross-action) & Loopback HMAC IPC
 * - 3-venue exact IOC hedge/reduce protocol contracts + static-IP 300/min egress budget + shared 429/418 fuse
 * - 15s one-time planToken, Idempotency-Key conflict (409), crash-at-SEND_STARTED recovery, NOT_FOUND != REJECTED + late fill
 * - Duplicate/out-of-order private WS, conflicting fill/funding IDs -> conflict queue
 * - Direction-normalized OKX `mgnRatio` risk assessment, excess-leg-only ADL remediation (100 vs 60 -> reduce 40)
 * - Independent halt (blocks new risk, preserves de-risk/reconcile) & two-step recovery verification
 */

import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { createArbProxyRoutes } from "../../src/api/arbProxyRoutes";
import {
	buildAccountIdentityKey,
	evaluateAccountBindingProof,
	signOfflineMainUidManifest,
} from "../../src/arbExec/accountIdentity";
import { openIsolatedArbDb } from "../../src/arbExec/db";
import { ArbExecError, ArbExecutionEngine } from "../../src/arbExec/executionEngine";
import { ArbPrivateStreamPool } from "../../src/arbExec/privateStreamPool";
import { assessVenueRisk, planExcessLegRemediation } from "../../src/arbExec/riskGuard";
import { createArbExecServerApp } from "../../src/arbExec/server";
import { IpcHmacVerifier, signIpcRequest, StepUpAuthService } from "../../src/arbExec/stepUpAuth";
import {
	ARB_CONFIRM_PHRASES,
	type ArbPrivateStreamEvent,
	defaultRiskLimitsForMode,
} from "../../src/arbExec/types";
import {
	ArbEgressBudgetSlicer,
	type ArbVenueTransport,
	type TransportFill,
	type TransportFundingBill,
	buildVenueIocOrderPayload,
	type TransportOrderQueryResult,
	type TransportOrderSubmitResult,
	type VenueProtocolPayload,
} from "../../src/arbExec/venueAdapters";
import { makeSizingInput, makeValidTestnetProof, mockSizingReader, planRequest } from "./helpers/arbSizing";


async function testDefaultsProtocolsEgressAndRiskNormalization() {
	// 1. Default mode caps: off & live start at 0!
	const liveDef = defaultRiskLimitsForMode("live");
	assert.equal(liveDef.maxNotionalPerLegUsdt, 0);
	assert.equal(liveDef.maxActivePositions, 0);
	assert.equal(liveDef.maxDailyLossUsdt, 0);

	// 2. 3-venue exact IOC protocol payloads (Binance no reduceOnly, OKX cross+ioc, Gate signed+reduce_only+t-)
	const bnClose = buildVenueIocOrderPayload({
		exchange: "binance",
		intentAction: "close",
		contractId: "SOLUSDT",
		positionSide: "LONG",
		nativeQty: "10",
		protectiveLimitPrice: "99.5",
		clientOrderId: "acSOL1234567890",
	});
	assert.equal(bnClose.body.side, "SELL");
	assert.equal(bnClose.body.positionSide, "LONG");
	assert.equal(bnClose.body.timeInForce, "IOC");
	assert.equal("reduceOnly" in bnClose.body, false, "Binance hedge mode must NEVER send reduceOnly!");

	const okxReduce = buildVenueIocOrderPayload({
		exchange: "okx",
		intentAction: "reduce",
		contractId: "SOL-USDT-SWAP",
		positionSide: "SHORT",
		nativeQty: "4",
		protectiveLimitPrice: "101.2",
		clientOrderId: "arSOL1234567890",
	});
	assert.equal(okxReduce.body.tdMode, "cross");
	assert.equal(okxReduce.body.ordType, "ioc");
	assert.equal(okxReduce.body.side, "buy");
	assert.equal(okxReduce.body.posSide, "short");
	assert.equal(okxReduce.body.reduceOnly, true);

	const gateReduce = buildVenueIocOrderPayload({
		exchange: "gate",
		intentAction: "reduce",
		contractId: "SOL_USDT",
		positionSide: "LONG",
		nativeQty: "40",
		protectiveLimitPrice: "99.1",
		clientOrderId: "arSOL1234567890abcdef123456",
	});
	assert.equal(gateReduce.body.size, -40);
	assert.equal(typeof gateReduce.body.size, "number");
	assert.equal(gateReduce.body.reduce_only, true);
	assert.equal(gateReduce.body.tif, "ioc");
	assert.ok(String(gateReduce.body.text).startsWith("t-") && String(gateReduce.body.text).length <= 28);

	// P1-6: Gate fractional contract size stays signed decimal string; fullSideFlatten emits size=0 + auto_size; t- prefix deduplicated; invalid price throws
	const gateFractional = buildVenueIocOrderPayload({
		exchange: "gate",
		intentAction: "reduce",
		contractId: "SOL_USDT",
		positionSide: "LONG",
		nativeQty: "1.2500",
		protectiveLimitPrice: "99.100",
		clientOrderId: "t-arSOL_12345",
	});
	assert.equal(gateFractional.body.size, "-1.25");
	assert.equal(gateFractional.body.price, "99.1");
	assert.equal(String(gateFractional.body.text).startsWith("t-t-"), false);
	assert.ok(String(gateFractional.body.text).startsWith("t-"));

	const gateFlatten = buildVenueIocOrderPayload({
		exchange: "gate",
		intentAction: "close",
		contractId: "SOL_USDT",
		positionSide: "SHORT",
		nativeQty: "10",
		protectiveLimitPrice: "101.5",
		clientOrderId: "acSOL9999",
		fullSideFlatten: true,
	});
	assert.equal(gateFlatten.body.size, 0);
	assert.equal("close" in gateFlatten.body, false);
	assert.equal(gateFlatten.body.reduce_only, true);
	assert.equal(gateFlatten.body.auto_size, "close_short");
	assert.throws(() => buildVenueIocOrderPayload({
		exchange: "binance",
		intentAction: "open",
		contractId: "SOLUSDT",
		positionSide: "LONG",
		nativeQty: "1",
		protectiveLimitPrice: "0",
		clientOrderId: "aoBad1",
	}));

	// 3. Static IP egress budget slicing (Binance <= 300/min + shared 429/418 fuse blocks new_risk but allows de_risk)
	let sharedFuse = false;
	const budget = new ArbEgressBudgetSlicer({
		binanceWeightPerMin: 500, // Even if caller passes 500, hard cap clamps to 300!
		isSharedFuseActive: (ex) => ex === "binance" && sharedFuse,
	});
	assert.equal(budget.getSnapshot().binance.limit, 300);
	sharedFuse = true;
	assert.equal(budget.tryAcquire("binance", 2, "new_risk").allowed, false);
	assert.equal(budget.tryAcquire("binance", 2, "de_risk_or_reconcile").allowed, true);

	// 4. Direction-normalized venue risk metrics (OKX mgnRatio LOWER = riskier!) + unknown liquidation price
	const now = Date.now();
	const okxCritical = assessVenueRisk({
		exchange: "okx",
		observedAt: now,
		rawMarginMetric: 1.1, // adjEq / mmr = 1.1 -> 90.9% usage -> emergency_takeover!
		rawMarginMetricName: "mgnRatio",
		rawDirection: "lower_is_riskier",
		markPrice: 100,
		liquidationPrice: 0, // zero liq price MUST be unknown, NEVER infinite safety!
		positionSide: "SHORT",
	}, now);
	assert.equal(okxCritical.riskLevel, "emergency_takeover");
	assert.equal(okxCritical.liquidationDistanceStatus, "unknown");
	assert.ok((okxCritical.normalizedMaintUsagePct ?? 0) > 90);

	const okxSafe = assessVenueRisk({
		exchange: "okx",
		observedAt: now,
		rawMarginMetric: 4.0, // 25% usage -> normal
		rawMarginMetricName: "mgnRatio",
		rawDirection: "lower_is_riskier",
		markPrice: 100,
		liquidationPrice: 140,
		positionSide: "SHORT",
	}, now);
	assert.equal(okxSafe.riskLevel, "normal");
	assert.equal(okxSafe.liquidationDistanceStatus, "known");

	// P1-7: OKX mgnRatio <= 0 or fresh liqDistPct <= 2.5 MUST prioritize emergency_takeover (never fall back to unknown!)
	const okxZeroMgn = assessVenueRisk({
		exchange: "okx",
		observedAt: now,
		rawMarginMetric: 0,
		rawMarginMetricName: "mgnRatio",
		rawDirection: "lower_is_riskier",
		markPrice: 100,
		liquidationPrice: null,
		positionSide: "LONG",
	}, now);
	assert.equal(okxZeroMgn.riskLevel, "emergency_takeover");
	assert.equal(okxZeroMgn.normalizedMaintUsagePct, null);
	assert.ok(okxZeroMgn.reasons.includes("invalid_non_positive_lower_is_riskier_ratio"));
	assert.ok(okxZeroMgn.reasons.includes("critical_margin_or_liquidation_proximity"));

	const liqDistCritical = assessVenueRisk({
		exchange: "binance",
		observedAt: now,
		rawMarginMetric: null,
		rawMarginMetricName: "marginRatioPct",
		rawDirection: "higher_is_riskier",
		markPrice: 100,
		liquidationPrice: 98.0, // 2.0% distance <= 2.5%
		positionSide: "LONG",
	}, now);
	assert.equal(liqDistCritical.riskLevel, "emergency_takeover");

	// 5. ADL excess-leg-only remediation: 100 LONG vs 60 SHORT -> ONLY reduce LONG by 40 (NEVER both legs!)
	const adlPlan = planExcessLegRemediation({
		longExchange: "binance",
		shortExchange: "okx",
		longConfirmedBaseQty: "100",
		shortConfirmedBaseQty: "60",
		hasUnknownRiskIncreasingOrder: false,
		longBaseStep: "1",
		longMinBaseQty: "1",
		shortBaseStep: "1",
		shortMinBaseQty: "1",
		longMinNotionalUsdt: "5",
		shortMinNotionalUsdt: "5",
		referencePrice: "100",
	});
	assert.equal(adlPlan.action, "reduce_excess_leg");
	assert.equal(adlPlan.targetLeg, "long");
	assert.equal(adlPlan.reduceBaseQty, "40");
	assert.equal(adlPlan.remainingImbalanceBaseQty, "0");

	// Sub-minimum dust remainder -> dust_below_min_qty (never chases or forces min order)
	const dustPlan = planExcessLegRemediation({
		longExchange: "binance",
		shortExchange: "okx",
		longConfirmedBaseQty: "100.3",
		shortConfirmedBaseQty: "100",
		hasUnknownRiskIncreasingOrder: false,
		longBaseStep: "1",
		longMinBaseQty: "1",
		shortBaseStep: "1",
		shortMinBaseQty: "1",
		longMinNotionalUsdt: "5",
		shortMinNotionalUsdt: "5",
		referencePrice: "10",
	});
	assert.equal(dustPlan.action, "dust_below_min_qty");
	assert.equal(dustPlan.reduceBaseQty, "0");
	assert.equal(dustPlan.remainingImbalanceBaseQty, "0.3");
}

async function testGradedAccountIdentityIsolation() {
	const now = Date.now();
	const mainAccounts = [
		{ exchange: "binance" as const, network: "testnet" as const, keyFingerprint: "fp_main_bn_1111111111111111", tradingUid: "uid_main_1", marginDomain: "dom_main_1" },
		{ exchange: "binance" as const, network: "mainnet" as const, keyFingerprint: "fp_main_bn_live_2222222222", tradingUid: "uid_main_live", marginDomain: "dom_main_live" },
	];

	// Same key fingerprint -> rejected
	const sameKey = evaluateAccountBindingProof(
		makeValidTestnetProof("binance", now, { keyFingerprint: "fp_main_bn_1111111111111111" }),
		{ environment: "testnet", mainAccounts, nowMs: now },
	);
	assert.equal(sameKey.admitted, false);
	assert.ok(sameKey.reasons.includes("key_fingerprint_collision_with_main"));

	// Different key, same UID -> rejected
	const sameUid = evaluateAccountBindingProof(
		makeValidTestnetProof("binance", now, { tradingUid: "uid_main_1" }),
		{ environment: "testnet", mainAccounts, nowMs: now },
	);
	assert.equal(sameUid.admitted, false);
	assert.ok(sameUid.reasons.includes("trading_uid_collision_with_main"));

	// Same numeric UID on DIFFERENT exchange (OKX) -> allowed!
	const diffVenueSameUid = evaluateAccountBindingProof(
		makeValidTestnetProof("okx", now, { tradingUid: "uid_main_1" }),
		{ environment: "testnet", mainAccounts, nowMs: now },
	);
	assert.equal(diffVenueSameUid.admitted, true);

	// Shared collateral or withdrawals enabled or testnet/mainnet mix -> rejected
	const badPerms = evaluateAccountBindingProof(
		makeValidTestnetProof("binance", now, {
			network: "mainnet",
			sharesCollateralWithMain: true,
			permissions: { futuresTrade: true, readOnly: false, enableWithdrawals: true, enableInternalTransfer: true },
		}),
		{ environment: "testnet", mainAccounts, nowMs: now },
	);
	assert.equal(badPerms.admitted, false);
	assert.ok(badPerms.reasons.includes("testnet_mainnet_mix_forbidden"));
	assert.ok(badPerms.reasons.includes("withdraw_permission_must_be_disabled"));
	assert.ok(badPerms.reasons.includes("internal_transfer_permission_must_be_disabled"));
	assert.ok(badPerms.reasons.includes("shared_collateral_pool_with_main_forbidden"));

	// Live Binance offline signed mainUid manifest verification
	const signingKey = "offline-manifest-signing-secret-32bytes!";
	const manifestPayload = {
		mainUid: "uid_main_live",
		subUid: "uid_sub_live_88",
		keyFingerprint: "fp_live_bn_sub_88888888888888",
		issuedAt: now - 1_000,
		expiresAt: now + 3_600_000,
	};
	const goodSig = signOfflineMainUidManifest(signingKey, manifestPayload);
	const liveOk = evaluateAccountBindingProof(
		makeValidTestnetProof("binance", now, {
			network: "mainnet",
			endpointUrl: "https://fapi.binance.com",
			keyFingerprint: manifestPayload.keyFingerprint,
			tradingUid: manifestPayload.subUid,
			marginDomain: "dom_sub_live_88",
			proofSource: "offline_signed_manifest",
			signedOfflineManifest: { ...manifestPayload, signatureHex: goodSig },
		}),
		{ environment: "live", mainAccounts, offlineManifestSigningKey: signingKey, nowMs: now },
	);
	assert.equal(liveOk.admitted, true);

	const liveTampered = evaluateAccountBindingProof(
		makeValidTestnetProof("binance", now, {
			network: "mainnet",
			endpointUrl: "https://fapi.binance.com",
			keyFingerprint: manifestPayload.keyFingerprint,
			tradingUid: manifestPayload.subUid,
			marginDomain: "dom_sub_live_88",
			proofSource: "offline_signed_manifest",
			signedOfflineManifest: { ...manifestPayload, signatureHex: "0".repeat(64) },
		}),
		{ environment: "live", mainAccounts, offlineManifestSigningKey: signingKey, nowMs: now },
	);
	assert.equal(liveTampered.admitted, false);
	assert.ok(liveTampered.reasons.includes("offline_manifest_signature_invalid"));

	// P0-2: Strict URL hostname parsing blocks spoofing domains, userinfo tricks, and custom ports
	for (const spoofUrl of [
		"https://demo-fapi.binance.com.evil.com",
		"https://demo-fapi.binance.com@attacker.com/fapi",
		"https://demo-fapi.binance.com:8443",
		"http://demo-fapi.binance.com",
	]) {
		const spoofed = evaluateAccountBindingProof(
			makeValidTestnetProof("binance", now, { endpointUrl: spoofUrl }),
			{ environment: "testnet", mainAccounts, nowMs: now },
		);
		assert.equal(spoofed.admitted, false, `Spoof URL must be rejected: ${spoofUrl}`);
		assert.ok(spoofed.reasons.some((r) => r.startsWith("non_official_testnet_endpoint:")));
	}

	// P0-1: readOnly=true rejected; live mode without mainAccounts registry rejected; Binance live without signedOfflineManifest rejected
	const readOnlyCheck = evaluateAccountBindingProof(
		makeValidTestnetProof("binance", now, {
			permissions: { futuresTrade: true, readOnly: true, enableWithdrawals: false, enableInternalTransfer: false },
		}),
		{ environment: "testnet", mainAccounts, nowMs: now },
	);
	assert.equal(readOnlyCheck.admitted, false);
	assert.ok(readOnlyCheck.reasons.includes("read_only_key_cannot_trade"));

	const liveNoRegistry = evaluateAccountBindingProof(
		makeValidTestnetProof("okx", now, {
			network: "mainnet",
			endpointUrl: "https://www.okx.com",
			isSimulatedHeader: false,
			proofSource: "exchange_api",
		}),
		{ environment: "live", mainAccounts: [], nowMs: now },
	);
	assert.equal(liveNoRegistry.admitted, false);
	assert.ok(liveNoRegistry.reasons.includes("main_account_registry_missing_for_live"));

	const liveBinanceNoManifest = evaluateAccountBindingProof(
		makeValidTestnetProof("binance", now, {
			network: "mainnet",
			endpointUrl: "https://fapi.binance.com",
			proofSource: "exchange_api",
		}),
		{ environment: "live", mainAccounts, offlineManifestSigningKey: signingKey, nowMs: now },
	);
	assert.equal(liveBinanceNoManifest.admitted, false);
	assert.ok(liveBinanceNoManifest.reasons.includes("binance_live_requires_signed_offline_manifest"));
}

async function testDbSingleWriterImmutabilityStepUpAndIpc() {
	let clock = 1_767_200_000_000;
	const sharedMem = createClient({ url: ":memory:" });
	const db1 = await openIsolatedArbDb({ environment: "testnet", existingClient: sharedMem, instanceId: "inst_1", nowMs: () => clock });
	assert.equal(db1.writerEpoch, 1);

	// Second writer while lease active MUST be rejected (no split-brain dual active!)
	await assert.rejects(
		() => openIsolatedArbDb({ environment: "testnet", existingClient: sharedMem, instanceId: "inst_2", nowMs: () => clock }),
		/arb_writer_lock_held_by_another_instance/,
	);

	// After lease expiry, inst_2 takes over with epoch=2, and inst_1 is fenced!
	clock += 40_000;
	// P0-3: Even BEFORE another instance takes over, an expired lease MUST fail assertWriterEpoch() AND heartbeat()!
	await assert.rejects(() => db1.assertWriterEpoch(), /arb_writer_epoch_fenced/);
	await assert.rejects(() => db1.heartbeat(), /arb_writer_heartbeat_lost_lease/);

	// P0-3: Cross-environment DB reuse MUST be rejected; sharing trading.db MUST be rejected
	await assert.rejects(
		() => openIsolatedArbDb({ environment: "live", existingClient: sharedMem, instanceId: "inst_live_bad", nowMs: () => clock }),
		/arb_db_environment_mismatch/,
	);
	await assert.rejects(
		() => openIsolatedArbDb({ environment: "testnet", filePath: "/data/trading.db", nowMs: () => clock }),
		/arb_db_cannot_point_to_main_trading_db/,
	);

	const db2 = await openIsolatedArbDb({ environment: "testnet", existingClient: sharedMem, instanceId: "inst_2", nowMs: () => clock });
	assert.equal(db2.writerEpoch, 2);
	await assert.rejects(() => db1.assertWriterEpoch(), /arb_writer_epoch_fenced/);

	// P2-2: DELETE immutability triggers on arb_plans / arb_operations / arb_leg_intents / arb_conflict_queue / arb_consumed_step_up_tokens
	await sharedMem.execute({
		sql: `INSERT INTO arb_consumed_step_up_tokens (jti, operator_id, action, consumed_at)
			VALUES ('jti_imm_1', 'admin', 'open', ?)`,
		args: [clock],
	});
	await assert.rejects(
		() => sharedMem.execute("DELETE FROM arb_consumed_step_up_tokens WHERE jti = 'jti_imm_1'"),
		/immutable_audit_ledger/,
	);

	// Immutable ledger trigger check: UPDATE & DELETE on arb_order_events MUST abort!
	await sharedMem.execute({
		sql: `INSERT INTO arb_order_events (event_id, environment, intent_id, position_id, exchange, client_order_id, event_type, detail_json, writer_epoch, created_at)
			VALUES ('oe_1', 'testnet', 'int_1', 'pos_1', 'binance', 'ao1', 'SEND_STARTED', '{}', 2, '2026-12-31T00:00:00Z')`,
		args: [],
	});
	await assert.rejects(
		() => sharedMem.execute("UPDATE arb_order_events SET event_type = 'TAMPERED' WHERE event_id = 'oe_1'"),
		/immutable_audit_ledger/,
	);
	await assert.rejects(
		() => sharedMem.execute("DELETE FROM arb_order_events WHERE event_id = 'oe_1'"),
		/immutable_audit_ledger/,
	);

	// Step-up auth: wrong password -> 401; wildcard targetScope forbidden on scoped actions (P1-1); 5 failures lock out (429)
	const stepUp = new StepUpAuthService({ adminPassword: "ArbSuperSecret2026!", nowMs: () => clock });
	assert.throws(() => stepUp.issueStepUpToken({ password: "wrong", operatorId: "admin", action: "open", targetScope: "SOL" }));
	assert.throws(
		() => stepUp.issueStepUpToken({ password: "ArbSuperSecret2026!", operatorId: "admin", action: "open", targetScope: "*" }),
		/必须绑定明确的目标范围/,
	);
	const lockStepUp = new StepUpAuthService({ adminPassword: "ArbSuperSecret2026!", nowMs: () => clock });
	for (let i = 0; i < 5; i++) {
		assert.throws(() => lockStepUp.issueStepUpToken({ password: "bad", operatorId: "bruteforcer", action: "halt" }));
	}
	assert.throws(
		() => lockStepUp.issueStepUpToken({ password: "ArbSuperSecret2026!", operatorId: "bruteforcer", action: "halt" }),
		/失败|锁定/,
	);
	const tokOpen = stepUp.issueStepUpToken({ password: "ArbSuperSecret2026!", operatorId: "admin", action: "open", targetScope: "SOL" });
	// Wrong action rejected BEFORE consumption
	await assert.rejects(
		() => stepUp.verifyAndConsumeToken(sharedMem, tokOpen.token, { operatorId: "admin", action: "close", targetScope: "SOL" }),
		/禁止跨动作复用/,
	);
	// Valid consumption succeeds once
	await stepUp.verifyAndConsumeToken(sharedMem, tokOpen.token, { operatorId: "admin", action: "open", targetScope: "SOL" });
	// Replay MUST be rejected (409)
	await assert.rejects(
		() => stepUp.verifyAndConsumeToken(sharedMem, tokOpen.token, { operatorId: "admin", action: "open", targetScope: "SOL" }),
		/禁止重放/,
	);

	// HMAC IPC verifier: valid -> ok, replayed nonce -> fail, tampered body -> fail, tampered Idempotency-Key -> fail (P2-1)
	const secret = "ipc-hmac-shared-secret-at-least-32-chars";
	const verifier = new IpcHmacVerifier(secret, () => clock);
	const headers = signIpcRequest(secret, "POST", "/halt", "admin", '{"reason":"x"}', clock, "idem_hmac_1");
	const okCheck = verifier.verify({
		method: "POST",
		pathAndQuery: "/halt",
		headers: {
			ts: headers["x-arb-ipc-ts"],
			nonce: headers["x-arb-ipc-nonce"],
			actor: headers["x-arb-ipc-actor"],
			sig: headers["x-arb-ipc-sig"],
			idempotencyKey: "idem_hmac_1",
		},
		rawBody: '{"reason":"x"}',
	});
	assert.equal(okCheck.ok, true);
	// Replay same nonce -> rejected
	const replayCheck = verifier.verify({
		method: "POST",
		pathAndQuery: "/halt",
		headers: {
			ts: headers["x-arb-ipc-ts"],
			nonce: headers["x-arb-ipc-nonce"],
			actor: headers["x-arb-ipc-actor"],
			sig: headers["x-arb-ipc-sig"],
			idempotencyKey: "idem_hmac_1",
		},
		rawBody: '{"reason":"x"}',
	});
	assert.equal(replayCheck.ok, false);
	// Tampered Idempotency-Key -> rejected (P2-1)
	const headersIdem = signIpcRequest(secret, "POST", "/positions/open", "admin", '{"planToken":"p"}', clock, "idem_orig");
	const tamperIdem = verifier.verify({
		method: "POST",
		pathAndQuery: "/positions/open",
		headers: {
			ts: headersIdem["x-arb-ipc-ts"],
			nonce: headersIdem["x-arb-ipc-nonce"],
			actor: headersIdem["x-arb-ipc-actor"],
			sig: headersIdem["x-arb-ipc-sig"],
			idempotencyKey: "idem_tampered",
		},
		rawBody: '{"planToken":"p"}',
	});
	assert.equal(tamperIdem.ok, false);
	// Tampered body -> rejected
	const headers2 = signIpcRequest(secret, "POST", "/halt", "admin", '{"reason":"x"}', clock);
	const tamperCheck = verifier.verify({
		method: "POST",
		pathAndQuery: "/halt",
		headers: { ts: headers2["x-arb-ipc-ts"], nonce: headers2["x-arb-ipc-nonce"], actor: headers2["x-arb-ipc-actor"], sig: headers2["x-arb-ipc-sig"] },
		rawBody: '{"reason":"y"}',
	});
	assert.equal(tamperCheck.ok, false);
}

/** Independent simulated venue records. Include the exchange-side fills behind ADL and lost acknowledgements. */
function captureStatements(transport: ArbVenueTransport) {
	const fills: Array<TransportFill & { exchange: VenueProtocolPayload["exchange"] }> = [];
	const submit = transport.submitOrder;
	transport.submitOrder = async (p, ctx) => {
		const result = await submit(p, ctx);
		if (result.kind === "ACKED_OR_FILLED") {
			for (const fill of result.fills ?? []) fills.push({
				...fill, exchange: p.exchange, exchangeOrderId: result.exchangeOrderId, clientOrderId: p.clientOrderId, side: p.side,
			});
		}
		return result;
	};
	const snapshot = transport.fetchAccountSnapshot;
	transport.fetchAccountSnapshot = async req => ({ ...await snapshot(req), accountKey: req.accountKey });
	return (adlOrder: string, qty: string, time: number, extras: typeof fills = [], bills: TransportFundingBill[] = []) => {
		const { fetchFills, fetchFundingBills } = transport;
		fills.push(...extras, {
			exchange: "okx", exchangeOrderId: adlOrder, exchangeFillId: `${adlOrder}_fill`,
			side: "BUY", fillBaseQty: qty, fillPrice: "100", feeUsdt: 0, fillTimeMs: time,
		});
		transport.fetchFills = async req => ({
			...req, complete: true, feesComplete: true, records: fills.filter(f => f.exchange === req.exchange),
		});
		transport.fetchFundingBills = async req => ({
			...req, complete: true, settlementsFinal: true, records: bills.filter(b => b.contractId === req.contractId),
		});
		return () => { transport.fetchFills = fetchFills; transport.fetchFundingBills = fetchFundingBills; };
	};
}

async function testFaultInjectionMatrixAndEndToEndProxy() {
	let clock = Date.now();
	const dbHandle = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", nowMs: () => clock });
	const mainDb = createClient({ url: ":memory:" });
	const stepUp = new StepUpAuthService({ adminPassword: "ArbSuperSecret2026!", nowMs: () => clock });
	const streamPool = new ArbPrivateStreamPool(() => clock);
	const ipcSecret = "ipc-hmac-shared-secret-at-least-32-chars";

	const submittedPayloads: VenueProtocolPayload[] = [];
	let nextSubmitBehavior: (p: VenueProtocolPayload) => TransportOrderSubmitResult = (p) => ({
		kind: "ACKED_OR_FILLED",
		exchangeOrderId: `ex_${p.exchange}_${submittedPayloads.length}`,
		status: "FILLED",
		filledBaseQty: p.body.quantity ? String(p.body.quantity) : String(p.body.sz ?? "2"),
		avgFillPrice: p.body.price ? String(p.body.price) : String(p.body.px ?? "100"),
		feeUsdt: 0.1,
		fills: [{
			exchangeFillId: `fill_${p.exchange}_${submittedPayloads.length}`,
			fillBaseQty: p.body.quantity ? String(p.body.quantity) : String(p.body.sz ?? "2"),
			fillPrice: p.body.price ? String(p.body.price) : String(p.body.px ?? "100"),
			feeUsdt: 0.1,
			fillTimeMs: clock,
		}],
	});
	let nextQueryBehavior: (clientOrderId: string) => TransportOrderQueryResult = () => ({ kind: "NOT_FOUND" });
	let mockFundingBills: Array<{ externalBillId: string; contractId: string; amountUsdt: number; fundingTimeMs: number }> = [];

	const transport: ArbVenueTransport = {
		async submitOrder(payload) {
			submittedPayloads.push(payload);
			return nextSubmitBehavior(payload);
		},
		async queryOrder(params) {
			return nextQueryBehavior(params.clientOrderId);
		},
		async cancelOrder() {
			return { accepted: true };
		},
		async fetchAccountSnapshot(params) {
			return {
				exchange: params.exchange,
				network: params.network,
				observedAt: clock,
				positions: [],
				openOrderIds: [],
				openConditionalOrderIds: [],
				riskMetrics: {
					availableBalanceUsdt: 5000,
					equityUsdt: 5000,
					maintenanceMarginUsdt: 10,
					rawMarginMetric: params.exchange === "okx" ? 5.0 : 10,
					rawMarginMetricName: params.exchange === "okx" ? "mgnRatio" : "marginRatioPct",
					rawDirection: params.exchange === "okx" ? "lower_is_riskier" : "higher_is_riskier",
				},
			};
		},
		async fetchFundingBills() {
			return mockFundingBills;
		},
	};
	const statements = captureStatements(transport);

	const engine = new ArbExecutionEngine({
		db: dbHandle,
		mode: "testnet",
		serverSizingReader: mockSizingReader(() => clock, makeSizingInput),
		transport,
		stepUpAuth: stepUp,
		streamPool,
		nowMs: () => clock,
	});

	const issueTok = (action: Parameters<typeof stepUp.issueStepUpToken>[0]["action"], targetScope = "*") =>
		stepUp.issueStepUpToken({ password: "ArbSuperSecret2026!", operatorId: "admin", action, targetScope }).token;

	// Bind isolated Binance + OKX testnet subaccounts and bring private streams healthy via REST reconcile
	const bnBind = await engine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: issueTok("binding_save", "binance"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("binance", clock),
	});
	assert.equal(bnBind.admitted, true);
	const okxBind = await engine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: issueTok("binding_save", "okx"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("okx", clock),
	});
	assert.equal(okxBind.admitted, true);

	// Connect streams: verify reconnect alone does NOT admit new risk until confirmRestReconciled!
	streamPool.markConnected(bnBind.record.identityKey, true);
	streamPool.markConnected(okxBind.record.identityKey, true);
	await assert.rejects(
		() => engine.createExecutionPlan({ operatorId: "admin", request: planRequest() }),
		/私有流未就绪/,
	);
	streamPool.confirmRestReconciled(bnBind.record.identityKey);
	streamPool.confirmRestReconciled(okxBind.record.identityKey);

	// Reject M2.2a paper_only plan explicitly!
	await assert.rejects(
		() => engine.createExecutionPlan({ operatorId: "admin", planOrigin: "paper_only", request: planRequest() }),
		/纸面套利计划禁止提交/,
	);

	// === FAULT 1: HTTP 503 unknown outcome -> NOT_FOUND != REJECTED -> late fill via private WS -> HEDGED_ACTIVE ===
	const plan1 = await engine.createExecutionPlan({ operatorId: "admin", request: planRequest() });
	nextSubmitBehavior = (p) => {
		if (p.exchange === "okx") {
			return { kind: "UNKNOWN_OUTCOME", reason: "http_503", errorCode: "503" };
		}
		return {
			kind: "ACKED_OR_FILLED",
			exchangeOrderId: "bn_ord_1",
			status: "FILLED",
			filledBaseQty: "2",
			avgFillPrice: "100",
			feeUsdt: 0.1,
			fills: [{ exchangeFillId: "bn_fill_1", fillBaseQty: "2", fillPrice: "100", feeUsdt: 0.1, fillTimeMs: clock }],
		};
	};
	const openRes = await engine.submitOpenPosition({
		operatorId: "admin",
		idempotencyKey: "idem_open_0001",
		planToken: plan1.planToken,
		stepUpToken: issueTok("open", "SOL"),
		confirmPhrase: ARB_CONFIRM_PHRASES.open,
	});
	assert.equal(openRes.positionStatus, "RECONCILING_UNKNOWN");
	assert.equal(openRes.longIntentStatus, "FILLED");
	assert.equal(openRes.shortIntentStatus, "UNKNOWN_OUTCOME");

	// Idempotent retry with SAME key & params returns SAME operationId without re-sending orders!
	const beforeRetryCount = submittedPayloads.length;
	const replayed = await engine.submitOpenPosition({
		operatorId: "admin",
		idempotencyKey: "idem_open_0001",
		planToken: plan1.planToken,
		stepUpToken: "unused_on_idempotent_replay",
		confirmPhrase: ARB_CONFIRM_PHRASES.open,
	});
	assert.equal(replayed.replayed, true);
	assert.equal(replayed.operationId, openRes.operationId);
	assert.equal(submittedPayloads.length, beforeRetryCount);

	// Same key with DIFFERENT params -> 409 idempotency_key_conflict!
	await assert.rejects(
		() => engine.submitOpenPosition({
			operatorId: "admin",
			idempotencyKey: "idem_open_0001",
			planToken: "plan_other_999",
			stepUpToken: issueTok("open", "SOL"),
			confirmPhrase: ARB_CONFIRM_PHRASES.open,
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "idempotency_key_conflict",
	);

	// Different Idempotency-Key cannot re-consume the SAME planToken!
	await assert.rejects(
		() => engine.submitOpenPosition({
			operatorId: "admin",
			idempotencyKey: "idem_open_0002_different",
			planToken: plan1.planToken,
			stepUpToken: issueTok("open", "SOL"),
			confirmPhrase: ARB_CONFIRM_PHRASES.open,
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "plan_already_consumed",
	);

	// Reconcile while exchange returns NOT_FOUND: MUST stay RECONCILING_UNKNOWN and keep worst-case reservation > 0!
	nextQueryBehavior = () => ({ kind: "NOT_FOUND" });
	const afterNotFound = await engine.reconcilePosition(openRes.positionId);
	assert.equal(afterNotFound.positionStatus, "RECONCILING_UNKNOWN", "Single NOT_FOUND must NEVER mark rejected or zero-fill!");
	assert.ok(afterNotFound.worstReservedNotionalUsdt > 0, "Worst-case exposure reservation must NOT be released early!");

	// Now late fill arrives via isolated private WS -> deduplicated, ingested, transitions to HEDGED_ACTIVE!
	const intents1 = await engine.listIntentsByPosition(openRes.positionId);
	const okxIntent = intents1.find((i) => i.exchange === "okx")!;
	const lateFillEvent: ArbPrivateStreamEvent = {
		eventId: "ws_ev_1",
		exchange: "okx",
		network: "testnet",
		accountKey: okxBind.record.identityKey,
		sequence: 1,
		eventTimeMs: clock + 500,
		receivedAtMs: clock + 600,
		category: "fill",
		contractId: "SOL-USDT-SWAP",
		clientOrderId: okxIntent.clientOrderId,
		exchangeOrderId: "okx_ord_9007199254740999", // 64-bit string ID preserved!
		exchangeFillId: "okx_fill_9007199254740999",
		side: "SELL",
		positionSide: "SHORT",
		fillBaseQty: "2",
		fillPrice: "100.1",
		feeUsdt: 0.1,
	};
	await engine.handlePrivateStreamEvent(lateFillEvent);
	// Duplicate WS event dropped idempotently
	const dupRes = await engine.handlePrivateStreamEvent(lateFillEvent);
	assert.equal(dupRes.duplicate, true);
	const afterLateFill = await engine.getPosition(openRes.positionId);
	assert.equal(afterLateFill?.positionStatus, "HEDGED_ACTIVE");
	assert.equal(afterLateFill?.longConfirmedBaseQty, "2");
	assert.equal(afterLateFill?.shortConfirmedBaseQty, "2");

	// === FAULT 2: ADL hits OKX (reduces SHORT from 2 to 1), system HALTED -> excess-leg-only reduce (LONG -1) still succeeds! ===
	await engine.handlePrivateStreamEvent({
		eventId: "ws_adl_2",
		exchange: "okx",
		network: "testnet",
		accountKey: okxBind.record.identityKey,
		sequence: 2,
		eventTimeMs: clock + 1000,
		receivedAtMs: clock + 1050,
		category: "adl",
		contractId: "SOL-USDT-SWAP",
		positionSide: "SHORT",
		positionBaseQtyAfter: "1",
	});
	const afterAdl = await engine.getPosition(openRes.positionId);
	assert.equal(afterAdl?.positionStatus, "IMBALANCED");

	// Trigger independent halt -> blocks new plans, yet allows excess-leg reduce!
	const halted = await engine.triggerHalt({
		operatorId: "admin",
		reason: "adl_detected_freeze_new_risk",
		stepUpToken: issueTok("halt"),
		confirmPhrase: ARB_CONFIRM_PHRASES.halt,
	});
	assert.equal(halted.halted, true);
	await assert.rejects(
		() => engine.createExecutionPlan({ operatorId: "admin", request: planRequest() }),
		/熔断冻结态/,
	);

	// Reduce ONLY the excess LONG leg (1 unit on Binance) while halted!
	const countBeforeReduce = submittedPayloads.length;
	nextSubmitBehavior = (p) => ({
		kind: "ACKED_OR_FILLED",
		exchangeOrderId: "bn_red_1",
		status: "FILLED",
		filledBaseQty: String(p.body.quantity),
		avgFillPrice: "99.8",
		feeUsdt: 0.05,
		fills: [{ exchangeFillId: "bn_red_fill_1", fillBaseQty: String(p.body.quantity), fillPrice: "99.8", feeUsdt: 0.05, fillTimeMs: clock + 2000 }],
	});
	const redRes = await engine.submitReduceExcessLeg({
		operatorId: "admin",
		idempotencyKey: "idem_reduce_0001",
		positionId: openRes.positionId,
		stepUpToken: issueTok("reduce", openRes.positionId),
		confirmPhrase: ARB_CONFIRM_PHRASES.reduce,
		protectiveLimitPrice: "99.5",
	});
	assert.equal(redRes.targetLeg, "long");
	assert.equal(redRes.reduceBaseQty, "1");
	assert.equal(submittedPayloads.length - countBeforeReduce, 1, "Must submit ONLY 1 excess-leg order, never both legs!");
	assert.equal(submittedPayloads[submittedPayloads.length - 1].exchange, "binance");

	// === FAULT 3: Conflicting fill ID content enters conflict queue & blocks recovery verification ===
	const conflictIngest = await engine.ingestFillImmutable({
		network: "testnet",
		exchange: "okx",
		accountKey: okxBind.record.identityKey,
		contractId: "SOL-USDT-SWAP",
		exchangeFillId: "okx_fill_9007199254740999", // same external ID as earlier!
		exchangeOrderId: "okx_ord_9007199254740999",
		clientOrderId: okxIntent.clientOrderId,
		positionId: openRes.positionId,
		intentId: okxIntent.intentId,
		side: "SELL",
		fillBaseQty: "2",
		fillPrice: "105.9", // DIFFERENT price -> conflict!
		feeUsdt: 0.1,
		fillTimeMs: clock + 2500,
		source: "rest_reconcile",
	});
	assert.ok(conflictIngest.conflictId);
	const verifyBlocked = await engine.verifyRecovery("admin");
	assert.equal(verifyBlocked.eligible, false);
	assert.ok(verifyBlocked.blockingReasons.some((r) => r.startsWith("open_ledger_conflicts:")));

	// Operator resolves conflict -> close remaining 1 vs 1 -> FLAT_PENDING_ACCOUNTING -> funding bill -> CLOSED_RECONCILED -> recover!
	await engine.resolveConflict({
		operatorId: "admin",
		conflictId: conflictIngest.conflictId!,
		resolution: "resolved_keep_existing",
		note: "verified_against_okx_statement",
		stepUpToken: issueTok("conflict_resolve", conflictIngest.conflictId!),
		confirmPhrase: ARB_CONFIRM_PHRASES.conflict_resolve,
	});

	nextSubmitBehavior = (p) => ({
		kind: "ACKED_OR_FILLED",
		exchangeOrderId: `cls_${p.exchange}`,
		status: "FILLED",
		filledBaseQty: "1",
		avgFillPrice: "100",
		feeUsdt: 0.05,
		fills: [{ exchangeFillId: `cls_fill_${p.exchange}`, fillBaseQty: "1", fillPrice: "100", feeUsdt: 0.05, fillTimeMs: clock + 3000 }],
	});
	const closeRes = await engine.submitClosePosition({
		operatorId: "admin",
		idempotencyKey: "idem_close_0001",
		positionId: openRes.positionId,
		stepUpToken: issueTok("close", openRes.positionId),
		confirmPhrase: ARB_CONFIRM_PHRASES.close,
		longCloseLimitPrice: "99.5",
		shortCloseLimitPrice: "100.5",
	});
	assert.equal(closeRes.positionStatus, "FLAT_PENDING_ACCOUNTING", "Flat position must wait for accounting reconciliation before closing!");

	mockFundingBills = [{ externalBillId: "bill_9007199254740998", contractId: "SOL-USDT-SWAP", amountUsdt: 0.42, fundingTimeMs: clock + 3100 }];
	statements("ws_adl_2", "1", clock + 1000, [{
		exchange: "okx", side: "SELL", exchangeOrderId: "okx_ord_9007199254740999",
		exchangeFillId: "okx_fill_9007199254740999", fillPrice: "100.1", fillBaseQty: "2", feeUsdt: 0.1, fillTimeMs: clock + 500,
	}], mockFundingBills);
	clock += 3200;
	const finalized = await engine.reconcilePosition(openRes.positionId, { finalizeAccountingIfClean: true });
	assert.equal(finalized.positionStatus, "CLOSED_RECONCILED");
	assert.equal(finalized.accountingStatus, "RECONCILED");

	// Late funding amendment appends new ledger row & reopens accounting without mutating history!
	const amend = await engine.recordFundingBillImmutable({
		network: "testnet",
		exchange: "okx",
		accountKey: okxBind.record.identityKey,
		contractId: "SOL-USDT-SWAP",
		externalBillId: "bill_9007199254740998",
		positionId: openRes.positionId,
		amountUsdt: -0.02,
		fundingTimeMs: clock + 3200,
		entryKind: "amendment",
	});
	assert.equal(amend.reopenedAccounting, true);

	// Two-step recovery now passes!
	const verifyOk = await engine.verifyRecovery("admin");
	assert.equal(verifyOk.eligible, true);
	assert.ok(verifyOk.recoveryVerifyToken);
	const lifted = await engine.confirmRecovery({
		operatorId: "admin",
		recoveryVerifyToken: verifyOk.recoveryVerifyToken!,
		stepUpToken: issueTok("recovery_confirm"),
		confirmPhrase: ARB_CONFIRM_PHRASES.recovery_confirm,
		rootCauseNote: "adl_closed_and_reconciled",
	});
	assert.equal(lifted.halted, false);

	// === FAULT 4: Crash right after SEND_STARTED WAL -> recoverOnStartup queries without duplicating order ===
	const plan2 = await engine.createExecutionPlan({ operatorId: "admin", request: planRequest() });
	engine.setFaultHooks({ crashAfterSendStartedLeg: "long" });
	const beforeCrashSends = submittedPayloads.length;
	await assert.rejects(
		() => engine.submitOpenPosition({
			operatorId: "admin",
			idempotencyKey: "idem_crash_0001",
			planToken: plan2.planToken,
			stepUpToken: issueTok("open", "SOL"),
			confirmPhrase: ARB_CONFIRM_PHRASES.open,
		}),
		/simulated_crash_after_send_started/,
	);
	assert.equal(submittedPayloads.length, beforeCrashSends, "Crash happened BEFORE network call after SEND_STARTED persisted");
	engine.setFaultHooks({});
	// Startup recovery reconciles crashed position without blindly re-opening!
	nextQueryBehavior = () => ({ kind: "FOUND", status: "CANCELLED_VERIFIED", filledBaseQty: "0" });
	const rec = await engine.recoverOnStartup();
	assert.equal(rec.reconciledPositions.length, 1);
	assert.equal(submittedPayloads.length, beforeCrashSends, "Recovery MUST NOT blindly re-send opening orders!");
	const recPos = await engine.getPosition(rec.reconciledPositions[0]);
	assert.equal(recPos?.positionStatus, "CANCELLED_VERIFIED", "Zero-fill terminal pair must enter CANCELLED_VERIFIED, never HEDGED_ACTIVE!");

	// === FAULT 5: Main account registry change triggers reverse invalidation ===
	const rev = await engine.updateMainAccountsRegistry([
		{ exchange: "binance", network: "testnet", keyFingerprint: "fp_other_9999999999999999", tradingUid: "uid_binance_sub_99" },
	]);
	assert.deepEqual(rev.downgraded, ["binance"]);

	// === FAULT 6: End-to-end Loopback HMAC Server & Main Proxy Gateway + Zero Main-DB Touch ===
	const execApp = createArbExecServerApp({ engine, ipcSecret, nowMs: () => clock });
	// Direct unauthenticated call to isolated server -> 401
	assert.equal((await execApp.request("/status")).status, 401);
	// Browser mode switch -> 403
	const modeH = signIpcRequest(ipcSecret, "POST", "/mode", "admin", '{"mode":"live"}', clock);
	assert.equal((await execApp.request("/mode", { method: "POST", headers: modeH, body: '{"mode":"live"}' })).status, 403);

	// Main proxy gateway in default `off` mode (no exec server wired)
	const offlineProxy = createArbProxyRoutes(() => undefined);
	const offStatus = await offlineProxy.request("/api/arb/status");
	assert.equal(offStatus.status, 200);
	assert.equal(((await offStatus.json()) as any).data.mode, "off");
	assert.equal((await offlineProxy.request("/api/arb/halt", { method: "POST", body: "{}" })).status, 403);

	// Main proxy gateway wired to isolated execApp via HMAC IPC
	const wiredProxy = createArbProxyRoutes(() => undefined, {
		ipcSecret,
		directHandler: (req) => execApp.fetch(req),
		resolveActor: () => "admin",
	});
	const wiredStatus = await wiredProxy.request("/api/arb/status");
	assert.equal(wiredStatus.status, 200);
	assert.equal(((await wiredStatus.json()) as any).data.mode, "testnet");
	assert.equal((await wiredProxy.request("/api/arb/mode", { method: "POST", body: '{"mode":"live"}' })).status, 403);

	// Verify mainDb was NEVER touched (0 tables!)
	const mainTables = await mainDb.execute("SELECT name FROM sqlite_master WHERE type='table'");
	assert.equal(mainTables.rows.length, 0);
	await dbHandle.close();
}

/**
 * Adversarial remediation test matrix covering all P0/P1/P2 audit findings:
 * P0-1, P0-4, P0-5, P0-6, P0-7, P0-8, P0-9, P1-2, P1-3, P1-4, P1-5, P2-3, P2-4.
 */
async function testAuditAdversarialRemediations() {
	let clock = Date.now();
	const dbHandle = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", nowMs: () => clock });
	const stepUp = new StepUpAuthService({ adminPassword: "ArbSuperSecret2026!", nowMs: () => clock });
	const streamPool = new ArbPrivateStreamPool(() => clock);
	let budgetClock = clock;
	const egressBudget = new ArbEgressBudgetSlicer({ binanceWeightPerMin: 20, okxUnitsPerMin: 20, gateUnitsPerMin: 20, nowMs: () => budgetClock });
	let mockDailyLoss = 0;
	let mockSnapshotPositions: Array<{ contractId: string; positionSide: "LONG" | "SHORT"; baseQty: string }> = [];
	let mockSnapshotOpenOrders: string[] = [];
	let mockServerQuote: { longBestAsk: number; shortBestBid: number; observedAt: number } | null = null;
	const submitLog: VenueProtocolPayload[] = [];
	let submitHandler: (p: VenueProtocolPayload) => TransportOrderSubmitResult = (p) => ({
		kind: "ACKED_OR_FILLED",
		exchangeOrderId: `adv_${p.exchange}_${submitLog.length}`,
		status: "FILLED",
		filledBaseQty: p.body.quantity ? String(p.body.quantity) : String(p.body.sz ?? "2"),
		avgFillPrice: "100",
		feeUsdt: 0.1,
		fills: [{
			exchangeFillId: `adv_fill_${p.exchange}_${submitLog.length}`,
			fillBaseQty: p.body.quantity ? String(p.body.quantity) : String(p.body.sz ?? "2"),
			fillPrice: "100",
			feeUsdt: 0.1,
			fillTimeMs: clock,
		}],
	});
	let queryCallCount = 0;
	let queryHandler: () => TransportOrderQueryResult = () => ({ kind: "FOUND", status: "CANCELLED_VERIFIED", filledBaseQty: "0" });

	const transport: ArbVenueTransport = {
		async submitOrder(payload) {
			submitLog.push(payload);
			return submitHandler(payload);
		},
		async queryOrder() {
			queryCallCount += 1;
			return queryHandler();
		},
		async cancelOrder() {
			return { accepted: true };
		},
		async fetchAccountSnapshot(params) {
			return {
				exchange: params.exchange,
				network: params.network,
				observedAt: clock,
				positions: mockSnapshotPositions,
				openOrderIds: mockSnapshotOpenOrders,
				openConditionalOrderIds: [],
				riskMetrics: {
					availableBalanceUsdt: 5000,
					equityUsdt: 5000,
					maintenanceMarginUsdt: 10,
					rawMarginMetric: params.exchange === "okx" ? 5.0 : 10,
					rawMarginMetricName: params.exchange === "okx" ? "mgnRatio" : "marginRatioPct",
					rawDirection: params.exchange === "okx" ? "lower_is_riskier" : "higher_is_riskier",
				},
			};
		},
		async fetchFundingBills() {
			return [];
		},
	};

	const engine = new ArbExecutionEngine({
		db: dbHandle,
		mode: "testnet",
		serverSizingReader: mockSizingReader(() => clock, makeSizingInput),
		transport,
		stepUpAuth: stepUp,
		streamPool,
		egressBudget,
		riskLimits: { maxActivePositions: 1, maxNotionalPerLegUsdt: 500, maxDailyLossUsdt: 50 },
		dailyLossReader: async () => mockDailyLoss,
		serverQuoteVerifier: async () => mockServerQuote ?? { longBestAsk: 100, shortBestBid: 100.1, observedAt: clock },
		nowMs: () => clock,
	});

	const tok = (action: Parameters<typeof stepUp.issueStepUpToken>[0]["action"], targetScope: string) =>
		stepUp.issueStepUpToken({ password: "ArbSuperSecret2026!", operatorId: "admin", action, targetScope }).token;

	const statements = captureStatements(transport);

	// Save Binance (gen=2) & OKX (gen=1) bindings; test P2-3 monotonic generation no rollback
	const bnBind = await engine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: tok("binding_save", "binance"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("binance", clock, { credentialGeneration: 2 }),
	});
	assert.equal(bnBind.admitted, true);
	await assert.rejects(
		() => engine.saveAccountBinding({
			operatorId: "admin",
			stepUpToken: tok("binding_save", "binance"),
			confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
			proof: makeValidTestnetProof("binance", clock, { credentialGeneration: 1 }),
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "credential_generation_rollback",
	);
	const okxBind = await engine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: tok("binding_save", "okx"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("okx", clock),
	});
	assert.equal(okxBind.admitted, true);

	// P1-3: Unregistered private stream for ADMITTED binding MUST block verifyRecovery!
	const recMissingStream = await engine.verifyRecovery("admin");
	assert.equal(recMissingStream.eligible, false);
	assert.ok(recMissingStream.blockingReasons.some((r) => r.startsWith("private_streams_not_reconciled:")));

	streamPool.markConnected(bnBind.record.identityKey, true);
	streamPool.markConnected(okxBind.record.identityKey, true);
	streamPool.confirmRestReconciled(bnBind.record.identityKey);
	streamPool.confirmRestReconciled(okxBind.record.identityKey);

	// P0-1: Server quote drift > protective limit rejects submitOpenPosition (409 repreview_required)
	const forged = makeSizingInput(clock, "210");
	forged.shortSpec.contractSize = "0.1";
	const noReader = new ArbExecutionEngine({ db: dbHandle, mode: "testnet", transport, stepUpAuth: stepUp, streamPool, nowMs: () => clock });
	await assert.rejects(
		// @ts-expect-error A retired client payload must be rejected at runtime too.
		() => noReader.createExecutionPlan({ operatorId: "admin", sizingInput: forged }),
		(err: unknown) => err instanceof ArbExecError && err.code === "invalid_plan_request",
		"client-provided contract sizes must not authorize executable quantities",
	);
	for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
		mockDailyLoss = invalid;
		await assert.rejects(() => engine.computeDailyLossUsdt(),
			(err: unknown) => err instanceof ArbExecError && err.code === "daily_loss_unavailable");
	}
	mockDailyLoss = 0;
	const planDrift = await engine.createExecutionPlan({ operatorId: "admin", request: planRequest() });
	mockServerQuote = { longBestAsk: 120, shortBestBid: 80, observedAt: clock };
	await assert.rejects(
		() => engine.submitOpenPosition({
			operatorId: "admin",
			idempotencyKey: "idem_drift_1",
			planToken: planDrift.planToken,
			stepUpToken: tok("open", "SOL"),
			confirmPhrase: ARB_CONFIRM_PHRASES.open,
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "repreview_required",
	);
	mockServerQuote = null;

	// P0-4: Two simultaneous previews for different symbols cannot bypass maxActivePositions=1,
	// AND rejected 2nd open rolls back plan + step-up consumption cleanly (no orphan consumption!)

	budgetClock += 60_001;
	const pSol = await engine.createExecutionPlan({ operatorId: "admin", request: planRequest() });
	const pEth = await engine.createExecutionPlan({ operatorId: "admin", request: planRequest("ETH") });

	// P0-5: REST returns fill with deterministic ID; later WS pushes SAME fill ID -> MUST NOT double count!
	submitHandler = (p) => ({
		kind: "ACKED_OR_FILLED",
		exchangeOrderId: `ord_${p.exchange}_sol`,
		status: "FILLED",
		filledBaseQty: "2",
		avgFillPrice: "100",
		feeUsdt: 0.15,
		fills: [{ exchangeFillId: `dup_fill_${p.exchange}_1`, fillBaseQty: "2", fillPrice: "100", feeUsdt: 0.15, fillTimeMs: clock }],
	});
	const solOpen = await engine.submitOpenPosition({
		operatorId: "admin",
		idempotencyKey: "idem_p04_sol",
		planToken: pSol.planToken,
		stepUpToken: tok("open", "SOL"),
		confirmPhrase: ARB_CONFIRM_PHRASES.open,
	});
	assert.equal(solOpen.positionStatus, "HEDGED_ACTIVE");

	// Second open hits maxActivePositions=1 inside atomic write tx
	const ethStepUp = tok("open", "ETH");
	await assert.rejects(
		() => engine.submitOpenPosition({
			operatorId: "admin",
			idempotencyKey: "idem_p04_eth",
			planToken: pEth.planToken,
			stepUpToken: ethStepUp,
			confirmPhrase: ARB_CONFIRM_PHRASES.open,
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "max_active_positions_reached",
	);
	// Verify pEth plan was NOT orphan-consumed in DB!
	const pEthRow = await dbHandle.client.execute({ sql: "SELECT consumed_at FROM arb_plans WHERE plan_token = ?", args: [pEth.planToken] });
	assert.equal(pEthRow.rows[0]?.consumed_at, null, "Rolled-back tx must NOT orphan-consume planToken!");

	// P0-5: Duplicate Private WS fill with identical exchangeFillId MUST NOT double-count filledBaseQty or feeUsdt!
	const solIntents = await engine.listIntentsByPosition(solOpen.positionId);
	const bnSolIntent = solIntents.find((i) => i.exchange === "binance")!;
	await engine.handlePrivateStreamEvent({
		eventId: "ws_dup_fill_event_1",
		exchange: "binance",
		network: "testnet",
		accountKey: bnBind.record.identityKey,
		sequence: 1,
		eventTimeMs: clock + 100,
		receivedAtMs: clock + 120,
		category: "fill",
		contractId: "SOLUSDT",
		clientOrderId: bnSolIntent.clientOrderId,
		exchangeOrderId: "ord_binance_sol",
		exchangeFillId: "dup_fill_binance_1",
		side: "BUY",
		positionSide: "LONG",
		fillBaseQty: "2",
		fillPrice: "100",
		feeUsdt: 0.15,
	});
	const solAfterDupWs = await engine.getPosition(solOpen.positionId);
	assert.equal(solAfterDupWs?.longConfirmedBaseQty, "2", "REST + WS duplicate fill MUST NOT double-count qty!");
	const bnIntentAfter = (await engine.listIntentsByPosition(solOpen.positionId)).find((i) => i.intentId === bnSolIntent.intentId)!;
	assert.equal(bnIntentAfter.filledBaseQty, "2");
	assert.ok(Math.abs(bnIntentAfter.feeUsdt - 0.15) < 1e-9, "REST + WS duplicate fill MUST NOT double-count feeUsdt!");

	// P0-6: In-flight pending reduction prevents double-reduce on excess leg!
	await engine.handlePrivateStreamEvent({
		eventId: "ws_adl_p06",
		exchange: "okx",
		network: "testnet",
		accountKey: okxBind.record.identityKey,
		sequence: 1,
		eventTimeMs: clock + 200,
		receivedAtMs: clock + 220,
		category: "adl",
		contractId: "SOL-USDT-SWAP",
		positionSide: "SHORT",
		positionBaseQtyAfter: "0", // 2 LONG vs 0 SHORT -> excess 2 LONG
	});
	// First reduce gets UNKNOWN_OUTCOME (2 units in-flight!)
	submitHandler = () => ({ kind: "UNKNOWN_OUTCOME", reason: "timeout_504" });
	const firstRed = await engine.submitReduceExcessLeg({
		operatorId: "admin",
		idempotencyKey: "idem_p06_red_1",
		positionId: solOpen.positionId,
		stepUpToken: tok("reduce", solOpen.positionId),
		confirmPhrase: ARB_CONFIRM_PHRASES.reduce,
		protectiveLimitPrice: "99.0",
	});
	assert.equal(firstRed.reduceBaseQty, "2");
	// Second reduce attempt while 2 units are STILL in-flight MUST compute 0 remaining excess and send ZERO orders!
	const sendsBeforeSecondRed = submitLog.length;
	const secondRed = await engine.submitReduceExcessLeg({
		operatorId: "admin",
		idempotencyKey: "idem_p06_red_2",
		positionId: solOpen.positionId,
		stepUpToken: tok("reduce", solOpen.positionId),
		confirmPhrase: ARB_CONFIRM_PHRASES.reduce,
		protectiveLimitPrice: "99.0",
	});
	assert.equal(secondRed.action, "balanced_no_action");
	assert.equal(secondRed.reduceBaseQty, "0");
	assert.equal(submitLog.length, sendsBeforeSecondRed, "In-flight pending reduction MUST prevent double-reduce order dispatch!");

	// Resolve that in-flight reduce as filled -> position becomes FLAT_PENDING_ACCOUNTING
	const redIntent = (await engine.listIntentsByPosition(solOpen.positionId)).find((i) => i.intentAction === "reduce" && i.status === "UNKNOWN_OUTCOME")!;
	await engine.handlePrivateStreamEvent({
		eventId: "ws_red_fill_p06",
		exchange: "binance",
		network: "testnet",
		accountKey: bnBind.record.identityKey,
		sequence: 2,
		eventTimeMs: clock + 300,
		receivedAtMs: clock + 320,
		category: "fill",
		contractId: "SOLUSDT",
		clientOrderId: redIntent.clientOrderId,
		exchangeOrderId: "bn_red_ord_p06",
		exchangeFillId: "bn_red_fill_p06",
		side: "SELL",
		positionSide: "LONG",
		fillBaseQty: "2",
		fillPrice: "99.5",
		feeUsdt: 0.05,
	});
	assert.equal((await engine.getPosition(solOpen.positionId))?.positionStatus, "FLAT_PENDING_ACCOUNTING");

	const restoreHistory = statements("ws_adl_p06", "2", clock + 200, [{
		exchange: "binance", exchangeOrderId: "bn_red_ord_p06", exchangeFillId: "bn_red_fill_p06", side: "SELL",
		fillBaseQty: "2", fillPrice: "99.5", feeUsdt: 0.05, fillTimeMs: clock + 300,
	}]);
	clock += 320;
	budgetClock += 60_001;
	// P0-7: finalizeAccountingIfClean MUST NOT mark CLOSED_RECONCILED when venue snapshot still shows open position or open order!
	mockSnapshotPositions = [{ contractId: "SOLUSDT", positionSide: "LONG", baseQty: "0.5" }];
	const blockedClose = await engine.reconcilePosition(solOpen.positionId, { finalizeAccountingIfClean: true });
	assert.notEqual(blockedClose.positionStatus, "CLOSED_RECONCILED", "Non-flat venue snapshot MUST block CLOSED_RECONCILED!");
	mockSnapshotPositions = [];
	mockSnapshotOpenOrders = ["lingering_ord_1"];
	const blockedOpenOrd = await engine.reconcilePosition(solOpen.positionId, { finalizeAccountingIfClean: true });
	assert.notEqual(blockedOpenOrd.positionStatus, "CLOSED_RECONCILED", "Open exchange orders MUST block CLOSED_RECONCILED!");
	mockSnapshotOpenOrders = [];
	const cleanClosed = await engine.reconcilePosition(solOpen.positionId, { finalizeAccountingIfClean: true });
	assert.equal(cleanClosed.positionStatus, "CLOSED_RECONCILED");
	restoreHistory();

	// P1-5: Multiple sequential funding amendments succeed (no UNIQUE conflict) AND late actual_bill reopens CLOSED_RECONCILED accounting
	const lateActual = await engine.recordFundingBillImmutable({
		network: "testnet",
		exchange: "okx",
		accountKey: okxBind.record.identityKey,
		contractId: "SOL-USDT-SWAP",
		externalBillId: "late_bill_p15",
		positionId: solOpen.positionId,
		amountUsdt: 0.25,
		fundingTimeMs: clock + 400,
		entryKind: "actual_bill",
	});
	assert.equal(lateActual.reopenedAccounting, true);
	const amend1 = await engine.recordFundingBillImmutable({
		network: "testnet",
		exchange: "okx",
		accountKey: okxBind.record.identityKey,
		contractId: "SOL-USDT-SWAP",
		externalBillId: "late_bill_p15",
		positionId: solOpen.positionId,
		amountUsdt: -0.01,
		fundingTimeMs: clock + 410,
		entryKind: "amendment",
	});
	const amend2 = await engine.recordFundingBillImmutable({
		network: "testnet",
		exchange: "okx",
		accountKey: okxBind.record.identityKey,
		contractId: "SOL-USDT-SWAP",
		externalBillId: "late_bill_p15",
		positionId: solOpen.positionId,
		amountUsdt: -0.02,
		fundingTimeMs: clock + 420,
		entryKind: "amendment",
	});
	assert.equal(amend1.inserted, true);
	assert.equal(amend2.inserted, true);

	// Finish the previous window and verify that planning cannot bypass its remaining headroom.
	while (egressBudget.tryAcquire("binance", 1, "new_risk").allowed) {}
	const beforeDenial = submitLog.length;
	await assert.rejects(() => engine.createExecutionPlan({ operatorId: "admin", request: planRequest() }),
		(err: unknown) => err instanceof ArbExecError && err.status === 429);
	assert.equal(submitLog.length, beforeDenial);
	budgetClock += 60_001;

	// P0-7: crashAfterFirstLegSubmit leaves leg 2 as INTENT_CREATED -> recoverOnStartup cancels leg 2 without sending!
	// Use targetNotional="210" so 210 / 100.2 floors cleanly to 2 SOL (1 filled + 1 still in-flight on PARTIALLY_FILLED!)
	const planCrash2 = await engine.createExecutionPlan({ operatorId: "admin", request: planRequest() });
	submitHandler = (p) => ({
		kind: "ACKED_OR_FILLED",
		exchangeOrderId: `c1_${p.exchange}`,
		status: "PARTIALLY_FILLED",
		filledBaseQty: "1",
		avgFillPrice: "100",
		feeUsdt: 0.05,
		fills: [{ exchangeFillId: `c1_fill_${p.exchange}`, fillBaseQty: "1", fillPrice: "100", feeUsdt: 0.05, fillTimeMs: clock + 500 }],
	});
	engine.setFaultHooks({ crashAfterFirstLegSubmit: true });
	const beforeCrash2Sends = submitLog.length;
	await assert.rejects(
		() => engine.submitOpenPosition({
			operatorId: "admin",
			idempotencyKey: "idem_crash_leg1_only",
			planToken: planCrash2.planToken,
			stepUpToken: tok("open", "SOL"),
			confirmPhrase: ARB_CONFIRM_PHRASES.open,
		}),
		/simulated_crash_after_first_leg_submit/,
	);
	assert.equal(submitLog.length - beforeCrash2Sends, 1, "Only leg 1 submitted before simulated crash");
	engine.setFaultHooks({});
	queryHandler = () => ({ kind: "FOUND", status: "PARTIALLY_FILLED", filledBaseQty: "1", avgFillPrice: "100", feeUsdt: 0.05 });
	const rec2 = await engine.recoverOnStartup();
	assert.equal(rec2.reconciledPositions.length, 1);
	const crashedIntents = await engine.listIntentsByPosition(rec2.reconciledPositions[0]);
	const shortUnsent = crashedIntents.find((i) => i.legRole === "short")!;
	assert.equal(shortUnsent.status, "CANCELLED_VERIFIED", "Orphaned INTENT_CREATED leg 2 must be cancelled on recovery without sending!");
	const longPart = crashedIntents.find((i) => i.legRole === "long")!;
	assert.equal(longPart.status, "PARTIALLY_FILLED");
	// P0-7: PARTIALLY_FILLED retains worst-case exposure reservation >= target notional (200 USDT), not just filled (100 USDT)!
	const crashedPos = await engine.getPosition(rec2.reconciledPositions[0]);
	assert.ok((crashedPos?.worstReservedNotionalUsdt ?? 0) >= 199, "PARTIALLY_FILLED must preserve worst-case exposure reservation!");

	// P1-4: Daily loss limit exceeded auto-halts and blocks new plans
	mockDailyLoss = 75; // > maxDailyLossUsdt (50)
	await assert.rejects(
		() => engine.createExecutionPlan({ operatorId: "admin", request: planRequest() }),
		/单日止损上限/,
	);
	assert.equal((await engine.getStatus()).halt.halted, true);

	// P0-8: Exhausted egress slice suppresses outbound reconcile queries AND rejects submitClosePosition with 429!
	while (egressBudget.tryAcquire("binance", 1, "de_risk_or_reconcile").allowed) {
		// drain bucket to 0 remaining weight
	}
	const queriesBeforeDrain = queryCallCount;
	await assert.rejects(
		() => engine.reconcilePosition(rec2.reconciledPositions[0]),
		(err: unknown) => err instanceof ArbExecError && err.status === 429 && err.code.startsWith("arb_egress_slice_exhausted"),
	);
	assert.equal(queryCallCount, queriesBeforeDrain, "Exhausted egress budget MUST suppress outbound queryOrder calls!");
	// Finalize leg 1 PARTIALLY_FILLED -> CANCELLED_VERIFIED so position is actionable IMBALANCED (1 SOL) and reaches close egress gate!
	await dbHandle.client.execute({
		sql: "UPDATE arb_leg_intents SET status = 'CANCELLED_VERIFIED' WHERE intent_id = ?",
		args: [longPart.intentId],
	});
	await assert.rejects(
		() => engine.submitClosePosition({
			operatorId: "admin",
			idempotencyKey: "idem_close_egress_429",
			positionId: rec2.reconciledPositions[0],
			stepUpToken: tok("close", rec2.reconciledPositions[0]),
			confirmPhrase: ARB_CONFIRM_PHRASES.close,
			longCloseLimitPrice: "99.0",
			shortCloseLimitPrice: "101.0",
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 429,
	);

	// P0-1, P0-9, P1-2, P2-4: Server malformed proof -> 400 (never 500); Readonly proxy allows halt/reduce/close/reconcile/verify
	// and blocks bindings/preview/open/recovery-confirm/conflict-resolve; streaming > 32KB body -> 413; offline /operations/:id -> 404
	const ipcSecret = "adv-ipc-secret-32-chars-minimum-ok!!";
	const execApp = createArbExecServerApp({ engine, ipcSecret, nowMs: () => clock });
	const roProxy = createArbProxyRoutes(() => undefined, {
		ipcSecret,
		directHandler: (req) => execApp.fetch(req),
		resolveActor: () => "admin",
		isConfigReadOnly: () => true,
	});
	// Readonly blocks bindings, preview, open, recovery/confirm, conflicts/resolve, non-emergency step-up
	assert.equal((await roProxy.request("/api/arb/bindings", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/positions/preview", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/positions/open", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/recovery/confirm", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/conflicts/cnf_1/resolve", { method: "POST", body: "{}" })).status, 403);
	assert.equal((await roProxy.request("/api/arb/auth/step-up", {
		method: "POST",
		body: JSON.stringify({ action: "binding_save", targetScope: "binance", password: "ArbSuperSecret2026!" }),
	})).status, 403);
	// Readonly ALLOWS emergency step-up (`halt`) and `/recovery/verify`
	assert.equal((await roProxy.request("/api/arb/auth/step-up", {
		method: "POST",
		body: JSON.stringify({ action: "halt", targetScope: "*", password: "ArbSuperSecret2026!" }),
	})).status, 200);
	assert.equal((await roProxy.request("/api/arb/recovery/verify", { method: "POST", body: "{}" })).status, 200);

	// Malformed /bindings proof returns 400 (never 500) on writable proxy
	const rwProxy = createArbProxyRoutes(() => undefined, {
		ipcSecret,
		directHandler: (req) => execApp.fetch(req),
		resolveActor: () => "admin",
		isConfigReadOnly: () => false,
	});
	const badProofResp = await rwProxy.request("/api/arb/bindings", {
		method: "POST",
		body: JSON.stringify({ proof: { exchange: "binance" } }),
	});
	assert.equal(badProofResp.status, 400);

	// P0-9: Oversized chunked stream without Content-Length returns 413
	const bigChunk = new Uint8Array(40_000).fill(65);
	const chunkedStream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bigChunk);
			controller.close();
		},
	});
	const hugeResp = await rwProxy.request(new Request("http://localhost/api/arb/positions/preview", {
		method: "POST",
		body: chunkedStream,
		// @ts-expect-error Node fetch Request duplex option
		duplex: "half",
	}));
	assert.equal(hugeResp.status, 413);

	// P2-4: Offline proxy returns 404 for GET /operations/:id
	const offProxy = createArbProxyRoutes(() => undefined);
	assert.equal((await offProxy.request("/api/arb/operations/op_missing_999")).status, 404);

	// P1-3: Recovery verification scans ALL positions without LIMIT 50 truncation
	const bulkDb = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", lockTtlMs: 3_600_000, nowMs: () => clock });
	const bulkStreams = new ArbPrivateStreamPool(() => clock);
	const bulkEngine = new ArbExecutionEngine({
		db: bulkDb,
		mode: "testnet",
		serverSizingReader: mockSizingReader(() => clock, makeSizingInput),
		transport,
		stepUpAuth: stepUp,
		streamPool: bulkStreams,
		nowMs: () => clock,
	});
	// Insert 55 closed positions + 1 older IMBALANCED position (would be missed if LIMIT 50 were used!)
	await bulkDb.client.execute({
		sql: `INSERT INTO arb_positions (
			position_id, environment, economic_symbol, long_exchange, short_exchange,
			long_contract_id, short_contract_id, long_account_key, short_account_key,
			target_base_qty, long_confirmed_base_qty, short_confirmed_base_qty,
			worst_reserved_notional_usdt, position_status, accounting_status,
			plan_token, created_at, updated_at
		) VALUES (
			'pos_old_imb', 'testnet', 'SOL', 'binance', 'okx',
			'SOLUSDT', 'SOL-USDT-SWAP', 'k1', 'k2',
			'2', '2', '0', 200, 'IMBALANCED', 'ACTIVE', 'pt_old_imb',
			'2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'
		)`,
		args: [],
	});
	for (let i = 0; i < 55; i++) {
		const ts = `2026-12-30T00:${String(i).padStart(2, "0")}:00.000Z`;
		await bulkDb.client.execute({
			sql: `INSERT INTO arb_positions (
				position_id, environment, economic_symbol, long_exchange, short_exchange,
				long_contract_id, short_contract_id, long_account_key, short_account_key,
				target_base_qty, long_confirmed_base_qty, short_confirmed_base_qty,
				worst_reserved_notional_usdt, position_status, accounting_status,
				plan_token, created_at, updated_at
			) VALUES (
				?, 'testnet', 'BTC', 'binance', 'okx',
				'BTCUSDT', 'BTC-USDT-SWAP', 'k1', 'k2',
				'1', '0', '0', 0, 'CLOSED_RECONCILED', 'RECONCILED', ?, ?, ?
			)`,
			args: [`pos_closed_${i}`, `pt_closed_${i}`, ts, ts],
		});
	}
	const bulkVerify = await bulkEngine.verifyRecovery("admin");
	assert.equal(bulkVerify.eligible, false);
	assert.ok(bulkVerify.blockingReasons.includes("imbalanced_positions_unresolved:1"));

	// P2-3: Expired ADMITTED binding still gets collision-downgraded & persisted on main-account change
	const bnExp = await bulkEngine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: tok("binding_save", "binance"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("binance", clock),
	});
	assert.equal(bnExp.admitted, true);
	clock += 40 * 60 * 1000; // expire 30m TTL so getBindings() projects RESTRICTED_NO_NEW_RISK, while DB row is still ADMITTED
	const revExp = await bulkEngine.updateMainAccountsRegistry([
		{ exchange: "binance", network: "testnet", keyFingerprint: "fp_other_8888888888888888", tradingUid: "uid_binance_sub_99" },
	]);
	assert.deepEqual(revExp.downgraded, ["binance"]);
	const dbRowAfterRev = await bulkDb.client.execute({
		sql: "SELECT admission_status FROM arb_environment_bindings WHERE environment = 'testnet' AND exchange = 'binance'",
		args: [],
	});
	assert.equal(String(dbRowAfterRev.rows[0]?.admission_status), "RESTRICTED_NO_NEW_RISK");
	await bulkDb.close();
	await dbHandle.close();
}

/**
 * Round 2 Audit Hardening Regressions:
 * - P0-R2-1: Concurrent reduce/close TOCTOU (zero double-reduce/double-close), same-key concurrent replay (no 500),
 *            terminal-state guard (CLOSED_RECONCILED never regresses, stepUpToken not consumed), in-flight close block
 * - P0-R2-2: Live mode `POST /bindings` without `probeExchange` fails-closed (403) across ALL 3 venues
 * - P1-R2-1: Terminal partial-fill IOC (`CANCELLED_VERIFIED`) stays terminal after late WS fill / fetchFills backfill;
 *            `REJECTED_EXPLICIT` receiving fill enters conflict queue
 * - P2-R2-2: Daily loss aggregates strictly from today's immutable fills + funding + realized close PnL (no cross-day double-count)
 */
async function testRound2HardeningRegressions() {
	let clock = Date.now();
	const dbHandle = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", lockTtlMs: 3_600_000, nowMs: () => clock });
	const stepUp = new StepUpAuthService({ adminPassword: "ArbSuperSecret2026!", nowMs: () => clock });
	const streamPool = new ArbPrivateStreamPool(() => clock);
	const submitLog: VenueProtocolPayload[] = [];
	let submitDelayMs = 0;
	let submitHandler: (p: VenueProtocolPayload) => TransportOrderSubmitResult = (p) => ({
		kind: "ACKED_OR_FILLED",
		exchangeOrderId: `r2_${p.exchange}_${submitLog.length}`,
		status: "FILLED",
		filledBaseQty: p.body.quantity ? String(p.body.quantity) : String(p.body.sz ?? "2"),
		avgFillPrice: "100",
		feeUsdt: 0.1,
		fills: [{
			exchangeFillId: `r2_fill_${p.exchange}_${submitLog.length}`,
			fillBaseQty: p.body.quantity ? String(p.body.quantity) : String(p.body.sz ?? "2"),
			fillPrice: "100",
			feeUsdt: 0.1,
			fillTimeMs: clock,
		}],
	});
	let queryHandler: () => TransportOrderQueryResult = () => ({ kind: "FOUND", status: "CANCELLED_VERIFIED", filledBaseQty: "1", avgFillPrice: "100", feeUsdt: 0.05 });
	let fetchFillsResult: Array<{
		exchangeFillId: string;
		exchangeOrderId: string;
		clientOrderId?: string;
		contractId: string;
		side: "BUY" | "SELL";
		fillBaseQty: string;
		fillPrice: string;
		feeUsdt: number;
		fillTimeMs: number;
	}> = [];

	const transport: ArbVenueTransport = {
		async submitOrder(payload) {
			if (submitDelayMs > 0) await new Promise((r) => setTimeout(r, submitDelayMs));
			submitLog.push(payload);
			return submitHandler(payload);
		},
		async queryOrder() {
			return queryHandler();
		},
		async cancelOrder() {
			return { accepted: true };
		},
		async fetchFills() {
			return fetchFillsResult;
		},
		async fetchAccountSnapshot(params) {
			return {
				exchange: params.exchange,
				network: params.network,
				observedAt: clock,
				positions: [],
				openOrderIds: [],
				openConditionalOrderIds: [],
				riskMetrics: {
					availableBalanceUsdt: 5000,
					equityUsdt: 5000,
					maintenanceMarginUsdt: 10,
					rawMarginMetric: params.exchange === "okx" ? 5.0 : 10,
					rawMarginMetricName: params.exchange === "okx" ? "mgnRatio" : "marginRatioPct",
					rawDirection: params.exchange === "okx" ? "lower_is_riskier" : "higher_is_riskier",
				},
			};
		},
		async fetchFundingBills() {
			return [];
		},
	};

	const engine = new ArbExecutionEngine({
		db: dbHandle,
		mode: "testnet",
		serverSizingReader: mockSizingReader(() => clock, makeSizingInput),
		transport,
		stepUpAuth: stepUp,
		streamPool,
		riskLimits: { maxActivePositions: 3, maxNotionalPerLegUsdt: 500, maxDailyLossUsdt: 100 },
		nowMs: () => clock,
	});
	const tok = (action: Parameters<typeof stepUp.issueStepUpToken>[0]["action"], targetScope: string) =>
		stepUp.issueStepUpToken({ password: "ArbSuperSecret2026!", operatorId: "admin", action, targetScope }).token;

	const bnBind = await engine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: tok("binding_save", "binance"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("binance", clock),
	});
	const okxBind = await engine.saveAccountBinding({
		operatorId: "admin",
		stepUpToken: tok("binding_save", "okx"),
		confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
		proof: makeValidTestnetProof("okx", clock),
	});
	streamPool.markConnected(bnBind.record.identityKey, true);
	streamPool.markConnected(okxBind.record.identityKey, true);
	streamPool.confirmRestReconciled(bnBind.record.identityKey);
	streamPool.confirmRestReconciled(okxBind.record.identityKey);

	const statements = captureStatements(transport);
	// === P0-R2-1a: Concurrent reduce with DIFFERENT keys -> ONLY 1 reduce order sent (ZERO double-reduce!) ===
	const plan1 = await engine.createExecutionPlan({ operatorId: "admin", request: planRequest() });
	const pos1 = await engine.submitOpenPosition({
		operatorId: "admin",
		idempotencyKey: "idem_r2_open_1",
		planToken: plan1.planToken,
		stepUpToken: tok("open", "SOL"),
		confirmPhrase: ARB_CONFIRM_PHRASES.open,
	});
	assert.equal(pos1.positionStatus, "HEDGED_ACTIVE");

	// ADL reduces OKX short from 2 -> 1 (excess LONG = 1)
	await engine.handlePrivateStreamEvent({
		eventId: "ws_r2_adl_1",
		exchange: "okx",
		network: "testnet",
		accountKey: okxBind.record.identityKey,
		sequence: 1,
		eventTimeMs: clock + 50,
		receivedAtMs: clock + 60,
		category: "adl",
		contractId: "SOL-USDT-SWAP",
		positionSide: "SHORT",
		positionBaseQtyAfter: "1",
	});

	submitDelayMs = 25;
	const beforeConcurrentReduce = submitLog.length;
	const [redA, redB] = await Promise.all([
		engine.submitReduceExcessLeg({
			operatorId: "admin",
			idempotencyKey: "idem_r2_red_diff_A",
			positionId: pos1.positionId,
			stepUpToken: tok("reduce", pos1.positionId),
			confirmPhrase: ARB_CONFIRM_PHRASES.reduce,
			protectiveLimitPrice: "99.5",
		}),
		engine.submitReduceExcessLeg({
			operatorId: "admin",
			idempotencyKey: "idem_r2_red_diff_B",
			positionId: pos1.positionId,
			stepUpToken: tok("reduce", pos1.positionId),
			confirmPhrase: ARB_CONFIRM_PHRASES.reduce,
			protectiveLimitPrice: "99.5",
		}),
	]);
	submitDelayMs = 0;
	assert.equal(submitLog.length - beforeConcurrentReduce, 1, "Concurrent different-key reduces MUST dispatch ONLY 1 order!");
	assert.equal(
		[redA.reduceBaseQty, redB.reduceBaseQty].sort().join(","),
		"0,1",
		"Second concurrent reduce must observe the first in-flight intent and emit 0",
	);

	// === P0-R2-1b: Concurrent close with SAME key -> clean idempotent replay (no 500);
	//                Concurrent close with DIFFERENT keys -> 1 close dispatched, 2nd rejected 409 without consuming step-up ===
	submitDelayMs = 25;
	const beforeSameClose = submitLog.length;
	const closeTokSame = tok("close", pos1.positionId);
	const closeTokDiff = tok("close", pos1.positionId);
	const [clsSame1, clsSame2, clsDiffRes] = await Promise.allSettled([
		engine.submitClosePosition({
			operatorId: "admin",
			idempotencyKey: "idem_r2_close_same",
			positionId: pos1.positionId,
			stepUpToken: closeTokSame,
			confirmPhrase: ARB_CONFIRM_PHRASES.close,
			longCloseLimitPrice: "99.0",
			shortCloseLimitPrice: "101.0",
		}),
		engine.submitClosePosition({
			operatorId: "admin",
			idempotencyKey: "idem_r2_close_same",
			positionId: pos1.positionId,
			stepUpToken: closeTokSame,
			confirmPhrase: ARB_CONFIRM_PHRASES.close,
			longCloseLimitPrice: "99.0",
			shortCloseLimitPrice: "101.0",
		}),
		engine.submitClosePosition({
			operatorId: "admin",
			idempotencyKey: "idem_r2_close_diff",
			positionId: pos1.positionId,
			stepUpToken: closeTokDiff,
			confirmPhrase: ARB_CONFIRM_PHRASES.close,
			longCloseLimitPrice: "99.0",
			shortCloseLimitPrice: "101.0",
		}),
	]);
	submitDelayMs = 0;
	assert.equal(clsSame1.status, "fulfilled", clsSame1.status === "rejected" ? String(clsSame1.reason) : "");
	assert.equal(clsSame2.status, "fulfilled", clsSame2.status === "rejected" ? String(clsSame2.reason) : "");
	assert.equal(clsDiffRes.status, "rejected");
	assert.ok(clsDiffRes.reason instanceof ArbExecError && clsDiffRes.reason.status === 409 && clsDiffRes.reason.code === "close_blocked_by_inflight_orders");
	assert.equal(submitLog.length - beforeSameClose, 2, "Only 1 pair (2 legs) of close orders may ever dispatch!");

	// Finalize pos1 to CLOSED_RECONCILED
	const restoreHistory = statements("ws_r2_adl_1", "1", clock + 50);
	clock += 60;
	const pos1Closed = await engine.reconcilePosition(pos1.positionId, { finalizeAccountingIfClean: true });
	assert.equal(pos1Closed.positionStatus, "CLOSED_RECONCILED");
	restoreHistory();

	// === P0-R2-1c: Calling close or reduce on CLOSED_RECONCILED returns 409, NEVER consumes step-up, NEVER regresses status! ===
	const termCloseTok = tok("close", pos1.positionId);
	await assert.rejects(
		() => engine.submitClosePosition({
			operatorId: "admin",
			idempotencyKey: "idem_r2_close_terminal",
			positionId: pos1.positionId,
			stepUpToken: termCloseTok,
			confirmPhrase: ARB_CONFIRM_PHRASES.close,
			longCloseLimitPrice: "99.0",
			shortCloseLimitPrice: "101.0",
		}),
		(err: unknown) => err instanceof ArbExecError && err.status === 409 && err.code === "position_already_terminal",
	);
	assert.equal((await engine.getPosition(pos1.positionId))?.positionStatus, "CLOSED_RECONCILED", "CLOSED_RECONCILED MUST NEVER regress!");
	// Verify termCloseTok was NOT consumed in arb_consumed_step_up_tokens
	const consumedCnt = await dbHandle.client.execute({
		sql: "SELECT COUNT(*) AS cnt FROM arb_consumed_step_up_tokens WHERE action = 'close'",
		args: [],
	});
	assert.equal(Number(consumedCnt.rows[0]?.cnt ?? 0), 1, "Rejected terminal close must NOT consume stepUpToken!");

	// === P1-R2-1: Terminal partial-fill IOC (`CANCELLED_VERIFIED`) MUST stay `CANCELLED_VERIFIED` after late WS fill & fetchFills ===
	const planIoc = await engine.createExecutionPlan({ operatorId: "admin", request: planRequest() });
	submitHandler = (p) => {
		if (p.exchange === "binance") {
			// Partial IOC fill (1 of 2 filled, remaining immediately cancelled -> terminal CANCELLED_VERIFIED!)
			return {
				kind: "ACKED_OR_FILLED",
				exchangeOrderId: "bn_ioc_part_1",
				status: "CANCELLED_VERIFIED",
				filledBaseQty: "1",
				avgFillPrice: "100",
				feeUsdt: 0.05,
				fills: [{ exchangeFillId: "bn_ioc_f1", fillBaseQty: "1", fillPrice: "100", feeUsdt: 0.05, fillTimeMs: clock + 200 }],
			};
		}
		return {
			kind: "ACKED_OR_FILLED",
			exchangeOrderId: "okx_ioc_full_1",
			status: "FILLED",
			filledBaseQty: String(p.body.sz),
			avgFillPrice: "100.1",
			feeUsdt: 0.05,
			fills: [{ exchangeFillId: "okx_ioc_f1", fillBaseQty: String(p.body.sz), fillPrice: "100.1", feeUsdt: 0.05, fillTimeMs: clock + 200 }],
		};
	};
	const iocPos = await engine.submitOpenPosition({
		operatorId: "admin",
		idempotencyKey: "idem_r2_ioc_part",
		planToken: planIoc.planToken,
		stepUpToken: tok("open", "SOL"),
		confirmPhrase: ARB_CONFIRM_PHRASES.open,
	});
	assert.equal(submitLog.at(-1)?.body.sz, "1", "partial IOC only authorizes one short contract");
	assert.equal(iocPos.positionStatus, "HEDGED_ACTIVE");
	const iocIntents = await engine.listIntentsByPosition(iocPos.positionId);
	const bnIocIntent = iocIntents.find((i) => i.exchange === "binance")!;
	assert.equal(bnIocIntent.status, "CANCELLED_VERIFIED");

	// Late split fill arrives via WS (total 1.5 < requested 2) -> status MUST remain CANCELLED_VERIFIED (NOT regress to PARTIALLY_FILLED!)
	await engine.handlePrivateStreamEvent({
		eventId: "ws_r2_late_ioc_fill",
		exchange: "binance",
		network: "testnet",
		accountKey: bnBind.record.identityKey,
		sequence: 1,
		eventTimeMs: clock + 250,
		receivedAtMs: clock + 260,
		category: "fill",
		contractId: "SOLUSDT",
		clientOrderId: bnIocIntent.clientOrderId,
		exchangeOrderId: "bn_ioc_part_1",
		exchangeFillId: "bn_ioc_f2_late",
		side: "BUY",
		positionSide: "LONG",
		fillBaseQty: "0.5",
		fillPrice: "100",
		feeUsdt: 0.025,
	});
	const bnAfterLate = (await engine.listIntentsByPosition(iocPos.positionId)).find((i) => i.intentId === bnIocIntent.intentId)!;
	assert.equal(bnAfterLate.status, "CANCELLED_VERIFIED", "Terminal partial-fill IOC must NEVER regress to PARTIALLY_FILLED!");
	assert.equal(bnAfterLate.filledBaseQty, "1.5");
	assert.equal((await engine.getPosition(iocPos.positionId))?.positionStatus, "IMBALANCED", "Must remain actionable IMBALANCED, not stuck in RECONCILING_UNKNOWN!");

	// Reconcile with fetchFills backfill also preserves CANCELLED_VERIFIED
	fetchFillsResult = [{
		exchangeFillId: "bn_ioc_f2_late",
		exchangeOrderId: "bn_ioc_part_1",
		clientOrderId: bnIocIntent.clientOrderId,
		contractId: "SOLUSDT",
		side: "BUY",
		fillBaseQty: "0.5",
		fillPrice: "100",
		feeUsdt: 0.025,
		fillTimeMs: clock + 250,
	}];
	clock += 300;
	const iocAfterRec = await engine.reconcilePosition(iocPos.positionId);
	assert.equal(iocAfterRec.positionStatus, "IMBALANCED");
	fetchFillsResult = [];

	// P1-R2-1b: Explicitly rejected intent receiving unexpected fill logs conflict & blocks auto-accounting!
	await dbHandle.client.execute({
		sql: `UPDATE arb_leg_intents SET status = 'REJECTED_EXPLICIT' WHERE intent_id = ?`,
		args: [bnIocIntent.intentId],
	});
	await engine.handlePrivateStreamEvent({
		eventId: "ws_r2_rejected_unexpected_fill",
		exchange: "binance",
		network: "testnet",
		accountKey: bnBind.record.identityKey,
		sequence: 2,
		eventTimeMs: clock + 280,
		receivedAtMs: clock + 290,
		category: "fill",
		contractId: "SOLUSDT",
		clientOrderId: bnIocIntent.clientOrderId,
		exchangeOrderId: "bn_ioc_part_1",
		exchangeFillId: "bn_ioc_f3_after_reject",
		side: "BUY",
		positionSide: "LONG",
		fillBaseQty: "0.2",
		fillPrice: "100",
		feeUsdt: 0.01,
	});
	const rejConflicts = await engine.listConflicts("open");
	assert.ok(rejConflicts.length >= 1, "Fill on REJECTED_EXPLICIT intent MUST open a conflict queue item!");
	assert.equal((await engine.getPosition(iocPos.positionId))?.accountingStatus, "CONFLICT_REVIEW_REQUIRED");

	// === P2-R2-2: Daily loss aggregates strictly from today's ledger (yesterday's fees NOT double-counted on late amendment!) ===
	const lossDb = await openIsolatedArbDb({ environment: "testnet", filePath: ":memory:", lockTtlMs: 3_600_000, nowMs: () => clock });
	const lossEngine = new ArbExecutionEngine({
		db: lossDb,
		mode: "testnet",
		serverSizingReader: mockSizingReader(() => clock, makeSizingInput),
		transport,
		stepUpAuth: stepUp,
		streamPool: new ArbPrivateStreamPool(() => clock),
		riskLimits: { maxDailyLossUsdt: 50 },
		nowMs: () => clock,
	});
	const yesterdayMs = clock - (clock % 86_400_000) - 3_600_000; // 1 hour before UTC midnight
	// Insert yesterday's fill (fee=10 USDT) + today's late funding debit (-0.5 USDT)
	await lossDb.client.execute({
		sql: `INSERT INTO arb_leg_fills (
			fill_record_id, environment, network, exchange, account_key, contract_id,
			exchange_fill_id, exchange_order_id, client_order_id, position_id, intent_id,
			side, fill_base_qty, fill_price, fee_usdt, fill_time_ms, source, created_at
		) VALUES ('f_yest', 'testnet', 'testnet', 'binance', 'k1', 'SOLUSDT', 'ex_f_yest', 'o1', 'c1', 'p1', 'i1', 'BUY', '2', '100', 10, ?, 'submit_response', '2026-12-29T23:00:00Z')`,
		args: [yesterdayMs],
	});
	await lossDb.client.execute({
		sql: `INSERT INTO arb_funding_ledger (
			ledger_id, environment, network, exchange, account_key, contract_id,
			external_bill_id, position_id, allocation_status, amount_usdt, funding_time_ms,
			entry_kind, amends_ledger_id, created_at
		) VALUES ('fl_today', 'testnet', 'testnet', 'binance', 'k1', 'SOLUSDT', 'b_today', 'p1', 'allocated', -0.5, ?, 'amendment', NULL, ?)`,
		args: [clock, new Date(clock).toISOString()],
	});
	const dailyLoss = await lossEngine.computeDailyLossUsdt();
	assert.ok(Math.abs(dailyLoss - 0.5) < 1e-6, `Expected only today's 0.5 loss (not yesterday's 10 fee), got ${dailyLoss}`);
	await lossDb.close();

	// === P0-R2-2: Live mode `POST /bindings` without `probeExchange` fails-closed (403) across ALL 3 venues ===
	const liveDb = await openIsolatedArbDb({ environment: "live", filePath: ":memory:", lockTtlMs: 3_600_000, nowMs: () => clock });
	const liveEngine = new ArbExecutionEngine({
		db: liveDb,
		mode: "live",
		transport,
		stepUpAuth: stepUp,
		streamPool: new ArbPrivateStreamPool(() => clock),
		mainAccounts: [{ exchange: "okx", network: "mainnet", keyFingerprint: "fp_main_okx_111111111111", tradingUid: "main_okx_1" }],
		nowMs: () => clock,
	});
	const liveIpcSecret = "live-r2-ipc-secret-at-least-32-chars!!";
	const liveApp = createArbExecServerApp({ engine: liveEngine, ipcSecret: liveIpcSecret, nowMs: () => clock });
	for (const ex of ["binance", "okx", "gate"] as const) {
		const rawBody = JSON.stringify({
			stepUpToken: tok("binding_save", ex),
			confirmPhrase: ARB_CONFIRM_PHRASES.binding_save,
			proof: makeValidTestnetProof(ex, clock, {
				network: "mainnet",
				endpointUrl: ex === "binance" ? "https://fapi.binance.com" : (ex === "okx" ? "https://www.okx.com" : "https://api.gateio.ws"),
				isSimulatedHeader: false,
				proofSource: "exchange_api",
			}),
		});
		const hdrs = signIpcRequest(liveIpcSecret, "POST", "/bindings", "admin", rawBody, clock);
		const resp = await liveApp.request("/bindings", {
			method: "POST",
			headers: { ...hdrs, "Content-Type": "application/json" },
			body: rawBody,
		});
		assert.equal(resp.status, 403, `Live POST /bindings without probeExchange MUST reject ${ex} with 403!`);
		const json = (await resp.json()) as { code?: string };
		assert.equal(json.code, "live_requires_server_proof_probe");
	}
	await liveDb.close();
	await dbHandle.close();
}

async function main() {
	await testDefaultsProtocolsEgressAndRiskNormalization();
	await testGradedAccountIdentityIsolation();
	await testDbSingleWriterImmutabilityStepUpAndIpc();
	await testFaultInjectionMatrixAndEndToEndProxy();
	await testAuditAdversarialRemediations();
	await testRound2HardeningRegressions();
	console.log("PASS arbExecIsolation.test.ts");
}

main().catch((err) => {
	console.error("FAIL arbExecIsolation.test.ts:", err);
	process.exit(1);
});
