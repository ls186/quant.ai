/**
 * Isolated Arbitrage Execution Engine (M2.2b — v2 Section 8.3, 8.4, 8.5, hardened post-audit).
 *
 * Institutional Safety Guarantees:
 * - Default mode is strictly `"off"`; `"live"` risk caps (notional, active pairs, daily loss) default to `0`.
 * - Hard-rejects `paper_only` plans and untrusted client-supplied quotes (`latestQuote` never bypasses 5s staleness).
 * - Atomic `transaction("write")` for idempotency check + active-position cap + daily-loss cap + one-time planToken
 *   consumption + single-use stepUpToken consumption + active slot reservation + immutable intents creation.
 * - `SEND_STARTED` crash WAL persisted BEFORE any network send; startup recovery cancels orphaned `INTENT_CREATED`
 *   legs, reconciles in-flight orders via `queryOrder` + `fetchFills`, and NEVER blindly re-opens.
 * - Immutable fill ledger is the single source of truth for `filledBaseQty` & `feeUsdt` (REST + WS duplicates NEVER
 *   double-count; conflicting fill IDs freeze auto-updates and enter `arb_conflict_queue` scoped by `position_id`).
 * - Pure BigInt step-aligned `reduce` & `close` with in-flight reduction subtraction (no double-reduce, no float overshoot).
 * - Full static-IP egress budget gating on EVERY outbound exchange call (open, reduce, close, query, fills, snapshots, bills).
 * - `CLOSED_RECONCILED` requires fresh flat snapshots plus complete fill, fee and settlement evidence on both accounts.
 * - Independent halt blocks new risk while ALWAYS preserving de-risk & reconciliation; two-step recovery scans ALL
 *   positions without LIMIT truncation and checks every ADMITTED binding's private stream health.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Client, Transaction } from "@libsql/client";
import {
	addDec,
	cmpDec,
	decimalToNumber,
	divDecFloorInt,
	formatDecimal,
	maxDec,
	mulDec,
	mulDecInt,
	parseDecimal,
	subDec,
} from "../services/arbPaper/decimalMath";
import {
	alignCrossExchangeSizing,
	type ArbVenue,
	evaluateResidualLimits,
	sizeConfirmedHedge,
	type SizingAlignResult,
} from "../services/arbPaper/sizingAligner";
import {
	getAccountBinding,
	listAccountBindings,
	revalidateBindingsAgainstMainAccounts,
	upsertVerifiedAccountBinding,
} from "./accountIdentity";
import {
	type AccountingEvidence, checkSnapshot, createEvidence, inWindow, matchHistoryFill, sameScope, validId, verifyEvidence,
} from "./accountingEvidence";
import type { ArbDbHandle } from "./db";
import { ArbExecError } from "./executionError";
import {
	type ExecutionPlanRequest, type ServerSizingReader, assertRiskLimits, parseExecutionRequest,
	readServerSizing, verifyPlanAlignment,
} from "./executionSizing";
import type { ArbPrivateStreamPool } from "./privateStreamPool";
import { planExcessLegRemediation } from "./riskGuard";
import { constantTimeEqualText, type StepUpAuthService } from "./stepUpAuth";
import {
	type AccountIdentityKey,
	ARB_CONFIRM_PHRASES,
	type ArbAccountingStatus,
	type ArbAccountBindingRecord,
	type ArbAccountProofInput,
	type ArbConflictRecord,
	type ArbExecMode,
	type ArbHaltState,
	type ArbHighRiskAction,
	type ArbLegIntentRecord,
	type ArbLegOrderStatus,
	type ArbOperationRecord,
	type ArbPositionRecord,
	type ArbPositionStatus,
	type ArbPrivateStreamEvent,
	type ArbRiskLimitsConfig,
	defaultRiskLimitsForMode,
	type MainAccountIdentityDescriptor,
} from "./types";
import {
	ArbEgressBudgetSlicer,
	type ArbVenueTransport,
	type TransportOrderQueryResult,
	buildArbClientOrderId,
	buildVenueIocOrderPayload,
} from "./venueAdapters";

export { ArbExecError } from "./executionError";

export interface ExecutionPlanResponse {
	planToken: string;
	planOrigin: "isolated_exec_only";
	environment: ArbExecMode;
	operatorId: string;
	bindingGenerationHash: string;
	economicSymbol: string;
	longBinding: Pick<ArbAccountBindingRecord, "exchange" | "accountAlias" | "identityKey" | "credentialGeneration">;
	shortBinding: Pick<ArbAccountBindingRecord, "exchange" | "accountAlias" | "identityKey" | "credentialGeneration">;
	alignment: SizingAlignResult;
	quoteObservedAt: number;
	createdAt: number;
	expiresAt: number;
	confirmPhraseRequired: string;
}

export interface EngineFaultInjectionHooks {
	/** Simulate host crash immediately AFTER persisting `SEND_STARTED` for given leg role, BEFORE network call. */
	crashAfterSendStartedLeg?: "long" | "short" | null;
	/** Simulate host crash immediately AFTER submitting leg 1, BEFORE leg 2 `SEND_STARTED`. */
	crashAfterFirstLegSubmit?: boolean;
}

export interface ServerQuoteSnapshot {
	longBestAsk: number;
	shortBestBid: number;
	observedAt: number;
}

export type AutoPrincipalActionVerifier = (
	tx: Transaction,
	params: {
		token: string;
		principalId: string;
		action: "open" | "reduce" | "close";
		targetScope: string;
		exchanges: ArbVenue[];
		nowMs: number;
		proposedNotionalPerLegUsdt?: number;
		activePositionsCountInTx?: number;
		currentDailyLossUsdt?: number;
	},
) => Promise<void>;

export interface ArbExecutionEngineOptions {
	db: ArbDbHandle;
	mode: ArbExecMode;
	transport: ArbVenueTransport;
	stepUpAuth: StepUpAuthService;
	streamPool: ArbPrivateStreamPool;
	egressBudget?: ArbEgressBudgetSlicer;
	riskLimits?: Partial<ArbRiskLimitsConfig>;
	mainAccounts?: MainAccountIdentityDescriptor[];
	offlineManifestSigningKey?: string;
	/** Mandatory for all new risk. No request-supplied market or contract data is accepted. */
	serverSizingReader?: ServerSizingReader;
	/** Optional additional quote veto. */
	serverQuoteVerifier?: (symbol: string, longEx: ArbVenue, shortEx: ArbVenue) => Promise<ServerQuoteSnapshot>;
	/** Optional server-side isolated probe that fetches account proof directly using isolated credentials. */
	accountProofProbe?: (exchange: ArbVenue, accountAlias: string) => Promise<ArbAccountProofInput>;
	/** Optional injected daily loss reader (USDT >= 0 loss); defaults to ledger-derived daily realized fees + negative funding. */
	dailyLossReader?: () => Promise<number>;
	/** Require private streams to be healthy + REST-reconciled before allowing new risk (default true). */
	requireHealthyPrivateStreams?: boolean;
	nowMs?: () => number;
	faultHooks?: EngineFaultInjectionHooks;
}

interface StoredPlanPayload {
	request: ExecutionPlanRequest;
	ruleHash: string;
	alignment: SizingAlignResult;
	longSpecRuleVersion: string;
	shortSpecRuleVersion: string;
	longBindingGen: number;
	shortBindingGen: number;
	longAccountKey: AccountIdentityKey;
	shortAccountKey: AccountIdentityKey;
	longNetwork: "testnet" | "mainnet";
	shortNetwork: "testnet" | "mainnet";
	longBaseStep: string;
	shortBaseStep: string;
	longMinBaseQty: string;
	shortMinBaseQty: string;
	longMinNotionalUsdt: string;
	shortMinNotionalUsdt: string;
	longContractSize: string;
	shortContractSize: string;
	longUnderlyingScale: string;
	shortUnderlyingScale: string;
	longQtyStep: string;
	shortQtyStep: string;
}

type SqlExecutor = Pick<Client, "execute"> | Pick<Transaction, "execute">;

function sha256Hex(obj: unknown): string {
	return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

function assertPositiveDecimalPrice(raw: string, fieldName: string): string {
	try {
		const dec = parseDecimal(raw);
		if (dec.value <= 0n) throw new Error("non_positive");
		return formatDecimal(dec);
	} catch {
		throw new ArbExecError(`${fieldName} 必须为严格正数的十进制限价`, 422, "invalid_protective_limit_price");
	}
}

export class ArbExecutionEngine {
	readonly dbHandle: ArbDbHandle;
	readonly mode: ArbExecMode;
	readonly transport: ArbVenueTransport;
	readonly stepUpAuth: StepUpAuthService;
	readonly streamPool: ArbPrivateStreamPool;
	readonly egressBudget: ArbEgressBudgetSlicer;
	readonly riskLimits: ArbRiskLimitsConfig;
	private mainAccounts: MainAccountIdentityDescriptor[];
	private readonly offlineManifestSigningKey?: string;
	private readonly serverSizingReader?: ServerSizingReader;
	private readonly serverQuoteVerifier?: ArbExecutionEngineOptions["serverQuoteVerifier"];
	private readonly accountProofProbe?: ArbExecutionEngineOptions["accountProofProbe"];
	private readonly dailyLossReader?: () => Promise<number>;
	private readonly requireHealthyPrivateStreams: boolean;
	private readonly nowFn: () => number;
	private faultHooks: EngineFaultInjectionHooks;
	private readonly recoveryVerifyTokens = new Map<string, { operatorId: string; expiresAt: number }>();
	private writeTxQueue: Promise<unknown> = Promise.resolve();
	private autoPrincipalVerifier: AutoPrincipalActionVerifier | null = null;

	/**
	 * Bind the isolated M3.2 automated principal verifier ONCE (strictly scoped to open/reduce/close;
	 * automated principals can NEVER access binding_save, confirmRecovery, or conflict_resolve).
	 */
	registerAutoPrincipalVerifier(verifier: AutoPrincipalActionVerifier): void {
		if (this.autoPrincipalVerifier) {
			throw new ArbExecError("自动主体校验器已注册，禁止覆盖", 409, "auto_principal_verifier_already_bound");
		}
		this.autoPrincipalVerifier = verifier;
	}

	hasAutoPrincipalVerifier(): boolean {
		return this.autoPrincipalVerifier !== null;
	}

	/**
	 * Execute a governance write operation inside the engine's serialized write transaction with
	 * atomic single-writer epoch verification (eliminates TOCTOU & SQLITE_BUSY across M3.2 governance writes).
	 */
	runGovernanceWriteTx<T>(fn: (tx: Transaction, nowMs: number) => Promise<T>): Promise<T> {
		return this.runSerializedWriteTx(async (tx) => {
			const now = this.nowFn();
			await this.assertWriterEpochInTx(tx, now);
			return fn(tx, now);
		});
	}

	private runSerializedWriteTx<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
		const run = async (): Promise<T> => {
			const tx = await this.dbHandle.client.transaction("write");
			try {
				const result = await fn(tx);
				if (!tx.closed) {
					await tx.commit();
				}
				return result;
			} catch (err) {
				if (!tx.closed) {
					await tx.rollback().catch(() => {});
				}
				throw err;
			}
		};
		const next = this.writeTxQueue.then(run, run);
		this.writeTxQueue = next.catch(() => {});
		return next;
	}

	private async assertWriterEpochInTx(tx: Transaction, now: number): Promise<void> {
		const lockCur = await tx.execute({
			sql: "SELECT environment, instance_id, writer_epoch, lease_expires_at FROM arb_instance_lock WHERE lock_name = 'primary_writer'",
			args: [],
		});
		const lr = lockCur.rows[0];
		if (
			!lr
			|| String(lr.environment) !== this.mode
			|| String(lr.instance_id) !== this.dbHandle.instanceId
			|| Number(lr.writer_epoch) !== this.dbHandle.writerEpoch
			|| Number(lr.lease_expires_at) <= now
		) {
			throw new ArbExecError("单写者租约已失效，禁止继续提交", 503, "writer_epoch_fenced");
		}
	}

	constructor(options: ArbExecutionEngineOptions) {
		this.dbHandle = options.db;
		this.mode = options.mode;
		this.transport = options.transport;
		this.stepUpAuth = options.stepUpAuth;
		this.streamPool = options.streamPool;
		this.egressBudget = options.egressBudget ?? new ArbEgressBudgetSlicer({ nowMs: options.nowMs });
		const defaults = defaultRiskLimitsForMode(options.mode);
		this.riskLimits = {
			...defaults,
			...(options.riskLimits ?? {}),
			residualLimits: {
				...defaults.residualLimits,
				...(options.riskLimits?.residualLimits ?? {}),
			},
		};
		this.mainAccounts = [...(options.mainAccounts ?? [])];
		this.offlineManifestSigningKey = options.offlineManifestSigningKey;
		this.serverSizingReader = options.serverSizingReader;
		this.serverQuoteVerifier = options.serverQuoteVerifier;
		this.accountProofProbe = options.accountProofProbe;
		this.dailyLossReader = options.dailyLossReader;
		this.requireHealthyPrivateStreams = options.requireHealthyPrivateStreams ?? true;
		this.nowFn = options.nowMs ?? Date.now;
		this.faultHooks = { ...(options.faultHooks ?? {}) };
	}

	setFaultHooks(hooks: EngineFaultInjectionHooks): void {
		this.faultHooks = { ...hooks };
	}

	async updateMainAccountsRegistry(mainAccounts: MainAccountIdentityDescriptor[]): Promise<{ downgraded: ArbVenue[] }> {
		this.mainAccounts = [...mainAccounts];
		await this.dbHandle.assertWriterEpoch();
		return revalidateBindingsAgainstMainAccounts(this.dbHandle.client, this.mode, this.mainAccounts, this.nowFn());
	}

	// =========================================================================
	// ACCOUNT BINDING & IDENTITY ISOLATION
	// =========================================================================

	async saveAccountBinding(params: {
		operatorId: string;
		stepUpToken: string;
		confirmPhrase: string;
		proof?: ArbAccountProofInput;
		probeExchange?: ArbVenue;
		probeAccountAlias?: string;
	}): Promise<{ record: ArbAccountBindingRecord; admitted: boolean; reasons: string[] }> {
		await this.dbHandle.assertWriterEpoch();
		this.assertConfirmPhrase("binding_save", params.confirmPhrase);

		let resolvedProof: ArbAccountProofInput;
		if (this.mode === "live") {
			// P0-R2-2: Live mode MUST fail-closed and NEVER accept self-certified client `proof` without server-side exchange probe!
			if (!this.accountProofProbe || !params.probeExchange) {
				throw new ArbExecError(
					"实盘模式严禁接受未探活的客户端自证绑定，必须通过服务端隔离探针 (probeExchange) 实测核验",
					403,
					"live_requires_server_proof_probe",
				);
			}
			const probed = await this.accountProofProbe(params.probeExchange, params.probeAccountAlias || `${params.probeExchange}-isolated`);
			// Only attach HMAC-signed offline manifest (never trust any other client-supplied field!)
			resolvedProof = params.proof?.signedOfflineManifest && !probed.signedOfflineManifest
				? { ...probed, signedOfflineManifest: params.proof.signedOfflineManifest }
				: probed;
		} else if (this.accountProofProbe) {
			// When a server probe is configured, do not allow bypassing it by omitting probeExchange
			if (!params.probeExchange) {
				throw new ArbExecError(
					"服务端已启用隔离账户探针，必须传入 probeExchange 由服务端实测核验",
					403,
					"server_proof_probe_required",
				);
			}
			resolvedProof = await this.accountProofProbe(params.probeExchange, params.probeAccountAlias || `${params.probeExchange}-isolated`);
		} else if (params.proof) {
			resolvedProof = params.proof;
		} else {
			throw new ArbExecError("缺少可核验的隔离账户身份证明或探针目标", 400, "missing_account_proof");
		}

		await this.stepUpAuth.verifyAndConsumeToken(this.dbHandle.client, params.stepUpToken, {
			operatorId: params.operatorId,
			action: "binding_save",
			targetScope: resolvedProof.exchange,
		});

		try {
			const { record, outcome } = await upsertVerifiedAccountBinding(this.dbHandle.client, resolvedProof, {
				environment: this.mode,
				mainAccounts: this.mainAccounts,
				offlineManifestSigningKey: this.offlineManifestSigningKey,
				nowMs: this.nowFn(),
			});
			if (outcome.admitted) {
				this.streamPool.registerAccount(record.exchange, record.identityKey);
			}
			await this.recordOperatorAction(params.operatorId, "binding_save", record.bindingId, null, {
				exchange: record.exchange,
				identityKey: record.identityKey,
				admissionStatus: record.admissionStatus,
				reasons: record.admissionReasons,
			});
			return { record, admitted: outcome.admitted, reasons: outcome.reasons };
		} catch (err) {
			if (err instanceof Error && err.message.startsWith("credential_generation_rollback_forbidden")) {
				throw new ArbExecError("禁止回退到旧凭据代次 credentialGeneration", 409, "credential_generation_rollback");
			}
			throw err;
		}
	}

	async getBindings(): Promise<ArbAccountBindingRecord[]> {
		return listAccountBindings(this.dbHandle.client, this.mode, this.nowFn());
	}

	// =========================================================================
	// DAILY LOSS GUARD (P1-4)
	// =========================================================================

	async computeDailyLossUsdt(): Promise<number> {
		if (this.dailyLossReader) {
			let loss: number;
			try { loss = await this.dailyLossReader(); } catch { loss = Number.NaN; }
			if (!Number.isFinite(loss) || loss < 0) throw new ArbExecError("当日损失读数无效，禁止新增风险", 503, "daily_loss_unavailable");
			return loss;
		}
		// P2-R2-2: Aggregate strictly from today's immutable fill & funding ledger events (never double-counting historical positions!)
		const now = this.nowFn();
		const dayStartMs = now - (now % 86_400_000);
		const feeRes = await this.dbHandle.client.execute({
			sql: `SELECT COALESCE(SUM(fee_usdt), 0) AS fees
				FROM arb_leg_fills
				WHERE environment = ? AND fill_time_ms >= ?`,
			args: [this.mode, dayStartMs],
		});
		const fundRes = await this.dbHandle.client.execute({
			sql: `SELECT COALESCE(SUM(amount_usdt), 0) AS funding
				FROM arb_funding_ledger
				WHERE environment = ? AND funding_time_ms >= ?`,
			args: [this.mode, dayStartMs],
		});
		// Include realized price PnL for reduce/close fills executed today against each leg's average open entry price
		const todayCloseFills = await this.dbHandle.client.execute({
			sql: `SELECT f.position_id, i.leg_role, f.fill_base_qty, f.fill_price
				FROM arb_leg_fills f
				INNER JOIN arb_leg_intents i ON i.intent_id = f.intent_id
				WHERE f.environment = ? AND f.fill_time_ms >= ? AND i.intent_action IN ('reduce', 'close')`,
			args: [this.mode, dayStartMs],
		});
		let dailyRealizedPricePnl = 0;
		if (todayCloseFills.rows.length > 0) {
			const entryAvgCache = new Map<string, number>();
			for (const row of todayCloseFills.rows) {
				const posId = String(row.position_id || "");
				const legRole = String(row.leg_role || "");
				if (!posId || (legRole !== "long" && legRole !== "short")) continue;
				const cacheKey = `${posId}:${legRole}`;
				let openAvg = entryAvgCache.get(cacheKey);
				if (openAvg === undefined) {
					const openRes = await this.dbHandle.client.execute({
						sql: `SELECT f.fill_base_qty, f.fill_price
							FROM arb_leg_fills f
							INNER JOIN arb_leg_intents i ON i.intent_id = f.intent_id
							WHERE f.position_id = ? AND i.leg_role = ? AND i.intent_action = 'open'`,
						args: [posId, legRole],
					});
					let totQ = 0;
					let totN = 0;
					for (const orow of openRes.rows) {
						const q = Number(orow.fill_base_qty ?? 0);
						const p = Number(orow.fill_price ?? 0);
						if (Number.isFinite(q) && Number.isFinite(p) && q > 0 && p > 0) {
							totQ += q;
							totN += q * p;
						}
					}
					openAvg = totQ > 0 ? totN / totQ : 0;
					entryAvgCache.set(cacheKey, openAvg);
				}
				if (openAvg > 0) {
					const closeQty = Number(row.fill_base_qty ?? 0);
					const closePx = Number(row.fill_price ?? 0);
					if (Number.isFinite(closeQty) && Number.isFinite(closePx) && closeQty > 0 && closePx > 0) {
						dailyRealizedPricePnl += legRole === "long"
							? (closePx - openAvg) * closeQty
							: (openAvg - closePx) * closeQty;
					}
				}
			}
		}
		const fees = Number(feeRes.rows[0]?.fees ?? 0);
		const funding = Number(fundRes.rows[0]?.funding ?? 0);
		const netPnl = dailyRealizedPricePnl + funding - fees;
		if (!Number.isFinite(netPnl)) throw new ArbExecError("当日损失读数无效，禁止新增风险", 503, "daily_loss_unavailable");
		return netPnl < 0 ? Number(Math.abs(netPnl).toFixed(6)) : 0;
	}

	private async enforceDailyLossGuard(): Promise<number> {
		assertRiskLimits(this.riskLimits);
		if (this.mode === "live" && !this.dailyLossReader) {
			throw new ArbExecError("缺少包含浮动损益的当日风险读数，禁止新增风险", 503, "daily_loss_unavailable");
		}
		if (this.riskLimits.maxDailyLossUsdt <= 0) {
			throw new ArbExecError(`当前环境 (${this.mode}) 单日损失上限为 0，禁止新增风险`, 403, "zero_daily_loss_cap");
		}
		const loss = await this.computeDailyLossUsdt();
		if (loss >= this.riskLimits.maxDailyLossUsdt) {
			await this.triggerHalt({
				operatorId: "system",
				reason: `daily_loss_limit_exceeded:${loss.toFixed(2)}>=${this.riskLimits.maxDailyLossUsdt}`,
				systemAuto: true,
				evidence: { dailyLossUsdt: loss, maxDailyLossUsdt: this.riskLimits.maxDailyLossUsdt },
			});
			throw new ArbExecError(`当日累计损失 (${loss.toFixed(2)} USDT) 已触发单日止损上限并自动熔断`, 403, "daily_loss_limit_exceeded");
		}
		return loss;
	}

	// =========================================================================
	// HALT & TWO-STEP RECOVERY (P1-3 HARDENED — ZERO LIMIT TRUNCATION, ZERO LEAKS)
	// =========================================================================

	async getHaltState(): Promise<ArbHaltState> {
		return this.haltStateWithExec(this.dbHandle.client);
	}

	private async haltStateWithExec(exec: SqlExecutor): Promise<ArbHaltState> {
		const res = await exec.execute({
			sql: `SELECT halt_id, event_type, reason, actor, created_at
				FROM arb_halt_events
				WHERE environment = ?
				ORDER BY rowid DESC LIMIT 1`,
			args: [this.mode],
		});
		const row = res.rows[0];
		if (!row || String(row.event_type) === "RECOVERY_CONFIRMED") {
			return {
				halted: false,
				haltId: null,
				reason: null,
				triggeredBy: null,
				triggeredAt: null,
				allowsNewRisk: this.mode === "testnet" || this.mode === "live",
				allowsDeRiskAndReconcile: true,
			};
		}
		return {
			halted: true,
			haltId: String(row.halt_id),
			reason: String(row.reason),
			triggeredBy: String(row.actor),
			triggeredAt: String(row.created_at),
			allowsNewRisk: false,
			allowsDeRiskAndReconcile: true,
		};
	}

	async triggerHalt(params: {
		operatorId: string;
		reason: string;
		stepUpToken?: string;
		confirmPhrase?: string;
		systemAuto?: boolean;
		evidence?: Record<string, unknown>;
	}): Promise<ArbHaltState> {
		await this.dbHandle.assertWriterEpoch();
		if (!params.systemAuto) {
			this.assertConfirmPhrase("halt", params.confirmPhrase);
			await this.stepUpAuth.verifyAndConsumeToken(this.dbHandle.client, params.stepUpToken, {
				operatorId: params.operatorId,
				action: "halt",
			});
		}
		const haltId = `hlt_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const nowIso = new Date(this.nowFn()).toISOString();
		await this.dbHandle.client.execute({
			sql: `INSERT INTO arb_halt_events (halt_id, environment, event_type, reason, actor, evidence_json, created_at)
				VALUES (?, ?, 'HALT_TRIGGERED', ?, ?, ?, ?)`,
			args: [haltId, this.mode, String(params.reason || "operator_halt").slice(0, 240), params.operatorId, JSON.stringify(params.evidence ?? {}), nowIso],
		});
		await this.recordOperatorAction(params.operatorId, "halt", haltId, null, { reason: params.reason });
		return this.getHaltState();
	}

	/**
	 * Pure read-only recovery readiness evaluator: scans ALL positions via SQL COUNT (no LIMIT 50 truncation!)
	 * and verifies EVERY ADMITTED binding's private stream health (never skips unregistered streams!).
	 */
	async evaluateRecoveryReadiness(): Promise<{
		eligible: boolean;
		blockingReasons: string[];
		checks: {
			unknownOrInFlightPositions: number;
			imbalancedPositions: number;
			conflictPositions: number;
			openConflicts: number;
			unhealthyStreams: string[];
			invalidBindings: string[];
		};
	}> {
		const countsRes = await this.dbHandle.client.execute({
			sql: `SELECT
				SUM(CASE WHEN position_status IN ('RESERVED','OPENING','RECONCILING_UNKNOWN','REDUCING','CLOSING') THEN 1 ELSE 0 END) AS unknown_cnt,
				SUM(CASE WHEN position_status = 'IMBALANCED' THEN 1 ELSE 0 END) AS imb_cnt,
				SUM(CASE WHEN accounting_status = 'CONFLICT_REVIEW_REQUIRED' THEN 1 ELSE 0 END) AS cnf_pos_cnt
				FROM arb_positions
				WHERE environment = ?`,
			args: [this.mode],
		});
		const row = countsRes.rows[0] ?? {};
		const unknownOrInFlightPositions = Number(row.unknown_cnt ?? 0);
		const imbalancedPositions = Number(row.imb_cnt ?? 0);
		const conflictPositions = Number(row.cnf_pos_cnt ?? 0);

		const conflictsRes = await this.dbHandle.client.execute({
			sql: "SELECT COUNT(*) AS cnt FROM arb_conflict_queue WHERE environment = ? AND status = 'open'",
			args: [this.mode],
		});
		const openConflicts = Number(conflictsRes.rows[0]?.cnt ?? 0);

		const bindings = await this.getBindings();
		const invalidBindings = bindings.filter((b) => b.admissionStatus !== "ADMITTED").map((b) => `${b.exchange}:${b.admissionStatus}`);
		const unhealthyStreams: string[] = [];
		if (this.requireHealthyPrivateStreams) {
			for (const b of bindings) {
				if (b.admissionStatus !== "ADMITTED") continue;
				const health = this.streamPool.getAccountHealth(b.identityKey);
				if (!health || !health.healthyForNewRisk) {
					unhealthyStreams.push(`${b.exchange}:${health?.unhealthyReason || "stream_not_registered"}`);
				}
			}
		}

		const blockingReasons: string[] = [];
		if (unknownOrInFlightPositions > 0) blockingReasons.push(`reconciling_unknown_positions:${unknownOrInFlightPositions}`);
		if (imbalancedPositions > 0) blockingReasons.push(`imbalanced_positions_unresolved:${imbalancedPositions}`);
		if (conflictPositions > 0 || openConflicts > 0) blockingReasons.push(`open_ledger_conflicts:${Math.max(conflictPositions, openConflicts)}`);
		if (invalidBindings.length > 0) blockingReasons.push(`bindings_not_admitted:${invalidBindings.join(",")}`);
		if (unhealthyStreams.length > 0) blockingReasons.push(`private_streams_not_reconciled:${unhealthyStreams.join(",")}`);

		return {
			eligible: blockingReasons.length === 0,
			blockingReasons,
			checks: {
				unknownOrInFlightPositions,
				imbalancedPositions,
				conflictPositions,
				openConflicts,
				unhealthyStreams,
				invalidBindings,
			},
		};
	}

	async verifyRecovery(operatorId: string): Promise<{
		eligible: boolean;
		blockingReasons: string[];
		recoveryVerifyToken: string | null;
		expiresAt: number | null;
		checks: Awaited<ReturnType<ArbExecutionEngine["evaluateRecoveryReadiness"]>>["checks"];
	}> {
		const now = this.nowFn();
		// Evict expired tokens to keep memory bounded
		for (const [k, v] of this.recoveryVerifyTokens.entries()) {
			if (v.expiresAt <= now) this.recoveryVerifyTokens.delete(k);
		}
		const readiness = await this.evaluateRecoveryReadiness();
		let token: string | null = null;
		let expiresAt: number | null = null;
		if (readiness.eligible) {
			token = `rvt_${randomUUID().replace(/-/g, "").slice(0, 18)}`;
			expiresAt = now + 60_000;
			this.recoveryVerifyTokens.set(token, { operatorId, expiresAt });
		}
		return {
			eligible: readiness.eligible,
			blockingReasons: readiness.blockingReasons,
			recoveryVerifyToken: token,
			expiresAt,
			checks: readiness.checks,
		};
	}

	async confirmRecovery(params: {
		operatorId: string;
		recoveryVerifyToken: string;
		stepUpToken: string;
		confirmPhrase: string;
		rootCauseNote: string;
	}): Promise<ArbHaltState> {
		await this.dbHandle.assertWriterEpoch();
		this.assertConfirmPhrase("recovery_confirm", params.confirmPhrase);
		const curHalt = await this.getHaltState();
		if (!curHalt.halted) {
			throw new ArbExecError("当前未处于熔断状态，无需重复解除", 409, "not_halted");
		}
		const now = this.nowFn();
		// Atomically pop token FIRST to eliminate concurrent double-confirm race (P1-3)
		const entry = this.recoveryVerifyTokens.get(params.recoveryVerifyToken);
		this.recoveryVerifyTokens.delete(params.recoveryVerifyToken);
		if (!entry || entry.operatorId !== params.operatorId || now > entry.expiresAt) {
			throw new ArbExecError("恢复预检令牌无效或已过期，请重新执行恢复核验", 409, "recovery_verify_token_invalid");
		}

		// Pure read-only re-check (no side-effect token generation!)
		const recheck = await this.evaluateRecoveryReadiness();
		if (!recheck.eligible) {
			throw new ArbExecError(`恢复复核未通过: ${recheck.blockingReasons.join("; ")}`, 409, "recovery_recheck_failed");
		}

		await this.stepUpAuth.verifyAndConsumeToken(this.dbHandle.client, params.stepUpToken, {
			operatorId: params.operatorId,
			action: "recovery_confirm",
		});

		const haltId = `rcv_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const nowIso = new Date(now).toISOString();
		await this.dbHandle.client.execute({
			sql: `INSERT INTO arb_halt_events (halt_id, environment, event_type, reason, actor, evidence_json, created_at)
				VALUES (?, ?, 'RECOVERY_CONFIRMED', ?, ?, ?, ?)`,
			args: [haltId, this.mode, String(params.rootCauseNote || "verified_recovery").slice(0, 240), params.operatorId, JSON.stringify(recheck.checks), nowIso],
		});
		await this.recordOperatorAction(params.operatorId, "recovery_confirm", haltId, { halted: true }, { halted: false, rootCauseNote: params.rootCauseNote });
		return this.getHaltState();
	}

	// =========================================================================
	// EXECUTION PREVIEW -> 15-SECOND ONE-TIME PLAN TOKEN
	// =========================================================================

	async createExecutionPlan(params: {
		operatorId: string;
		role?: string;
		planOrigin?: string;
		request: ExecutionPlanRequest;
	}): Promise<ExecutionPlanResponse> {
		const now = this.nowFn();
		if (params.planOrigin === "paper_only") {
			throw new ArbExecError("纸面套利计划禁止提交至隔离执行服务", 422, "paper_plan_not_executable");
		}
		if (this.mode === "off" || this.mode === "paper") {
			throw new ArbExecError(`当前隔离执行模式为 ${this.mode}，禁止生成可执行下单计划`, 403, `mode_disallows_execution:${this.mode}`);
		}
		const halt = await this.getHaltState();
		if (halt.halted) {
			throw new ArbExecError(`隔离执行服务处于熔断冻结态 (${halt.reason})，禁止新增风险计划`, 403, "arb_service_halted");
		}
		if (this.riskLimits.maxNotionalPerLegUsdt <= 0 || this.riskLimits.maxActivePositions <= 0) {
			throw new ArbExecError(`当前环境 (${this.mode}) 风险限额为 0，禁止新增开仓计划`, 403, "zero_risk_cap_configured");
		}
		await this.enforceDailyLossGuard();

		const request = parseExecutionRequest(params.request);
		const longBinding = await getAccountBinding(this.dbHandle.client, this.mode, request.longExchange, now);
		const shortBinding = await getAccountBinding(this.dbHandle.client, this.mode, request.shortExchange, now);
		if (!longBinding || longBinding.admissionStatus !== "ADMITTED") {
			throw new ArbExecError("做多所账户隔离身份未获准入", 403, "long_account_not_admitted");
		}
		if (!shortBinding || shortBinding.admissionStatus !== "ADMITTED") {
			throw new ArbExecError("做空所账户隔离身份未获准入", 403, "short_account_not_admitted");
		}
		if (longBinding.network !== shortBinding.network) {
			throw new ArbExecError("双腿账户网络环境不一致（禁止主网与测试网混配）", 422, "testnet_mainnet_mix_forbidden");
		}

		if (this.requireHealthyPrivateStreams) {
			const lh = this.streamPool.getAccountHealth(longBinding.identityKey);
			const sh = this.streamPool.getAccountHealth(shortBinding.identityKey);
			if (!lh?.healthyForNewRisk) {
				throw new ArbExecError(`做多所私有流未就绪 (${lh?.unhealthyReason ?? "not_registered"})`, 503, "long_private_stream_unhealthy");
			}
			if (!sh?.healthyForNewRisk) {
				throw new ArbExecError(`做空所私有流未就绪 (${sh?.unhealthyReason ?? "not_registered"})`, 503, "short_private_stream_unhealthy");
			}
		}

		const activeCount = await this.countActivePositions(this.dbHandle.client);
		if (activeCount >= this.riskLimits.maxActivePositions) {
			throw new ArbExecError(`活跃套利组合已达上限 (${this.riskLimits.maxActivePositions})`, 409, "max_active_positions_reached");
		}

		const { sizing, observedAt: quoteAt, ruleHash } = await readServerSizing(
			this.serverSizingReader, request, longBinding, shortBinding, "preview", this.riskLimits, this.egressBudget, this.nowFn,
		);
		const alignment = alignCrossExchangeSizing(sizing);
		if (!alignment.feasible || !alignment.longLeg || !alignment.shortLeg || !alignment.worstCase) {
			throw new ArbExecError(
				`执行试算不可行: ${alignment.blockingReasons.join(", ")}`,
				422,
				alignment.blockingReasons[0] || "alignment_infeasible",
			);
		}

		await this.dbHandle.assertWriterEpoch();
		const planToken = `plan_${randomUUID().replace(/-/g, "").slice(0, 18)}`;
		const bindingGenerationHash = sha256Hex({
			longKey: longBinding.identityKey,
			longGen: longBinding.credentialGeneration,
			shortKey: shortBinding.identityKey,
			shortGen: shortBinding.credentialGeneration,
		}).slice(0, 24);
		const expiresAt = now + this.riskLimits.planTtlMs;

		const storedPayload: StoredPlanPayload = {
			request, ruleHash,
			alignment,
			longSpecRuleVersion: sizing.longSpec.ruleVersion,
			shortSpecRuleVersion: sizing.shortSpec.ruleVersion,
			longBindingGen: longBinding.credentialGeneration,
			shortBindingGen: shortBinding.credentialGeneration,
			longAccountKey: longBinding.identityKey,
			shortAccountKey: shortBinding.identityKey,
			longNetwork: longBinding.network,
			shortNetwork: shortBinding.network,
			longBaseStep: alignment.longLeg.baseStep,
			shortBaseStep: alignment.shortLeg.baseStep,
			longMinBaseQty: formatDecimal(mulDec(mulDec(parseDecimal(sizing.longSpec.minQty), parseDecimal(sizing.longSpec.contractSize)), parseDecimal(sizing.longSpec.underlyingScale ?? 1))),
			shortMinBaseQty: formatDecimal(mulDec(mulDec(parseDecimal(sizing.shortSpec.minQty), parseDecimal(sizing.shortSpec.contractSize)), parseDecimal(sizing.shortSpec.underlyingScale ?? 1))),
			longMinNotionalUsdt: String(sizing.longSpec.minNotionalUsdt),
			shortMinNotionalUsdt: String(sizing.shortSpec.minNotionalUsdt),
			longContractSize: alignment.longLeg.contractSize,
			shortContractSize: alignment.shortLeg.contractSize,
			longUnderlyingScale: alignment.longLeg.underlyingScale,
			shortUnderlyingScale: alignment.shortLeg.underlyingScale,
			longQtyStep: alignment.longLeg.qtyStep,
			shortQtyStep: alignment.shortLeg.qtyStep,
		};

		await this.dbHandle.client.execute({
			sql: `INSERT INTO arb_plans (
				plan_token, environment, operator_id, role, binding_generation_hash,
				economic_symbol, long_exchange, short_exchange, plan_payload_json,
				quote_observed_at, created_at, expires_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				planToken,
				this.mode,
				params.operatorId,
				params.role ?? "operator",
				bindingGenerationHash,
				alignment.economicSymbol,
				alignment.longLeg.exchange,
				alignment.shortLeg.exchange,
				JSON.stringify(storedPayload),
				quoteAt,
				now,
				expiresAt,
			],
		});

		return {
			planToken,
			planOrigin: "isolated_exec_only",
			environment: this.mode,
			operatorId: params.operatorId,
			bindingGenerationHash,
			economicSymbol: alignment.economicSymbol,
			longBinding: {
				exchange: longBinding.exchange,
				accountAlias: longBinding.accountAlias,
				identityKey: longBinding.identityKey,
				credentialGeneration: longBinding.credentialGeneration,
			},
			shortBinding: {
				exchange: shortBinding.exchange,
				accountAlias: shortBinding.accountAlias,
				identityKey: shortBinding.identityKey,
				credentialGeneration: shortBinding.credentialGeneration,
			},
			alignment,
			quoteObservedAt: quoteAt,
			createdAt: now,
			expiresAt,
			confirmPhraseRequired: ARB_CONFIRM_PHRASES.open,
		};
	}

	// =========================================================================
	// TRANSACTIONAL IDEMPOTENT OPEN SUBMISSION WITH `SEND_STARTED` CRASH WAL
	// =========================================================================

	async submitOpenPosition(params: {
		operatorId: string;
		idempotencyKey: string;
		planToken: string;
		stepUpToken?: string;
		confirmPhrase?: string;
		autoPrincipalToken?: string;
	}): Promise<{
		accepted: true;
		replayed: boolean;
		operationId: string;
		positionId: string;
		positionStatus: ArbPositionStatus;
		accountingStatus: ArbAccountingStatus;
		longIntentStatus: ArbLegOrderStatus;
		shortIntentStatus: ArbLegOrderStatus;
	}> {
		const now = this.nowFn();
		const idemKey = String(params.idempotencyKey || "").trim();
		if (idemKey.length < 8 || idemKey.length > 128) {
			throw new ArbExecError("必须提供 8–128 字符的 Idempotency-Key", 400, "invalid_idempotency_key");
		}
		if (!params.planToken || params.planToken.startsWith("pp_")) {
			throw new ArbExecError("纸面计划或无效 planToken 禁止提交执行", 422, "paper_plan_not_executable");
		}
		const isAutoPrincipal = Boolean(params.autoPrincipalToken);
		if (isAutoPrincipal && params.stepUpToken) {
			throw new ArbExecError("禁止混用自动主体令牌与人工二次认证令牌", 400, "mixed_auth_principals_forbidden");
		}
		if (isAutoPrincipal && !this.autoPrincipalVerifier) {
			throw new ArbExecError("自动策略主体校验器未启用，拒绝自动开仓", 403, "auto_principal_not_enabled");
		}

		const fingerprint = sha256Hex({
			action: "open",
			operatorId: params.operatorId,
			planToken: params.planToken,
		});

		// Fast-path idempotency check before acquiring write transaction
		const fastOp = await this.findOperationByIdempotency(this.dbHandle.client, params.operatorId, "open", idemKey);
		if (fastOp) {
			return this.buildIdempotentOpenReplay(fastOp, fingerprint);
		}

		if (this.mode === "off" || this.mode === "paper") {
			throw new ArbExecError(`当前模式 ${this.mode} 禁止提交真实委托`, 403, `mode_disallows_execution:${this.mode}`);
		}
		if (!isAutoPrincipal) {
			this.assertConfirmPhrase("open", params.confirmPhrase);
		}
		await this.dbHandle.assertWriterEpoch();

		const halt = await this.getHaltState();
		if (halt.halted) {
			throw new ArbExecError("隔离执行服务已熔断，禁止新增风险开仓", 403, "arb_service_halted");
		}
		// Pre-read plan to run read-only freshness & server-side quote checks BEFORE entering write transaction
		const planPreviewRes = await this.dbHandle.client.execute({
			sql: "SELECT * FROM arb_plans WHERE plan_token = ? AND environment = ?",
			args: [params.planToken, this.mode],
		});
		const planRowPre = planPreviewRes.rows[0];
		if (!planRowPre) {
			throw new ArbExecError("执行计划不存在", 404, "plan_not_found");
		}
		if (String(planRowPre.operator_id) !== params.operatorId) {
			throw new ArbExecError("禁止提交其他操作员创建的执行计划", 403, "plan_operator_mismatch");
		}
		if (isAutoPrincipal && String(planRowPre.role) !== "auto_strategy") {
			throw new ArbExecError("自动主体禁止消费人工角色创建的执行计划", 403, "auto_cannot_consume_operator_plan");
		}
		if (!isAutoPrincipal && String(planRowPre.role) === "auto_strategy") {
			throw new ArbExecError("人工主体禁止消费自动策略计划", 403, "operator_cannot_consume_auto_plan");
		}
		if (planRowPre.consumed_at != null) {
			throw new ArbExecError("一次性执行计划已被消费，禁止不同幂等键重复使用", 409, "plan_already_consumed");
		}
		if (now > Number(planRowPre.expires_at)) {
			throw new ArbExecError("执行计划已超过 15 秒有效期，请重新预览试算", 409, "repreview_required");
		}
		// P0-1: NEVER allow untrusted client latestQuote to bypass quote freshness!
		if (now - Number(planRowPre.quote_observed_at) > this.riskLimits.maxQuoteAgeMs) {
			throw new ArbExecError("计划报价已超过新鲜期，请重新预览试算", 409, "repreview_required");
		}

		const stored = JSON.parse(String(planRowPre.plan_payload_json)) as StoredPlanPayload;
		if (!stored.request || !stored.ruleHash) throw new ArbExecError("旧版计划须重新试算", 409, "repreview_required");
		const longLeg = stored.alignment.longLeg!;
		const shortLeg = stored.alignment.shortLeg!;

		// Optional server-side independent live quote verification (zero client trust)
		if (this.serverQuoteVerifier) {
			const liveQ = await this.serverQuoteVerifier(stored.alignment.economicSymbol, longLeg.exchange, shortLeg.exchange);
			if (![liveQ.observedAt, liveQ.longBestAsk, liveQ.shortBestBid].every(v => Number.isFinite(v) && v > 0) ||
				liveQ.observedAt > this.nowFn() || this.nowFn() - liveQ.observedAt > this.riskLimits.maxQuoteAgeMs) {
				throw new ArbExecError("服务端最新复核报价已过期，请重新试算", 409, "repreview_required");
			}
			if (liveQ.longBestAsk > Number(longLeg.protectiveLimitPrice)) {
				throw new ArbExecError("做多盘口卖一已突破原授权保护限价，请重新试算", 409, "repreview_required");
			}
			if (liveQ.shortBestBid < Number(shortLeg.protectiveLimitPrice)) {
				throw new ArbExecError("做空盘口买一已跌破原授权保护底价，请重新试算", 409, "repreview_required");
			}
		}

		const longBinding = await getAccountBinding(this.dbHandle.client, this.mode, longLeg.exchange, now);
		const shortBinding = await getAccountBinding(this.dbHandle.client, this.mode, shortLeg.exchange, now);
		if (!longBinding || longBinding.admissionStatus !== "ADMITTED" || longBinding.credentialGeneration !== stored.longBindingGen) {
			throw new ArbExecError("做多所账户绑定状态或凭据代次已变化，请重新试算", 409, "repreview_required");
		}
		if (!shortBinding || shortBinding.admissionStatus !== "ADMITTED" || shortBinding.credentialGeneration !== stored.shortBindingGen) {
			throw new ArbExecError("做空所账户绑定状态或凭据代次已变化，请重新试算", 409, "repreview_required");
		}

		if (this.requireHealthyPrivateStreams) {
			const lh = this.streamPool.getAccountHealth(longBinding.identityKey);
			const sh = this.streamPool.getAccountHealth(shortBinding.identityKey);
			if (!lh?.healthyForNewRisk || !sh?.healthyForNewRisk) {
				throw new ArbExecError("双腿私有事件流未全部健康就绪，拒绝开仓", 503, "private_stream_unhealthy");
			}
		}

		if (longBinding.identityKey !== stored.longAccountKey || shortBinding.identityKey !== stored.shortAccountKey ||
			longBinding.network !== stored.longNetwork || shortBinding.network !== stored.shortNetwork) {
			throw new ArbExecError("账户身份已变化，请重新试算", 409, "repreview_required");
		}
		const refreshed = await readServerSizing(this.serverSizingReader, stored.request, longBinding, shortBinding,
			"submit", this.riskLimits, this.egressBudget, this.nowFn);
		verifyPlanAlignment(refreshed, stored);
		// The risk read must follow every asynchronous sizing/quote refresh.
		const dailyLossPre = await this.enforceDailyLossGuard();
		const expiresAt = Math.min(Number(planRowPre.expires_at),
			Number(planRowPre.quote_observed_at) + this.riskLimits.maxQuoteAgeMs, refreshed.observedAt + this.riskLimits.maxQuoteAgeMs);

		// Acquire static-IP egress budget for BOTH legs before entering atomic commit
		const bL = this.egressBudget.tryAcquire(longLeg.exchange, 2, "new_risk");
		if (!bL.allowed) {
			throw new ArbExecError(`做多所出口预算或共享熔断受限: ${bL.reason}`, 429, bL.reason || "egress_budget_blocked");
		}
		const bS = this.egressBudget.tryAcquire(shortLeg.exchange, 2, "new_risk");
		if (!bS.allowed) {
			throw new ArbExecError(`做空所出口预算或共享熔断受限: ${bS.reason}`, 429, bS.reason || "egress_budget_blocked");
		}

		// === ATOMIC WRITE TRANSACTION (P0-4): idempotency + maxActivePositions + plan + stepUp + position + intents ===
		const operationId = `op_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const positionId = `pos_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const activeSlotKey = `${this.mode}:${stored.alignment.economicSymbol}:${stored.longAccountKey}:${stored.shortAccountKey}`;
		const nowIso = new Date(now).toISOString();

		let longIntent!: ArbLegIntentRecord;
		let shortIntent!: ArbLegIntentRecord;
		let txReplayOp: ArbOperationRecord | null = null;

		await this.runSerializedWriteTx(async (tx) => {
			// Re-verify single-writer lease INSIDE write transaction
			await this.assertWriterEpochInTx(tx, this.nowFn());

			// Re-check idempotency INSIDE write transaction (resolves concurrent duplicate retries cleanly!)
			const inTxOp = await this.findOperationByIdempotency(tx, params.operatorId, "open", idemKey);
			if (inTxOp) {
				txReplayOp = inTxOp;
				await tx.rollback();
				return;
			}

			// Re-check maxActivePositions INSIDE write transaction (P0-4: blocks dual-preview bypass!)
			const activeCnt = await this.countActivePositions(tx);
			if (activeCnt >= this.riskLimits.maxActivePositions) {
				throw new ArbExecError(`活跃套利组合已达上限 (${this.riskLimits.maxActivePositions})`, 409, "max_active_positions_reached");
			}

			const checkedAt = this.nowFn();
			if ((await this.haltStateWithExec(tx)).halted) {
				throw new ArbExecError("隔离执行服务已熔断，禁止新增风险开仓", 403, "arb_service_halted");
			}
			if (!Number.isSafeInteger(expiresAt) || checkedAt >= expiresAt) {
				throw new ArbExecError("计划或复核报价已过期，请重新试算", 409, "repreview_required");
			}
			// Consume plan atomically
			const consumeRes = await tx.execute({
				sql: `UPDATE arb_plans
					SET consumed_at = ?, consumed_by_operation_id = ?
					WHERE plan_token = ? AND consumed_at IS NULL AND plan_payload_json = ? AND expires_at > ?`,
				args: [checkedAt, operationId, params.planToken, String(planRowPre.plan_payload_json), checkedAt],
			});
			if (!consumeRes.rowsAffected) {
				throw new ArbExecError("一次性执行计划已被消费", 409, "plan_already_consumed");
			}

			// Consume single-use 60s step-up token OR verify isolated automated principal INSIDE the SAME transaction!
			if (isAutoPrincipal) {
				const longNotional = decimalToNumber(mulDec(parseDecimal(longLeg.baseQty), parseDecimal(longLeg.protectiveLimitPrice)));
				const shortNotional = decimalToNumber(mulDec(parseDecimal(shortLeg.baseQty), parseDecimal(shortLeg.protectiveLimitPrice)));
				await this.autoPrincipalVerifier!(tx, {
					token: params.autoPrincipalToken!,
					principalId: params.operatorId,
					action: "open",
					targetScope: stored.alignment.economicSymbol,
					exchanges: [longLeg.exchange, shortLeg.exchange],
					nowMs: checkedAt,
					proposedNotionalPerLegUsdt: Math.max(longNotional, shortNotional),
					activePositionsCountInTx: activeCnt,
					currentDailyLossUsdt: dailyLossPre,
				});
			} else {
				await this.stepUpAuth.verifyAndConsumeToken(tx, params.stepUpToken || "", {
					operatorId: params.operatorId,
					action: "open",
					targetScope: stored.alignment.economicSymbol,
				});
			}

			// Reserve active slot
			try {
				await tx.execute({
					sql: `INSERT INTO arb_positions (
						position_id, environment, economic_symbol, long_exchange, short_exchange,
						long_account_key, short_account_key, long_contract_id, short_contract_id,
						version, position_status, accounting_status, target_base_qty,
						long_confirmed_base_qty, short_confirmed_base_qty,
						worst_reserved_notional_usdt, long_worst_inflight_base_qty, short_worst_inflight_base_qty,
						realized_fee_usdt, realized_funding_usdt, dust_residual_base_qty,
						plan_token, active_slot_key, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'RESERVED', 'ACTIVE', ?, '0', '0', ?, ?, ?, 0, 0, '0', ?, ?, ?, ?)`,
					args: [
						positionId,
						this.mode,
						stored.alignment.economicSymbol,
						longLeg.exchange,
						shortLeg.exchange,
						stored.longAccountKey,
						stored.shortAccountKey,
						longLeg.contractId,
						shortLeg.contractId,
						stored.alignment.worstCase!.hedgedBaseQty,
						stored.alignment.worstCase!.worstInFlightCombinedNotionalUsdt,
						longLeg.baseQty,
						shortLeg.baseQty,
						params.planToken,
						activeSlotKey,
						nowIso,
						nowIso,
					],
				});
			} catch (err) {
				throw new ArbExecError(
					`同一标的与账户域已存在活跃或在途套利组合，拒绝并发穿透 (${err instanceof Error ? err.message : "slot_busy"})`,
					409,
					"active_slot_conflict",
				);
			}

			await tx.execute({
				sql: `INSERT INTO arb_operations (
					operation_id, environment, operator_id, action, idempotency_key,
					request_fingerprint, plan_token, position_id, status, result_json, created_at, updated_at
				) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, 'ACCEPTED', NULL, ?, ?)`,
				args: [operationId, this.mode, params.operatorId, idemKey, fingerprint, params.planToken, positionId, nowIso, nowIso],
			});

			longIntent = await this.createLegIntent(tx, {
				operationId,
				positionId,
				legRole: "long",
				intentAction: "open",
				exchange: longLeg.exchange,
				network: stored.longNetwork,
				accountIdentityKey: stored.longAccountKey,
				credentialGeneration: stored.longBindingGen,
				contractId: longLeg.contractId,
				side: "BUY",
				positionSide: "LONG",
				protectiveLimitPrice: longLeg.protectiveLimitPrice,
				requestedNativeQty: longLeg.nativeQty,
				requestedBaseQty: longLeg.baseQty,
				economicSymbol: stored.alignment.economicSymbol,
			});
			shortIntent = await this.createLegIntent(tx, {
				operationId,
				positionId,
				legRole: "short",
				intentAction: "open",
				exchange: shortLeg.exchange,
				network: stored.shortNetwork,
				accountIdentityKey: stored.shortAccountKey,
				credentialGeneration: stored.shortBindingGen,
				contractId: shortLeg.contractId,
				side: "SELL",
				positionSide: "SHORT",
				protectiveLimitPrice: shortLeg.protectiveLimitPrice,
				requestedNativeQty: shortLeg.nativeQty,
				requestedBaseQty: shortLeg.baseQty,
				economicSymbol: stored.alignment.economicSymbol,
			});

			await tx.execute({
				sql: "UPDATE arb_positions SET version = version + 1, position_status = 'OPENING', updated_at = ? WHERE position_id = ?",
				args: [nowIso, positionId],
			});
		});

		if (txReplayOp) {
			return this.buildIdempotentOpenReplay(txReplayOp, fingerprint);
		}

		// Execute each leg with strict `SEND_STARTED` crash WAL written BEFORE network call!
		let longStatus = await this.dispatchLegIntent(longIntent, { expiresAt });
		if (this.faultHooks.crashAfterFirstLegSubmit) {
			throw new ArbExecError("simulated_crash_after_first_leg_submit", 503, "process_crash_simulated");
		}
		const first = await this.resolveFirstLeg(longIntent, expiresAt);
		longStatus = first.status;
		const hedge = await this.prepareHedge(first, stored, expiresAt);
		const shortStatus = hedge
			? await this.dispatchLegIntent({
				...shortIntent, requestedBaseQty: hedge.base, requestedNativeQty: hedge.native,
			}, { expiresAt: hedge.expiresAt, confirmedLong: first.filledBaseQty })
			: await this.cancelUnsent(shortIntent, "hedge_not_authorized");

		const projected = await this.recomputePositionFromIntents(positionId, stored.alignment.worstCase!.conservativeRefPrice);

		const opFinalStatus = projected.positionStatus === "RECONCILING_UNKNOWN" ? "RECONCILING_UNKNOWN" : "COMPLETED";
		await this.dbHandle.client.execute({
			sql: `UPDATE arb_operations SET status = ?, result_json = ?, updated_at = ? WHERE operation_id = ?`,
			args: [
				opFinalStatus,
				JSON.stringify({
					positionId,
					positionStatus: projected.positionStatus,
					accountingStatus: projected.accountingStatus,
					longIntentStatus: longStatus,
					shortIntentStatus: shortStatus,
				}),
				new Date(this.nowFn()).toISOString(),
				operationId,
			],
		});

		await this.recordOperatorAction(params.operatorId, "open", positionId, { status: "RESERVED" }, {
			operationId,
			positionStatus: projected.positionStatus,
			longIntentStatus: longStatus,
			shortIntentStatus: shortStatus,
		});

		return {
			accepted: true,
			replayed: false,
			operationId,
			positionId,
			positionStatus: projected.positionStatus,
			accountingStatus: projected.accountingStatus,
			longIntentStatus: longStatus,
			shortIntentStatus: shortStatus,
		};
	}

	private async buildIdempotentOpenReplay(existingOp: ArbOperationRecord, fingerprint: string) {
		if (existingOp.requestFingerprint !== fingerprint) {
			throw new ArbExecError("Idempotency-Key 已用于不同参数请求，禁止复用", 409, "idempotency_key_conflict");
		}
		const pos = existingOp.positionId ? await this.getPosition(existingOp.positionId) : null;
		const intents = existingOp.positionId ? await this.listIntentsByPosition(existingOp.positionId) : [];
		const li = intents.find((i) => i.legRole === "long" && i.operationId === existingOp.operationId);
		const si = intents.find((i) => i.legRole === "short" && i.operationId === existingOp.operationId);
		return {
			accepted: true as const,
			replayed: true,
			operationId: existingOp.operationId,
			positionId: existingOp.positionId ?? "",
			positionStatus: pos?.positionStatus ?? "RECONCILING_UNKNOWN",
			accountingStatus: pos?.accountingStatus ?? "ACTIVE",
			longIntentStatus: li?.status ?? "UNKNOWN_OUTCOME",
			shortIntentStatus: si?.status ?? "UNKNOWN_OUTCOME",
		};
	}

	// =========================================================================
	// EXCESS-LEG-ONLY REDUCE & FULL CLOSE (PURE BIGINT SIZING + IN-FLIGHT DEDUCT)
	// =========================================================================

	async submitReduceExcessLeg(params: {
		operatorId: string;
		idempotencyKey: string;
		positionId: string;
		stepUpToken?: string;
		confirmPhrase?: string;
		autoPrincipalToken?: string;
		protectiveLimitPrice: string;
	}): Promise<{
		accepted: true;
		replayed: boolean;
		operationId: string;
		action: string;
		targetLeg: "long" | "short" | null;
		reduceBaseQty: string;
		positionStatus: ArbPositionStatus;
	}> {
		const idemKey = String(params.idempotencyKey || "").trim();
		if (idemKey.length < 8 || idemKey.length > 128) {
			throw new ArbExecError("必须提供 8–128 字符的 Idempotency-Key", 400, "invalid_idempotency_key");
		}
		const isAutoPrincipal = Boolean(params.autoPrincipalToken);
		if (isAutoPrincipal && params.stepUpToken) {
			throw new ArbExecError("禁止混用自动主体令牌与人工二次认证令牌", 400, "mixed_auth_principals_forbidden");
		}
		if (isAutoPrincipal && !this.autoPrincipalVerifier) {
			throw new ArbExecError("自动策略主体校验器未启用，拒绝自动减险", 403, "auto_principal_not_enabled");
		}
		const cleanLimitPrice = assertPositiveDecimalPrice(params.protectiveLimitPrice, "protectiveLimitPrice");
		const fingerprint = sha256Hex({
			action: "reduce",
			operatorId: params.operatorId,
			positionId: params.positionId,
			protectiveLimitPrice: cleanLimitPrice,
		});
		const existingOp = await this.findOperationByIdempotency(this.dbHandle.client, params.operatorId, "reduce", idemKey);
		if (existingOp) {
			if (existingOp.requestFingerprint !== fingerprint) {
				throw new ArbExecError("Idempotency-Key 已用于不同减险参数", 409, "idempotency_key_conflict");
			}
			const r = (existingOp.resultJson ?? {}) as Record<string, unknown>;
			return {
				accepted: true,
				replayed: true,
				operationId: existingOp.operationId,
				action: String(r.action ?? "reduce_excess_leg"),
				targetLeg: (r.targetLeg as "long" | "short" | null) ?? null,
				reduceBaseQty: String(r.reduceBaseQty ?? "0"),
				positionStatus: (r.positionStatus as ArbPositionStatus) ?? "REDUCING",
			};
		}

		if (this.mode === "off" || this.mode === "paper") {
			throw new ArbExecError(`当前模式 ${this.mode} 禁止提交减险委托`, 403, `mode_disallows_execution:${this.mode}`);
		}
		if (!isAutoPrincipal) {
			this.assertConfirmPhrase("reduce", params.confirmPhrase);
		}

		const operationId = `op_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const pendingStatuses = new Set<ArbLegOrderStatus>(["INTENT_CREATED", "SEND_STARTED", "ACKED", "PARTIALLY_FILLED", "CANCEL_PENDING", "UNKNOWN_OUTCOME"]);

		// P0-R2-1: Execute lease check, idempotency check, position/intents read, remediation calc,
		// step-up consume, and intent insertion inside ONE serialized atomic write transaction (ZERO TOCTOU!)
		const txOutcome = await this.runSerializedWriteTx(async (tx) => {
			const now = this.nowFn();
			const nowIso = new Date(now).toISOString();
			await this.assertWriterEpochInTx(tx, now);

			const inTxOp = await this.findOperationByIdempotency(tx, params.operatorId, "reduce", idemKey);
			if (inTxOp) {
				await tx.rollback();
				return { kind: "replay" as const, op: inTxOp };
			}

			const pos = await this.getPositionWithExec(tx, params.positionId);
			if (!pos) throw new ArbExecError("套利组合不存在", 404, "position_not_found");
			if (pos.positionStatus === "CLOSED_RECONCILED" || pos.positionStatus === "CANCELLED_VERIFIED") {
				throw new ArbExecError(`套利组合已处于终态 (${pos.positionStatus})，禁止再发起减险`, 409, "position_already_terminal");
			}

			const planStored = await this.loadPlanPayloadWithExec(tx, pos.planToken);
			const intents = await this.listIntentsByPositionWithExec(tx, pos.positionId);

			const hasUnknownOpen = intents.some((i) => i.intentAction === "open" && pendingStatuses.has(i.status));
			const zero = parseDecimal(0);
			let longInFlightReduce = zero;
			let shortInFlightReduce = zero;
			for (const i of intents) {
				if ((i.intentAction === "reduce" || i.intentAction === "close") && pendingStatuses.has(i.status)) {
					const rem = maxDec(zero, subDec(parseDecimal(i.requestedBaseQty), parseDecimal(i.filledBaseQty)));
					if (i.legRole === "long") longInFlightReduce = addDec(longInFlightReduce, rem);
					else shortInFlightReduce = addDec(shortInFlightReduce, rem);
				}
			}

			const remediation = planExcessLegRemediation({
				longExchange: pos.longExchange,
				shortExchange: pos.shortExchange,
				longConfirmedBaseQty: pos.longConfirmedBaseQty,
				shortConfirmedBaseQty: pos.shortConfirmedBaseQty,
				longInFlightReduceBaseQty: formatDecimal(longInFlightReduce),
				shortInFlightReduceBaseQty: formatDecimal(shortInFlightReduce),
				hasUnknownRiskIncreasingOrder: hasUnknownOpen,
				longBaseStep: planStored.longBaseStep,
				longMinBaseQty: planStored.longMinBaseQty,
				shortBaseStep: planStored.shortBaseStep,
				shortMinBaseQty: planStored.shortMinBaseQty,
				longMinNotionalUsdt: planStored.longMinNotionalUsdt,
				shortMinNotionalUsdt: planStored.shortMinNotionalUsdt,
				referencePrice: cleanLimitPrice,
			});

			let targetExchange: ArbVenue | null = null;
			let alignedNativeQty = "0";
			let alignedBaseQty = "0";
			if (remediation.action === "reduce_excess_leg" && remediation.targetLeg) {
				const isLongTarget = remediation.targetLeg === "long";
				targetExchange = isLongTarget ? pos.longExchange : pos.shortExchange;
				const baseStepDec = parseDecimal(isLongTarget ? planStored.longBaseStep : planStored.shortBaseStep);
				const qtyStepDec = parseDecimal(isLongTarget ? planStored.longQtyStep : planStored.shortQtyStep);
				const steps = divDecFloorInt(parseDecimal(remediation.reduceBaseQty), baseStepDec);
				alignedNativeQty = formatDecimal(mulDecInt(qtyStepDec, steps));
				alignedBaseQty = formatDecimal(mulDecInt(baseStepDec, steps));
			}

			const willSubmitOrder = Boolean(
				remediation.action === "reduce_excess_leg"
				&& remediation.targetLeg
				&& targetExchange
				&& parseDecimal(alignedBaseQty).value > 0n,
			);
			if (willSubmitOrder && targetExchange) {
				const bCheck = this.egressBudget.tryAcquire(targetExchange, 2, "de_risk_or_reconcile");
				if (!bCheck.allowed) {
					throw new ArbExecError(`减险出口配额暂满: ${bCheck.reason}`, 429, bCheck.reason || "de_risk_budget_full");
				}
			}

			if (isAutoPrincipal) {
				await this.autoPrincipalVerifier!(tx, {
					token: params.autoPrincipalToken!,
					principalId: params.operatorId,
					action: "reduce",
					targetScope: pos.economicSymbol,
					exchanges: [pos.longExchange, pos.shortExchange],
					nowMs: now,
				});
			} else {
				await this.stepUpAuth.verifyAndConsumeToken(tx, params.stepUpToken || "", {
					operatorId: params.operatorId,
					action: "reduce",
					targetScope: params.positionId,
				});
			}

			await tx.execute({
				sql: `INSERT INTO arb_operations (
					operation_id, environment, operator_id, action, idempotency_key,
					request_fingerprint, plan_token, position_id, status, result_json, created_at, updated_at
				) VALUES (?, ?, ?, 'reduce', ?, ?, ?, ?, 'ACCEPTED', NULL, ?, ?)`,
				args: [operationId, this.mode, params.operatorId, idemKey, fingerprint, pos.planToken, pos.positionId, nowIso, nowIso],
			});

			if (remediation.action === "dust_below_min_qty") {
				await tx.execute({
					sql: `UPDATE arb_positions SET dust_residual_base_qty = ?, updated_at = ? WHERE position_id = ?`,
					args: [remediation.remainingImbalanceBaseQty, nowIso, pos.positionId],
				});
			}

			let reduceIntent: ArbLegIntentRecord | null = null;
			if (willSubmitOrder && remediation.targetLeg && targetExchange) {
				const isLongTarget = remediation.targetLeg === "long";
				await tx.execute({
					sql: "UPDATE arb_positions SET version = version + 1, position_status = 'REDUCING', updated_at = ? WHERE position_id = ?",
					args: [nowIso, pos.positionId],
				});
				reduceIntent = await this.createLegIntent(tx, {
					operationId,
					positionId: pos.positionId,
					legRole: remediation.targetLeg,
					intentAction: "reduce",
					exchange: targetExchange,
					network: isLongTarget ? planStored.longNetwork : planStored.shortNetwork,
					accountIdentityKey: isLongTarget ? pos.longAccountKey : pos.shortAccountKey,
					credentialGeneration: isLongTarget ? planStored.longBindingGen : planStored.shortBindingGen,
					contractId: isLongTarget ? pos.longContractId : pos.shortContractId,
					side: isLongTarget ? "SELL" : "BUY",
					positionSide: isLongTarget ? "LONG" : "SHORT",
					protectiveLimitPrice: cleanLimitPrice,
					requestedNativeQty: alignedNativeQty,
					requestedBaseQty: alignedBaseQty,
					economicSymbol: pos.economicSymbol,
				});
			} else {
				const resPayload = {
					action: remediation.action,
					targetLeg: remediation.targetLeg,
					reduceBaseQty: "0",
					remainingImbalanceBaseQty: remediation.remainingImbalanceBaseQty,
					reason: remediation.reason,
					positionStatus: pos.positionStatus,
				};
				await tx.execute({
					sql: `UPDATE arb_operations SET status = 'COMPLETED', result_json = ?, updated_at = ? WHERE operation_id = ?`,
					args: [JSON.stringify(resPayload), nowIso, operationId],
				});
			}

			return { kind: "created" as const, pos, remediation, alignedBaseQty, reduceIntent };
		});

		if (txOutcome.kind === "replay") {
			if (txOutcome.op.requestFingerprint !== fingerprint) {
				throw new ArbExecError("Idempotency-Key 已用于不同减险参数", 409, "idempotency_key_conflict");
			}
			const r = (txOutcome.op.resultJson ?? {}) as Record<string, unknown>;
			return {
				accepted: true,
				replayed: true,
				operationId: txOutcome.op.operationId,
				action: String(r.action ?? "reduce_excess_leg"),
				targetLeg: (r.targetLeg as "long" | "short" | null) ?? null,
				reduceBaseQty: String(r.reduceBaseQty ?? "0"),
				positionStatus: (r.positionStatus as ArbPositionStatus) ?? "REDUCING",
			};
		}

		const { pos, remediation, alignedBaseQty, reduceIntent } = txOutcome;
		if (!reduceIntent) {
			return {
				accepted: true,
				replayed: false,
				operationId,
				action: remediation.action,
				targetLeg: remediation.targetLeg,
				reduceBaseQty: "0",
				positionStatus: pos.positionStatus,
			};
		}

		await this.dispatchLegIntent(reduceIntent);
		const projected = await this.recomputePositionFromIntents(pos.positionId, cleanLimitPrice);
		const resPayload = {
			action: remediation.action,
			targetLeg: remediation.targetLeg,
			reduceBaseQty: alignedBaseQty,
			positionStatus: projected.positionStatus,
		};
		await this.dbHandle.client.execute({
			sql: `UPDATE arb_operations SET status = ?, result_json = ?, updated_at = ? WHERE operation_id = ?`,
			args: [
				projected.positionStatus === "RECONCILING_UNKNOWN" ? "RECONCILING_UNKNOWN" : "COMPLETED",
				JSON.stringify(resPayload),
				new Date(this.nowFn()).toISOString(),
				operationId,
			],
		});
		await this.recordOperatorAction(params.operatorId, "reduce", pos.positionId, { status: pos.positionStatus }, resPayload);
		return {
			accepted: true,
			replayed: false,
			operationId,
			action: remediation.action,
			targetLeg: remediation.targetLeg,
			reduceBaseQty: alignedBaseQty,
			positionStatus: projected.positionStatus,
		};
	}

	async submitClosePosition(params: {
		operatorId: string;
		idempotencyKey: string;
		positionId: string;
		stepUpToken?: string;
		confirmPhrase?: string;
		autoPrincipalToken?: string;
		longCloseLimitPrice: string;
		shortCloseLimitPrice: string;
	}): Promise<{
		accepted: true;
		replayed: boolean;
		operationId: string;
		positionStatus: ArbPositionStatus;
		accountingStatus: ArbAccountingStatus;
	}> {
		const idemKey = String(params.idempotencyKey || "").trim();
		if (idemKey.length < 8 || idemKey.length > 128) {
			throw new ArbExecError("必须提供 8–128 字符的 Idempotency-Key", 400, "invalid_idempotency_key");
		}
		const isAutoPrincipal = Boolean(params.autoPrincipalToken);
		if (isAutoPrincipal && params.stepUpToken) {
			throw new ArbExecError("禁止混用自动主体令牌与人工二次认证令牌", 400, "mixed_auth_principals_forbidden");
		}
		if (isAutoPrincipal && !this.autoPrincipalVerifier) {
			throw new ArbExecError("自动策略主体校验器未启用，拒绝自动平仓", 403, "auto_principal_not_enabled");
		}
		const cleanLongPx = assertPositiveDecimalPrice(params.longCloseLimitPrice, "longCloseLimitPrice");
		const cleanShortPx = assertPositiveDecimalPrice(params.shortCloseLimitPrice, "shortCloseLimitPrice");

		const fingerprint = sha256Hex({
			action: "close",
			operatorId: params.operatorId,
			positionId: params.positionId,
			longCloseLimitPrice: cleanLongPx,
			shortCloseLimitPrice: cleanShortPx,
		});
		const existingOp = await this.findOperationByIdempotency(this.dbHandle.client, params.operatorId, "close", idemKey);
		if (existingOp) {
			if (existingOp.requestFingerprint !== fingerprint) {
				throw new ArbExecError("Idempotency-Key 已用于不同平仓参数", 409, "idempotency_key_conflict");
			}
			const pos = await this.getPosition(params.positionId);
			return {
				accepted: true,
				replayed: true,
				operationId: existingOp.operationId,
				positionStatus: pos?.positionStatus ?? "CLOSING",
				accountingStatus: pos?.accountingStatus ?? "ACTIVE",
			};
		}

		if (this.mode === "off" || this.mode === "paper") {
			throw new ArbExecError(`当前模式 ${this.mode} 禁止提交平仓委托`, 403, `mode_disallows_execution:${this.mode}`);
		}
		if (!isAutoPrincipal) {
			this.assertConfirmPhrase("close", params.confirmPhrase);
		}

		const operationId = `op_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const pendingStatuses = new Set<ArbLegOrderStatus>(["INTENT_CREATED", "SEND_STARTED", "ACKED", "PARTIALLY_FILLED", "CANCEL_PENDING", "UNKNOWN_OUTCOME"]);

		// P0-R2-1: Atomic serialized write tx covering lease, idempotency, terminal-state guard,
		// in-flight open/close/reduce checks, BigInt sizing, egress check, step-up consume & intent creation!
		const txOutcome = await this.runSerializedWriteTx(async (tx) => {
			const now = this.nowFn();
			const nowIso = new Date(now).toISOString();
			await this.assertWriterEpochInTx(tx, now);

			const inTxOp = await this.findOperationByIdempotency(tx, params.operatorId, "close", idemKey);
			if (inTxOp) {
				await tx.rollback();
				return { kind: "replay" as const, op: inTxOp };
			}

			const pos = await this.getPositionWithExec(tx, params.positionId);
			if (!pos) throw new ArbExecError("套利组合不存在", 404, "position_not_found");
			if (pos.positionStatus === "CLOSED_RECONCILED" || pos.positionStatus === "CANCELLED_VERIFIED") {
				throw new ArbExecError(`套利组合已处于终态 (${pos.positionStatus})，禁止重复平仓或回退终态`, 409, "position_already_terminal");
			}

			const intents = await this.listIntentsByPositionWithExec(tx, pos.positionId);
			const hasInFlightOpenOrClose = intents.some(
				(i) => (i.intentAction === "open" || i.intentAction === "close") && pendingStatuses.has(i.status),
			);
			if (hasInFlightOpenOrClose) {
				throw new ArbExecError(
					"该组合仍存在未终结的在途开仓或平仓委托，请先执行查证对账，禁止盲目重复平仓",
					409,
					"close_blocked_by_inflight_orders",
				);
			}

			// Subtract any in-flight reduce remaining quantities so close never double-sends
			const zero = parseDecimal(0);
			let longInFlightReduce = zero;
			let shortInFlightReduce = zero;
			for (const i of intents) {
				if (i.intentAction === "reduce" && pendingStatuses.has(i.status)) {
					const rem = maxDec(zero, subDec(parseDecimal(i.requestedBaseQty), parseDecimal(i.filledBaseQty)));
					if (i.legRole === "long") longInFlightReduce = addDec(longInFlightReduce, rem);
					else shortInFlightReduce = addDec(shortInFlightReduce, rem);
				}
			}

			const planStored = await this.loadPlanPayloadWithExec(tx, pos.planToken);
			const qL = maxDec(zero, subDec(parseDecimal(pos.longConfirmedBaseQty), longInFlightReduce));
			const qS = maxDec(zero, subDec(parseDecimal(pos.shortConfirmedBaseQty), shortInFlightReduce));

			// Pure BigInt step-alignment for both legs (P0-6)
			const stepsL = divDecFloorInt(qL, parseDecimal(planStored.longBaseStep));
			const baseCloseL = stepsL > 0n ? mulDecInt(parseDecimal(planStored.longBaseStep), stepsL) : zero;
			const canCloseL = baseCloseL.value > 0n && cmpDec(baseCloseL, parseDecimal(planStored.longMinBaseQty)) >= 0;
			const nativeCloseL = canCloseL ? formatDecimal(mulDecInt(parseDecimal(planStored.longQtyStep), stepsL)) : "0";

			const stepsS = divDecFloorInt(qS, parseDecimal(planStored.shortBaseStep));
			const baseCloseS = stepsS > 0n ? mulDecInt(parseDecimal(planStored.shortBaseStep), stepsS) : zero;
			const canCloseS = baseCloseS.value > 0n && cmpDec(baseCloseS, parseDecimal(planStored.shortMinBaseQty)) >= 0;
			const nativeCloseS = canCloseS ? formatDecimal(mulDecInt(parseDecimal(planStored.shortQtyStep), stepsS)) : "0";

			if (!canCloseL && !canCloseS) {
				throw new ArbExecError(
					"当前组合扣除在途委托后无可平仓数量（或仅剩低于最小下单量的残余），无需重复平仓",
					409,
					"nothing_closable_on_position",
				);
			}

			// Gate egress budget ONLY for legs that will actually dispatch orders, BEFORE consuming step-up token!
			if (canCloseL) {
				const bL = this.egressBudget.tryAcquire(pos.longExchange, 2, "de_risk_or_reconcile");
				if (!bL.allowed) throw new ArbExecError(`做多所平仓出口配额暂满: ${bL.reason}`, 429, bL.reason || "de_risk_budget_full");
			}
			if (canCloseS) {
				const bS = this.egressBudget.tryAcquire(pos.shortExchange, 2, "de_risk_or_reconcile");
				if (!bS.allowed) throw new ArbExecError(`做空所平仓出口配额暂满: ${bS.reason}`, 429, bS.reason || "de_risk_budget_full");
			}

			if (isAutoPrincipal) {
				await this.autoPrincipalVerifier!(tx, {
					token: params.autoPrincipalToken!,
					principalId: params.operatorId,
					action: "close",
					targetScope: pos.economicSymbol,
					exchanges: [pos.longExchange, pos.shortExchange],
					nowMs: now,
				});
			} else {
				await this.stepUpAuth.verifyAndConsumeToken(tx, params.stepUpToken || "", {
					operatorId: params.operatorId,
					action: "close",
					targetScope: params.positionId,
				});
			}

			await tx.execute({
				sql: `INSERT INTO arb_operations (
					operation_id, environment, operator_id, action, idempotency_key,
					request_fingerprint, plan_token, position_id, status, result_json, created_at, updated_at
				) VALUES (?, ?, ?, 'close', ?, ?, ?, ?, 'ACCEPTED', NULL, ?, ?)`,
				args: [operationId, this.mode, params.operatorId, idemKey, fingerprint, pos.planToken, pos.positionId, nowIso, nowIso],
			});

			await tx.execute({
				sql: "UPDATE arb_positions SET version = version + 1, position_status = 'CLOSING', updated_at = ? WHERE position_id = ?",
				args: [nowIso, pos.positionId],
			});

			let longCloseIntent: ArbLegIntentRecord | null = null;
			let shortCloseIntent: ArbLegIntentRecord | null = null;
			if (canCloseL) {
				longCloseIntent = await this.createLegIntent(tx, {
					operationId,
					positionId: pos.positionId,
					legRole: "long",
					intentAction: "close",
					exchange: pos.longExchange,
					network: planStored.longNetwork,
					accountIdentityKey: pos.longAccountKey,
					credentialGeneration: planStored.longBindingGen,
					contractId: pos.longContractId,
					side: "SELL",
					positionSide: "LONG",
					protectiveLimitPrice: cleanLongPx,
					requestedNativeQty: nativeCloseL,
					requestedBaseQty: formatDecimal(baseCloseL),
					economicSymbol: pos.economicSymbol,
				});
			}
			if (canCloseS) {
				shortCloseIntent = await this.createLegIntent(tx, {
					operationId,
					positionId: pos.positionId,
					legRole: "short",
					intentAction: "close",
					exchange: pos.shortExchange,
					network: planStored.shortNetwork,
					accountIdentityKey: pos.shortAccountKey,
					credentialGeneration: planStored.shortBindingGen,
					contractId: pos.shortContractId,
					side: "BUY",
					positionSide: "SHORT",
					protectiveLimitPrice: cleanShortPx,
					requestedNativeQty: nativeCloseS,
					requestedBaseQty: formatDecimal(baseCloseS),
					economicSymbol: pos.economicSymbol,
				});
			}
			return { kind: "created" as const, pos, longCloseIntent, shortCloseIntent };
		});

		if (txOutcome.kind === "replay") {
			if (txOutcome.op.requestFingerprint !== fingerprint) {
				throw new ArbExecError("Idempotency-Key 已用于不同平仓参数", 409, "idempotency_key_conflict");
			}
			const pos = await this.getPosition(params.positionId);
			return {
				accepted: true,
				replayed: true,
				operationId: txOutcome.op.operationId,
				positionStatus: pos?.positionStatus ?? "CLOSING",
				accountingStatus: pos?.accountingStatus ?? "ACTIVE",
			};
		}

		const { pos, longCloseIntent, shortCloseIntent } = txOutcome;
		if (longCloseIntent) await this.dispatchLegIntent(longCloseIntent);
		if (shortCloseIntent) await this.dispatchLegIntent(shortCloseIntent);

		const projected = await this.recomputePositionFromIntents(pos.positionId, cleanLongPx);
		await this.dbHandle.client.execute({
			sql: `UPDATE arb_operations SET status = ?, result_json = ?, updated_at = ? WHERE operation_id = ?`,
			args: [
				projected.positionStatus === "RECONCILING_UNKNOWN" ? "RECONCILING_UNKNOWN" : "COMPLETED",
				JSON.stringify({ positionStatus: projected.positionStatus, accountingStatus: projected.accountingStatus }),
				new Date(this.nowFn()).toISOString(),
				operationId,
			],
		});
		await this.recordOperatorAction(params.operatorId, "close", pos.positionId, { status: pos.positionStatus }, {
			positionStatus: projected.positionStatus,
			accountingStatus: projected.accountingStatus,
		});
		return {
			accepted: true,
			replayed: false,
			operationId,
			positionStatus: projected.positionStatus,
			accountingStatus: projected.accountingStatus,
		};
	}

	// =========================================================================
	// CRASH RECOVERY & FULL RECONCILIATION (P0-5, P0-7, P0-8, P1-5 HARDENED)
	// =========================================================================

	async recoverOnStartup(): Promise<{ reconciledPositions: string[]; stillUnknown: string[] }> {
		await this.dbHandle.assertWriterEpoch();
		const res = await this.dbHandle.client.execute({
			sql: `SELECT position_id FROM arb_positions
				WHERE environment = ? AND position_status IN ('RESERVED','OPENING','RECONCILING_UNKNOWN','REDUCING','CLOSING','FLAT_PENDING_ACCOUNTING')`,
			args: [this.mode],
		});
		const reconciledPositions: string[] = [];
		const stillUnknown: string[] = [];

		for (const row of res.rows) {
			const pid = String(row.position_id);
			const updated = await this.reconcilePosition(pid, { cancelUnsentIntentsOnRecovery: true });
			reconciledPositions.push(pid);
			if (updated.positionStatus === "RECONCILING_UNKNOWN") {
				stillUnknown.push(pid);
			}
		}
		return { reconciledPositions, stillUnknown };
	}

	private verifiedOrderStatus(intent: ArbLegIntentRecord, status: ArbLegOrderStatus, reported: string | undefined, total: string): ArbLegOrderStatus {
		if (intent.intentAction !== "open" || !["FILLED", "CANCELLED_VERIFIED", "REJECTED_EXPLICIT"].includes(status)) return status;
		const executed = parseDecimal(total);
		if (executed.value < 0n || cmpDec(executed, parseDecimal(intent.requestedBaseQty)) > 0 ||
			(status === "FILLED" && executed.value === 0n) ||
			(status === "REJECTED_EXPLICIT" && executed.value !== 0n) ||
			(reported == null && status !== "REJECTED_EXPLICIT") ||
			(reported != null && cmpDec(executed, parseDecimal(reported)) !== 0) ||
			cmpDec(executed, parseDecimal(intent.filledBaseQty)) < 0) return "UNKNOWN_OUTCOME";
		return status;
	}

	private async queryLeg(intent: ArbLegIntentRecord, timeoutMs = 5_000) {
		const positionId = intent.positionId;
		// P0-8: Gate every queryOrder through isolated egress budget slice
		const qb = this.egressBudget.tryAcquire(intent.exchange, 1, "de_risk_or_reconcile");
		if (!qb.allowed) {
			throw new ArbExecError(`对账查单出口配额受限: ${qb.reason}`, 429, qb.reason || "reconcile_budget_full");
		}
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let q: TransportOrderQueryResult;
		try {
			q = await Promise.race([
				this.transport.queryOrder({
					exchange: intent.exchange, network: intent.network, accountKey: intent.accountIdentityKey,
					contractId: intent.contractId, clientOrderId: intent.clientOrderId,
					exchangeOrderId: intent.exchangeOrderId, signal: controller.signal,
				}),
				new Promise<TransportOrderQueryResult>(resolve => {
					timer = setTimeout(() => {
						controller.abort();
						resolve({ kind: "ERROR", errorCode: "query_timeout" });
					}, timeoutMs);
				}),
			]);
			if (q.kind === "FOUND" && (
				(q.exchangeOrderId != null && (!validId(q.exchangeOrderId) ||
					(intent.exchangeOrderId != null && q.exchangeOrderId !== intent.exchangeOrderId))) ||
				(q.filledBaseQty != null && parseDecimal(q.filledBaseQty).value < 0n) ||
				(q.fills?.length && !validId(q.exchangeOrderId ?? intent.exchangeOrderId))
			)) q = { kind: "ERROR", errorCode: "invalid_query_evidence" };
		} catch {
			q = { kind: "ERROR", errorCode: "query_error" };
		} finally {
			clearTimeout(timer);
		}

		if (q.kind === "NOT_FOUND") {
			// NOT_FOUND !== REJECTED: stay UNKNOWN_OUTCOME and retain worst-case reservation!
			await this.appendOrderEvent(this.dbHandle.client, intent, "QUERY_NOT_FOUND_KEEP_UNKNOWN", {
				note: "single_not_found_does_not_prove_zero_fill",
			});
			await this.updateLegIntentStatus(this.dbHandle.client, intent.intentId, "UNKNOWN_OUTCOME", {
				lastErrorCode: "not_found_does_not_prove_zero_fill",
			});
		} else if (q.kind === "ERROR") {
			await this.appendOrderEvent(this.dbHandle.client, intent, "QUERY_ERROR_KEEP_UNKNOWN", { errorCode: q.errorCode ?? "query_error" });
			await this.updateLegIntentStatus(this.dbHandle.client, intent.intentId, "UNKNOWN_OUTCOME", {
				lastErrorCode: q.errorCode ?? "query_error",
			});
		} else if (q.kind === "FOUND") {
			let anyConflict = false;
			if (q.fills && q.fills.length > 0) {
				for (const f of q.fills) {
					const ing = await this.ingestFillImmutable({
						network: intent.network,
						exchange: intent.exchange,
						accountKey: intent.accountIdentityKey,
						contractId: intent.contractId,
						exchangeFillId: f.exchangeFillId,
						exchangeOrderId: q.exchangeOrderId ? String(q.exchangeOrderId) : intent.exchangeOrderId,
						clientOrderId: intent.clientOrderId,
						positionId,
						intentId: intent.intentId,
						side: intent.side,
						fillBaseQty: f.fillBaseQty,
						fillPrice: f.fillPrice,
						feeUsdt: f.feeUsdt,
						fillTimeMs: f.fillTimeMs,
						source: "rest_reconcile",
					});
					if (ing.conflictId) anyConflict = true;
				}
			}
			if (!anyConflict) {
				const agg = await this.aggregateImmutableFillsForIntent(intent.intentId);
				const nextStatus = this.verifiedOrderStatus(intent, q.status ?? "UNKNOWN_OUTCOME", q.filledBaseQty, agg.totalBaseQty);
				await this.appendOrderEvent(this.dbHandle.client, intent, `RECONCILED_${nextStatus}`, {
					exchangeOrderId: q.exchangeOrderId ?? null,
					filledBaseQty: q.filledBaseQty ?? "0",
				});
				// Prefer immutable fills sum when fills exist; otherwise use query summary
				await this.updateLegIntentStatus(this.dbHandle.client, intent.intentId, nextStatus, {
					exchangeOrderId: q.exchangeOrderId ? String(q.exchangeOrderId) : intent.exchangeOrderId,
					filledBaseQty: agg.count > 0 ? agg.totalBaseQty : (q.filledBaseQty ?? intent.filledBaseQty),
					avgFillPrice: agg.count > 0 ? agg.avgPrice : (q.avgFillPrice ?? intent.avgFillPrice),
					feeUsdt: agg.count > 0 ? agg.totalFeeUsdt : (q.feeUsdt ?? intent.feeUsdt),
				});
			}
		}
	}

	async reconcilePosition(
		positionId: string,
		options: { finalizeAccountingIfClean?: boolean; cancelUnsentIntentsOnRecovery?: boolean } = {},
	): Promise<ArbPositionRecord> {
		await this.dbHandle.assertWriterEpoch();
		const pos = await this.getPosition(positionId);
		if (!pos) throw new ArbExecError("套利组合不存在", 404, "position_not_found");
		if (pos.positionStatus === "CLOSED_RECONCILED" && pos.accountingStatus === "RECONCILED") return pos;
		const planStored = await this.loadPlanPayload(pos.planToken);

		const intents = await this.listIntentsByPosition(positionId);
		const touchedOperationIds = new Set<string>();

		for (const intent of intents) {
			// P0-7 & P1-R2-1: Orphaned INTENT_CREATED (never dispatched before crash OR past 30s grace with zero SEND_STARTED WAL)
			if (intent.status === "INTENT_CREATED") {
				const createdMs = Date.parse(intent.createdAt) || 0;
				let shouldCancelUnsent = Boolean(options.cancelUnsentIntentsOnRecovery);
				if (!shouldCancelUnsent && createdMs > 0 && this.nowFn() - createdMs > 30_000) {
					const sentCheck = await this.dbHandle.client.execute({
						sql: `SELECT COUNT(*) AS cnt FROM arb_order_events WHERE intent_id = ? AND event_type = 'SEND_STARTED'`,
						args: [intent.intentId],
					});
					shouldCancelUnsent = Number(sentCheck.rows[0]?.cnt ?? 0) === 0;
				}
				if (shouldCancelUnsent) {
					const errCode = options.cancelUnsentIntentsOnRecovery ? "unsent_cancelled_on_recovery" : "unsent_cancelled_on_reconcile";
					await this.cancelUnsent(intent, errCode);
					touchedOperationIds.add(intent.operationId);
					continue;
				}
			}

			if (["SEND_STARTED", "ACKED", "PARTIALLY_FILLED", "UNKNOWN_OUTCOME", "CANCEL_PENDING"].includes(intent.status)) {
				await this.queryLeg(intent);
				touchedOperationIds.add(intent.operationId);
			}
		}

		// A cursor is a progress hint only. Settlement requires a new complete window for each contract.
		const sinceMs = Date.parse(pos.createdAt);
		const verificationStartedAt = this.nowFn();
		let throughMs = verificationStartedAt;
		if (pos.positionStatus === "CLOSED_RECONCILED") {
			// A released account/contract can be used again. Late financial corrections
			// belong to the original window, never to a subsequent trade on that leg.
			const firstClose = await this.dbHandle.client.execute({
				sql: `SELECT json_extract(detail_json, '$.throughMs') AS through_ms FROM arb_order_events
					WHERE position_id = ? AND environment = ? AND event_type = 'ACCOUNTING_VERIFICATION'
					AND json_extract(detail_json, '$.positionStatus') = 'CLOSED_RECONCILED'
					ORDER BY rowid LIMIT 1`,
				args: [positionId, this.mode],
			});
			throughMs = Number(firstClose.rows[0]?.through_ms);
		}
		if (!Number.isSafeInteger(sinceMs) || !Number.isSafeInteger(throughMs) ||
			sinceMs > throughMs || throughMs > verificationStartedAt) {
			throw new ArbExecError("核账时间范围无效", 409, "invalid_reconciliation_window");
		}
		const evidence = createEvidence([
			{ exchange: pos.longExchange, network: planStored.longNetwork, accountKey: pos.longAccountKey, contractId: pos.longContractId, sinceMs, throughMs },
			{ exchange: pos.shortExchange, network: planStored.shortNetwork, accountKey: pos.shortAccountKey, contractId: pos.shortContractId, sinceMs, throughMs },
		], intents, verificationStartedAt);
		const { coverage } = evidence;
		for (const leg of evidence.windows) {
			try {
				if (!this.transport.fetchFills || !this.egressBudget.tryAcquire(leg.exchange, 1, "de_risk_or_reconcile").allowed) {
					coverage.fills = false;
					continue;
				}
				const result = await this.transport.fetchFills({ ...leg });
				if (!Array.isArray(result) && !sameScope(result, leg)) {
					coverage.fills = false;
					continue;
				}
				coverage.fills &&= !Array.isArray(result) && result.complete === true;
				coverage.fees &&= !Array.isArray(result) && result.feesComplete === true;
				for (const f of Array.isArray(result) ? result : result.records) {
					const matched = matchHistoryFill(intents, leg, f);
					const key = `${leg.exchange}:${f.exchangeFillId}`;
					if (!matched || evidence.fills.has(key) || !Number.isFinite(f.feeUsdt)) {
						coverage.fills = false;
						continue;
					}
					const ing = await this.ingestFillImmutable({
						network: leg.network, exchange: leg.exchange, accountKey: leg.accountKey, contractId: leg.contractId,
						exchangeFillId: f.exchangeFillId, exchangeOrderId: f.exchangeOrderId,
						clientOrderId: matched.clientOrderId, positionId, intentId: matched.intentId,
						side: f.side, fillBaseQty: f.fillBaseQty, fillPrice: f.fillPrice,
						feeUsdt: f.feeUsdt, fillTimeMs: f.fillTimeMs, source: "rest_fills_backfill",
					});
					if (ing.conflictId) coverage.fills = false;
					else {
						evidence.fills.set(key, { intentId: matched.intentId, fill: f });
						if (ing.inserted) await this.syncIntentFromImmutableFills(matched.intentId, f.exchangeOrderId);
					}
				}
			} catch {
				coverage.fills = false;
			}
		}
		for (const leg of evidence.windows) {
			try {
				if (!this.transport.fetchFundingBills || !this.egressBudget.tryAcquire(leg.exchange, 1, "de_risk_or_reconcile").allowed) {
					coverage.funding = false;
					continue;
				}
				const result = await this.transport.fetchFundingBills({ ...leg });
				if (!Array.isArray(result) && !sameScope(result, leg)) {
					coverage.funding = false;
					continue;
				}
				coverage.funding &&= !Array.isArray(result) && result.complete === true && result.settlementsFinal === true;
				for (const b of Array.isArray(result) ? result : result.records) {
					const key = `${leg.exchange}:${b.externalBillId}`;
					if (!validId(b.externalBillId) || b.contractId !== leg.contractId || !inWindow(b.fundingTimeMs, leg) ||
						!Number.isFinite(b.amountUsdt) || evidence.bills.has(key)) {
						coverage.funding = false;
						continue;
					}
					const saved = await this.recordFundingBillImmutable({
						network: leg.network, exchange: leg.exchange, accountKey: leg.accountKey,
						contractId: leg.contractId, externalBillId: b.externalBillId, positionId,
						amountUsdt: b.amountUsdt, fundingTimeMs: b.fundingTimeMs,
					});
					if (!saved.ledgerId) coverage.funding = false;
					else evidence.bills.set(key, b);
				}
			} catch {
				coverage.funding = false;
			}
		}
		if (options.finalizeAccountingIfClean) {
			for (const leg of evidence.windows) {
				if (!this.egressBudget.tryAcquire(leg.exchange, 1, "de_risk_or_reconcile").allowed) continue;
				try {
					checkSnapshot(evidence, leg, await this.transport.fetchAccountSnapshot({
						exchange: leg.exchange, network: leg.network, accountKey: leg.accountKey,
					}));
				} catch {
					coverage.positions = coverage.orders = false;
				}
			}
		}

		const updated = await this.recomputePositionFromIntents(
			positionId, planStored.alignment.worstCase?.conservativeRefPrice ?? "1",
			options.finalizeAccountingIfClean ? evidence : undefined,
		);

		// Advance any orphaned `ACCEPTED` operations touched during recovery (P0-7)
		if (touchedOperationIds.size > 0) {
			const opStatus = updated.positionStatus === "RECONCILING_UNKNOWN" ? "RECONCILING_UNKNOWN" : "COMPLETED";
			const nowIso = new Date(this.nowFn()).toISOString();
			for (const opId of touchedOperationIds) {
				await this.dbHandle.client.execute({
					sql: `UPDATE arb_operations SET status = ?, updated_at = ? WHERE operation_id = ? AND status = 'ACCEPTED'`,
					args: [opStatus, nowIso, opId],
				});
			}
		}

		return updated;
	}

	/**
	 * Process a private WS fill / ADL / order event (P0-5: strictly obeys immutable fill dedup & conflict gating!).
	 */
	async handlePrivateStreamEvent(event: ArbPrivateStreamEvent): Promise<{ processed: boolean; duplicate: boolean }> {
		const binding = await getAccountBinding(this.dbHandle.client, this.mode, event.exchange, this.nowFn());
		if (!binding || binding.identityKey !== event.accountKey || binding.network !== event.network) {
			return { processed: false, duplicate: false };
		}
		const res = this.streamPool.ingestEvent(event);
		if (res.duplicate) return { processed: false, duplicate: true };

		if (res.sequenceGap) {
			await this.recordRiskEvent("high", "private_stream_sequence_gap", event.exchange, null, {
				accountKey: event.accountKey,
				sequence: event.sequence,
			});
		}

		if (event.category === "fill" && event.exchangeFillId && event.fillBaseQty && event.fillPrice) {
			const intent = await this.findPrivateFillIntent(event);
			const positionId = intent?.positionId ?? null;
			const ing = await this.ingestFillImmutable({
				network: event.network,
				exchange: event.exchange,
				accountKey: event.accountKey,
				contractId: event.contractId ?? intent?.contractId ?? "UNKNOWN",
				exchangeFillId: event.exchangeFillId,
				exchangeOrderId: event.exchangeOrderId ? String(event.exchangeOrderId) : null,
				clientOrderId: event.clientOrderId ?? null,
				positionId,
				intentId: intent?.intentId ?? null,
				side: event.side ?? intent?.side ?? "BUY",
				fillBaseQty: event.fillBaseQty,
				fillPrice: event.fillPrice,
				feeUsdt: event.feeUsdt ?? 0,
				fillTimeMs: event.eventTimeMs,
				source: "private_ws",
			});

			// P0-5 CRITICAL FIX: If fill was ALREADY ingested via REST submit/reconcile (`!ing.inserted`)
			// OR produced a content conflict (`ing.conflictId`), NEVER double-count or overwrite intent qty!
			if (!ing.inserted || ing.conflictId) {
				if (positionId && ing.conflictId) {
					const pos = await this.getPosition(positionId);
					if (pos) {
						const planStored = await this.loadPlanPayload(pos.planToken);
						await this.recomputePositionFromIntents(positionId, planStored.alignment.worstCase?.conservativeRefPrice ?? "1");
					}
				}
				return { processed: Boolean(ing.conflictId), duplicate: !ing.conflictId };
			}

			if (intent) {
				await this.syncIntentFromImmutableFills(intent.intentId, event.exchangeOrderId ? String(event.exchangeOrderId) : undefined);
			}
			if (positionId) {
				const pos = await this.getPosition(positionId);
				if (pos) {
					const planStored = await this.loadPlanPayload(pos.planToken);
					await this.recomputePositionFromIntents(positionId, planStored.alignment.worstCase?.conservativeRefPrice ?? "1");
				}
			}
		}

		if (event.category === "adl" || event.category === "liquidation") {
			await this.recordRiskEvent("critical", `exchange_${event.category}_event`, event.exchange, null, {
				accountKey: event.accountKey,
				contractId: event.contractId,
				positionBaseQtyAfter: event.positionBaseQtyAfter,
			});
			const active = await this.listActivePositions();
			for (const pos of active) {
				if (pos.longExchange === event.exchange && pos.longAccountKey === event.accountKey && pos.longContractId === event.contractId && event.positionSide === "LONG" && event.positionBaseQtyAfter !== undefined) {
					await this.applyExternalPositionDelta(pos.positionId, "long", event.positionBaseQtyAfter, event.eventId);
				} else if (pos.shortExchange === event.exchange && pos.shortAccountKey === event.accountKey && pos.shortContractId === event.contractId && event.positionSide === "SHORT" && event.positionBaseQtyAfter !== undefined) {
					await this.applyExternalPositionDelta(pos.positionId, "short", event.positionBaseQtyAfter, event.eventId);
				}
			}
		}

		return { processed: true, duplicate: false };
	}

	private async aggregateImmutableFillsForIntent(intentId: string, exec: SqlExecutor = this.dbHandle.client): Promise<{ count: number; totalBaseQty: string; avgPrice: string | null; totalFeeUsdt: number }> {
		const res = await exec.execute({
			sql: "SELECT fill_base_qty, fill_price, fee_usdt FROM arb_leg_fills WHERE intent_id = ?",
			args: [intentId],
		});
		if (res.rows.length === 0) return { count: 0, totalBaseQty: "0", avgPrice: null, totalFeeUsdt: 0 };
		let totalQty = parseDecimal(0);
		let totalNotional = parseDecimal(0);
		let totalFee = 0;
		for (const r of res.rows) {
			const q = parseDecimal(String(r.fill_base_qty));
			const p = parseDecimal(String(r.fill_price));
			totalQty = addDec(totalQty, q);
			totalNotional = addDec(totalNotional, mulDec(q, p));
			totalFee += Number(r.fee_usdt ?? 0);
		}
		const avgPx = totalQty.value > 0n
			? Number((decimalToNumber(totalNotional) / decimalToNumber(totalQty)).toFixed(10)).toString()
			: null;
		return {
			count: res.rows.length,
			totalBaseQty: formatDecimal(totalQty),
			avgPrice: avgPx,
			totalFeeUsdt: Number(totalFee.toFixed(6)),
		};
	}

	private async syncIntentFromImmutableFills(intentId: string, exchangeOrderId?: string): Promise<void> {
		const res = await this.dbHandle.client.execute({
			sql: "SELECT * FROM arb_leg_intents WHERE intent_id = ?",
			args: [intentId],
		});
		if (!res.rows[0]) return;
		const intent = hydrateIntentRow(res.rows[0]);
		const agg = await this.aggregateImmutableFillsForIntent(intentId);
		if (agg.count === 0) return;
		const nextFilled = parseDecimal(agg.totalBaseQty);
		const reqDec = parseDecimal(intent.requestedBaseQty);

		// P1-R2-1: If an explicitly rejected intent unexpectedly receives fills, log an immutable conflict & freeze auto-accounting!
		if (intent.status === "REJECTED_EXPLICIT") {
			const conflictId = `cnf_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
			await this.dbHandle.client.execute({
				sql: `INSERT INTO arb_conflict_queue (
					conflict_id, environment, entity_type, exchange, account_key, external_id, position_id,
					existing_payload_json, incoming_payload_json, status, created_at
				) VALUES (?, ?, 'fill', ?, ?, ?, ?, ?, ?, 'open', ?)`,
				args: [
					conflictId,
					this.mode,
					intent.exchange,
					intent.accountIdentityKey,
					intent.clientOrderId,
					intent.positionId,
					JSON.stringify({ intentId: intent.intentId, status: "REJECTED_EXPLICIT" }),
					JSON.stringify({ filledBaseQty: agg.totalBaseQty, avgFillPrice: agg.avgPrice, feeUsdt: agg.totalFeeUsdt }),
					new Date(this.nowFn()).toISOString(),
				],
			});
			await this.recordRiskEvent("critical", "fill_received_for_rejected_intent", intent.exchange, intent.positionId, {
				conflictId,
				intentId: intent.intentId,
				filledBaseQty: agg.totalBaseQty,
			});
			return;
		}

		// P1-R2-1: Respect terminal partial-fill IOC states (CANCELLED_VERIFIED / FILLED) — NEVER regress back to non-terminal PARTIALLY_FILLED!
		let nextStatus: ArbLegOrderStatus;
		if (intent.status === "CANCELLED_VERIFIED" || intent.status === "FILLED") {
			nextStatus = cmpDec(nextFilled, reqDec) >= 0 ? "FILLED" : intent.status;
		} else {
			nextStatus = cmpDec(nextFilled, reqDec) >= 0 ? "FILLED" : "PARTIALLY_FILLED";
		}
		await this.updateLegIntentStatus(this.dbHandle.client, intentId, nextStatus, {
			exchangeOrderId: exchangeOrderId ?? intent.exchangeOrderId,
			filledBaseQty: agg.totalBaseQty,
			avgFillPrice: agg.avgPrice,
			feeUsdt: agg.totalFeeUsdt,
		});
	}

	async ingestFillImmutable(fill: {
		network: "testnet" | "mainnet";
		exchange: ArbVenue;
		accountKey: AccountIdentityKey;
		contractId: string;
		exchangeFillId: string;
		exchangeOrderId: string | null;
		clientOrderId: string | null;
		positionId: string | null;
		intentId: string | null;
		side: "BUY" | "SELL";
		fillBaseQty: string;
		fillPrice: string;
		feeUsdt: number;
		fillTimeMs: number;
		source: string;
	}): Promise<{ inserted: boolean; conflictId: string | null }> {
		if (!validId(fill.exchangeFillId) || (fill.exchangeOrderId != null && !validId(fill.exchangeOrderId)) ||
			parseDecimal(fill.fillBaseQty).value <= 0n || parseDecimal(fill.fillPrice).value <= 0n ||
			!Number.isFinite(fill.feeUsdt) || !Number.isSafeInteger(fill.fillTimeMs) || fill.fillTimeMs <= 0) {
			throw new ArbExecError("成交记录无效，等待核验", 503, "invalid_fill_evidence");
		}
		return this.runGovernanceWriteTx(async tx => {
			const existing = await tx.execute({
				sql: `SELECT * FROM arb_leg_fills
					WHERE network = ? AND exchange = ? AND account_key = ? AND contract_id = ? AND exchange_fill_id = ?`,
				args: [fill.network, fill.exchange, fill.accountKey, fill.contractId, fill.exchangeFillId],
			});
			const nowIso = new Date(this.nowFn()).toISOString();
			if (existing.rows.length > 0) {
				const row = existing.rows[0];
				const sameQty = cmpDec(parseDecimal(String(row.fill_base_qty)), parseDecimal(fill.fillBaseQty)) === 0;
				const samePx = cmpDec(parseDecimal(String(row.fill_price)), parseDecimal(fill.fillPrice)) === 0;
				const sameFee = Number(row.fee_usdt) === fill.feeUsdt;
				const sameIdentity = row.position_id === fill.positionId && row.intent_id === fill.intentId && row.side === fill.side &&
					(!fill.exchangeOrderId || !row.exchange_order_id || row.exchange_order_id === fill.exchangeOrderId) &&
					(!fill.clientOrderId || !row.client_order_id || row.client_order_id === fill.clientOrderId);
				if (sameQty && samePx && sameFee && sameIdentity) {
					return { inserted: false, conflictId: null };
				}
				const conflictId = `cnf_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
				const targetPosId = fill.positionId ?? (row.position_id != null ? String(row.position_id) : null);
				await tx.execute({
					sql: `INSERT INTO arb_conflict_queue (
						conflict_id, environment, entity_type, exchange, account_key, external_id, position_id,
						existing_payload_json, incoming_payload_json, status, created_at
					) VALUES (?, ?, 'fill', ?, ?, ?, ?, ?, ?, 'open', ?)`,
					args: [
						conflictId,
						this.mode,
						fill.exchange,
						fill.accountKey,
						fill.exchangeFillId,
						targetPosId,
						JSON.stringify({ fillBaseQty: row.fill_base_qty, fillPrice: row.fill_price, feeUsdt: row.fee_usdt }),
						JSON.stringify({ fillBaseQty: fill.fillBaseQty, fillPrice: fill.fillPrice, feeUsdt: fill.feeUsdt }),
						nowIso,
					],
				});
				if (targetPosId) {
					await tx.execute({
						sql: `UPDATE arb_positions SET accounting_status = 'CONFLICT_REVIEW_REQUIRED', updated_at = ? WHERE position_id = ?`,
						args: [nowIso, targetPosId],
					});
				}
				return { inserted: false, conflictId };
			}

			const fillRecordId = `fl_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
			await tx.execute({
				sql: `INSERT INTO arb_leg_fills (
					fill_record_id, environment, network, exchange, account_key, contract_id,
					exchange_fill_id, exchange_order_id, client_order_id, position_id, intent_id,
					side, fill_base_qty, fill_price, fee_usdt, fill_time_ms, source, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					fillRecordId,
					this.mode,
					fill.network,
					fill.exchange,
					fill.accountKey,
					fill.contractId,
					fill.exchangeFillId,
					fill.exchangeOrderId,
					fill.clientOrderId,
					fill.positionId,
					fill.intentId,
					fill.side,
					fill.fillBaseQty,
					fill.fillPrice,
					fill.feeUsdt,
					fill.fillTimeMs,
					fill.source,
					nowIso,
				],
			});
			return { inserted: true, conflictId: null };
		});
	}

	/**
	 * Atomic funding bill + reconciliation cursor write (P1-5).
	 * Late `actual_bill` OR `amendment` arriving on a `CLOSED_RECONCILED` position reopens accounting without mutating history.
	 */
	async recordFundingBillImmutable(bill: {
		network: "testnet" | "mainnet";
		exchange: ArbVenue;
		accountKey: AccountIdentityKey;
		contractId: string;
		externalBillId: string;
		positionId: string | null;
		amountUsdt: number;
		fundingTimeMs: number;
		entryKind?: "actual_bill" | "amendment";
		amendsLedgerId?: string | null;
	}): Promise<{ inserted: boolean; ledgerId: string | null; reopenedAccounting: boolean }> {
		if (!validId(bill.externalBillId) || !Number.isFinite(bill.amountUsdt) ||
			!Number.isSafeInteger(bill.fundingTimeMs) || bill.fundingTimeMs <= 0) {
			throw new ArbExecError("资金费账单无效，等待核验", 503, "invalid_bill_evidence");
		}
		const entryKind = bill.entryKind ?? "actual_bill";
		const nowIso = new Date(this.nowFn()).toISOString();

		return this.runGovernanceWriteTx(async tx => {
			if (entryKind === "actual_bill") {
				const existing = await tx.execute({
					sql: `SELECT ledger_id, amount_usdt, position_id, contract_id, funding_time_ms FROM arb_funding_ledger
						WHERE network = ? AND exchange = ? AND account_key = ? AND external_bill_id = ? AND entry_kind = 'actual_bill'`,
					args: [bill.network, bill.exchange, bill.accountKey, bill.externalBillId],
				});
				if (existing.rows.length > 0) {
					const row = existing.rows[0];
					if (Number(row.amount_usdt) === bill.amountUsdt && row.contract_id === bill.contractId &&
						row.position_id === bill.positionId && Number(row.funding_time_ms) === bill.fundingTimeMs) {
						return { inserted: false, ledgerId: String(row.ledger_id), reopenedAccounting: false };
					}
					const conflictId = `cnf_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
					const targetPosId = bill.positionId ?? (row.position_id != null ? String(row.position_id) : null);
					await tx.execute({
						sql: `INSERT INTO arb_conflict_queue (
							conflict_id, environment, entity_type, exchange, account_key, external_id, position_id,
							existing_payload_json, incoming_payload_json, status, created_at
						) VALUES (?, ?, 'funding', ?, ?, ?, ?, ?, ?, 'open', ?)`,
						args: [
							conflictId,
							this.mode,
							bill.exchange,
							bill.accountKey,
							bill.externalBillId,
							targetPosId,
							JSON.stringify({ amountUsdt: row.amount_usdt }),
							JSON.stringify({ amountUsdt: bill.amountUsdt }),
							nowIso,
						],
					});
					if (targetPosId) {
						await tx.execute({
							sql: `UPDATE arb_positions SET accounting_status = 'CONFLICT_REVIEW_REQUIRED', updated_at = ? WHERE position_id = ?`,
							args: [nowIso, targetPosId],
						});
					}
					return { inserted: false, ledgerId: null, reopenedAccounting: false };
				}
			}

			const ledgerId = `fnd_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
			const allocationStatus = bill.positionId ? "allocated" : "unassigned";
			await tx.execute({
				sql: `INSERT INTO arb_funding_ledger (
					ledger_id, environment, network, exchange, account_key, contract_id,
					external_bill_id, position_id, allocation_status, amount_usdt, funding_time_ms,
					entry_kind, amends_ledger_id, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					ledgerId,
					this.mode,
					bill.network,
					bill.exchange,
					bill.accountKey,
					bill.contractId,
					bill.externalBillId,
					bill.positionId,
					allocationStatus,
					bill.amountUsdt,
					bill.fundingTimeMs,
					entryKind,
					bill.amendsLedgerId ?? null,
					nowIso,
				],
			});

			const cursorKey = `${this.mode}:${bill.exchange}:${bill.accountKey}:funding`;
			await tx.execute({
				sql: `INSERT INTO arb_reconciliation_cursors (cursor_key, environment, exchange, account_key, stream_name, last_synced_ms, last_cursor_id, updated_at)
					VALUES (?, ?, ?, ?, 'funding', ?, ?, ?)
					ON CONFLICT(cursor_key) DO UPDATE SET
						last_synced_ms = MAX(last_synced_ms, excluded.last_synced_ms),
						last_cursor_id = excluded.last_cursor_id,
						updated_at = excluded.updated_at`,
				args: [cursorKey, this.mode, bill.exchange, bill.accountKey, bill.fundingTimeMs, bill.externalBillId, nowIso],
			});

			let reopenedAccounting = false;
			if (bill.positionId) {
				const posRes = await tx.execute({
					sql: "SELECT position_status, accounting_status FROM arb_positions WHERE position_id = ?",
					args: [bill.positionId],
				});
				const posRow = posRes.rows[0];
				if (posRow) {
					const sumRes = await tx.execute({
						sql: "SELECT COALESCE(SUM(amount_usdt), 0) AS total FROM arb_funding_ledger WHERE position_id = ?",
						args: [bill.positionId],
					});
					const totalFunding = Number(sumRes.rows[0]?.total ?? 0);
					const curPosStatus = String(posRow.position_status);
					const curAccStatus = String(posRow.accounting_status) as ArbAccountingStatus;
					// Both late actual_bill AND amendment on CLOSED_RECONCILED reopen accounting (P1-5)
					const nextAcc: ArbAccountingStatus = curPosStatus === "CLOSED_RECONCILED"
						? "PENDING_LATE_FILLS"
						: curAccStatus;
					if (nextAcc !== curAccStatus) reopenedAccounting = true;
					await tx.execute({
						sql: `UPDATE arb_positions SET realized_funding_usdt = ?, accounting_status = ?, updated_at = ? WHERE position_id = ?`,
						args: [totalFunding, nextAcc, nowIso, bill.positionId],
					});
				}
			}

			return { inserted: true, ledgerId, reopenedAccounting };
		});
	}

	async resolveConflict(params: {
		operatorId: string;
		conflictId: string;
		resolution: "resolved_keep_existing" | "resolved_accept_amendment";
		note: string;
		stepUpToken: string;
		confirmPhrase: string;
	}): Promise<ArbConflictRecord> {
		this.assertConfirmPhrase("conflict_resolve", params.confirmPhrase);
		await this.dbHandle.assertWriterEpoch();
		await this.stepUpAuth.verifyAndConsumeToken(this.dbHandle.client, params.stepUpToken, {
			operatorId: params.operatorId,
			action: "conflict_resolve",
			targetScope: params.conflictId,
		});
		const prevRes = await this.dbHandle.client.execute({
			sql: "SELECT position_id FROM arb_conflict_queue WHERE conflict_id = ? AND environment = ? AND status = 'open'",
			args: [params.conflictId, this.mode],
		});
		if (!prevRes.rows[0]) {
			throw new ArbExecError("账单冲突不存在或已处理", 404, "conflict_not_found");
		}
		const linkedPositionId = prevRes.rows[0].position_id != null ? String(prevRes.rows[0].position_id) : null;

		const nowIso = new Date(this.nowFn()).toISOString();
		await this.dbHandle.client.execute({
			sql: `UPDATE arb_conflict_queue
				SET status = ?, resolved_by = ?, resolved_note = ?, resolved_at = ?
				WHERE conflict_id = ? AND environment = ? AND status = 'open'`,
			args: [params.resolution, params.operatorId, String(params.note || "").slice(0, 240), nowIso, params.conflictId, this.mode],
		});
		await this.recordOperatorAction(params.operatorId, "conflict_resolve", params.conflictId, { status: "open" }, { status: params.resolution, note: params.note });

		// P1-5: Recompute linked position accounting status once its conflicts are resolved!
		if (linkedPositionId) {
			const pos = await this.getPosition(linkedPositionId);
			if (pos) {
				const planStored = await this.loadPlanPayload(pos.planToken);
				await this.recomputePositionFromIntents(linkedPositionId, planStored.alignment.worstCase?.conservativeRefPrice ?? "1");
			}
		}

		const list = await this.listConflicts();
		return list.find((c) => c.conflictId === params.conflictId)!;
	}

	// =========================================================================
	// QUERIES & PROJECTIONS
	// =========================================================================

	async getStatus() {
		const [halt, bindings, positions, conflicts, dailyLossUsdt] = await Promise.all([
			this.getHaltState(),
			this.getBindings(),
			this.listPositions(200),
			this.listConflicts("open"),
			this.mode === "live" && !this.dailyLossReader ? null : this.computeDailyLossUsdt().catch(() => null),
		]);
		return {
			mode: this.mode,
			instanceId: this.dbHandle.instanceId,
			writerEpoch: this.dbHandle.writerEpoch,
			dbPath: this.dbHandle.dbPath,
			stepUpAuthConfigured: this.stepUpAuth.isConfigured(),
			riskLimits: this.riskLimits,
			dailyLossUsdt,
			halt,
			egressBudget: this.egressBudget.getSnapshot(),
			privateStreams: this.streamPool.listHealth(),
			bindingsCount: bindings.length,
			admittedBindingsCount: bindings.filter((b) => b.admissionStatus === "ADMITTED").length,
			activePositionsCount: positions.filter((p) => !["CANCELLED_VERIFIED", "CLOSED_RECONCILED"].includes(p.positionStatus)).length,
			reconcilingUnknownCount: positions.filter((p) => p.positionStatus === "RECONCILING_UNKNOWN").length,
			openConflictsCount: conflicts.length,
			confirmPhrases: ARB_CONFIRM_PHRASES,
		};
	}

	async getPosition(positionId: string): Promise<ArbPositionRecord | null> {
		return this.getPositionWithExec(this.dbHandle.client, positionId);
	}

	private async getPositionWithExec(exec: SqlExecutor, positionId: string): Promise<ArbPositionRecord | null> {
		const res = await exec.execute({
			sql: "SELECT * FROM arb_positions WHERE position_id = ? AND environment = ?",
			args: [positionId, this.mode],
		});
		return res.rows[0] ? hydratePositionRow(res.rows[0]) : null;
	}

	async listPositions(limit = 50): Promise<ArbPositionRecord[]> {
		const res = await this.dbHandle.client.execute({
			sql: "SELECT * FROM arb_positions WHERE environment = ? ORDER BY created_at DESC LIMIT ?",
			args: [this.mode, Math.max(1, Math.min(200, limit))],
		});
		return res.rows.map(hydratePositionRow);
	}

	async listActivePositions(): Promise<ArbPositionRecord[]> {
		const res = await this.dbHandle.client.execute({
			sql: "SELECT * FROM arb_positions WHERE environment = ? AND active_slot_key IS NOT NULL ORDER BY created_at DESC",
			args: [this.mode],
		});
		return res.rows.map(hydratePositionRow);
	}

	async getOperation(operationId: string): Promise<ArbOperationRecord | null> {
		const res = await this.dbHandle.client.execute({
			sql: "SELECT * FROM arb_operations WHERE operation_id = ? AND environment = ?",
			args: [operationId, this.mode],
		});
		const r = res.rows[0];
		if (!r) return null;
		return {
			operationId: String(r.operation_id),
			environment: String(r.environment) as ArbExecMode,
			operatorId: String(r.operator_id),
			action: String(r.action) as ArbHighRiskAction,
			idempotencyKey: String(r.idempotency_key),
			requestFingerprint: String(r.request_fingerprint),
			planToken: r.plan_token != null ? String(r.plan_token) : null,
			positionId: r.position_id != null ? String(r.position_id) : null,
			status: String(r.status) as ArbOperationRecord["status"],
			resultJson: r.result_json != null ? JSON.parse(String(r.result_json)) : null,
			createdAt: String(r.created_at),
			updatedAt: String(r.updated_at),
		};
	}

	async listEvents(limit = 60): Promise<Array<Record<string, unknown>>> {
		const res = await this.dbHandle.client.execute({
			sql: "SELECT * FROM arb_order_events WHERE environment = ? ORDER BY rowid DESC LIMIT ?",
			args: [this.mode, Math.max(1, Math.min(200, limit))],
		});
		return res.rows.map((r) => ({
			eventId: String(r.event_id),
			intentId: String(r.intent_id),
			positionId: String(r.position_id),
			exchange: String(r.exchange),
			clientOrderId: String(r.client_order_id),
			exchangeOrderId: r.exchange_order_id != null ? String(r.exchange_order_id) : null,
			eventType: String(r.event_type),
			detail: JSON.parse(String(r.detail_json || "{}")),
			writerEpoch: Number(r.writer_epoch),
			createdAt: String(r.created_at),
		}));
	}

	async listFundingLedger(limit = 60): Promise<Array<Record<string, unknown>>> {
		const res = await this.dbHandle.client.execute({
			sql: "SELECT * FROM arb_funding_ledger WHERE environment = ? ORDER BY funding_time_ms DESC LIMIT ?",
			args: [this.mode, Math.max(1, Math.min(200, limit))],
		});
		return res.rows.map((r) => ({
			ledgerId: String(r.ledger_id),
			exchange: String(r.exchange),
			accountKey: String(r.account_key),
			contractId: String(r.contract_id),
			externalBillId: String(r.external_bill_id),
			positionId: r.position_id != null ? String(r.position_id) : null,
			allocationStatus: String(r.allocation_status),
			amountUsdt: Number(r.amount_usdt),
			fundingTimeMs: Number(r.funding_time_ms),
			entryKind: String(r.entry_kind),
			amendsLedgerId: r.amends_ledger_id != null ? String(r.amends_ledger_id) : null,
			createdAt: String(r.created_at),
		}));
	}

	async listConflicts(statusFilter?: "open"): Promise<ArbConflictRecord[]> {
		const res = await this.dbHandle.client.execute({
			sql: statusFilter
				? "SELECT * FROM arb_conflict_queue WHERE environment = ? AND status = ? ORDER BY created_at DESC"
				: "SELECT * FROM arb_conflict_queue WHERE environment = ? ORDER BY created_at DESC LIMIT 100",
			args: statusFilter ? [this.mode, statusFilter] : [this.mode],
		});
		return res.rows.map((r) => ({
			conflictId: String(r.conflict_id),
			environment: String(r.environment) as ArbExecMode,
			entityType: String(r.entity_type) as ArbConflictRecord["entityType"],
			exchange: String(r.exchange) as ArbVenue,
			accountKey: String(r.account_key),
			externalId: String(r.external_id),
			existingPayloadJson: String(r.existing_payload_json),
			incomingPayloadJson: String(r.incoming_payload_json),
			status: String(r.status) as ArbConflictRecord["status"],
			resolvedBy: r.resolved_by != null ? String(r.resolved_by) : null,
			resolvedNote: r.resolved_note != null ? String(r.resolved_note) : null,
			createdAt: String(r.created_at),
			resolvedAt: r.resolved_at != null ? String(r.resolved_at) : null,
		}));
	}

	async listIntentsByPosition(positionId: string): Promise<ArbLegIntentRecord[]> {
		return this.listIntentsByPositionWithExec(this.dbHandle.client, positionId);
	}

	private async listIntentsByPositionWithExec(exec: SqlExecutor, positionId: string): Promise<ArbLegIntentRecord[]> {
		const res = await exec.execute({
			sql: "SELECT * FROM arb_leg_intents WHERE position_id = ? ORDER BY rowid ASC",
			args: [positionId],
		});
		return res.rows.map(hydrateIntentRow);
	}

	// =========================================================================
	// INTERNAL HELPERS
	// =========================================================================

	private assertConfirmPhrase(action: ArbHighRiskAction, phrase: string | undefined): void {
		const expected = ARB_CONFIRM_PHRASES[action];
		if (!phrase || !constantTimeEqualText(phrase.trim(), expected)) {
			throw new ArbExecError(`高危动作必须逐字输入中文确认短语「${expected}」`, 400, "confirm_phrase_mismatch");
		}
	}

	private async countActivePositions(exec: SqlExecutor): Promise<number> {
		const res = await exec.execute({
			sql: "SELECT COUNT(*) AS cnt FROM arb_positions WHERE environment = ? AND active_slot_key IS NOT NULL",
			args: [this.mode],
		});
		return Number(res.rows[0]?.cnt ?? 0);
	}

	private async findOperationByIdempotency(
		exec: SqlExecutor,
		operatorId: string,
		action: ArbHighRiskAction,
		idempotencyKey: string,
	): Promise<ArbOperationRecord | null> {
		const res = await exec.execute({
			sql: `SELECT * FROM arb_operations
				WHERE environment = ? AND operator_id = ? AND action = ? AND idempotency_key = ?`,
			args: [this.mode, operatorId, action, idempotencyKey],
		});
		const r = res.rows[0];
		if (!r) return null;
		return {
			operationId: String(r.operation_id),
			environment: String(r.environment) as ArbExecMode,
			operatorId: String(r.operator_id),
			action: String(r.action) as ArbHighRiskAction,
			idempotencyKey: String(r.idempotency_key),
			requestFingerprint: String(r.request_fingerprint),
			planToken: r.plan_token != null ? String(r.plan_token) : null,
			positionId: r.position_id != null ? String(r.position_id) : null,
			status: String(r.status) as ArbOperationRecord["status"],
			resultJson: r.result_json != null ? JSON.parse(String(r.result_json)) : null,
			createdAt: String(r.created_at),
			updatedAt: String(r.updated_at),
		};
	}

	private async findPrivateFillIntent(event: ArbPrivateStreamEvent): Promise<ArbLegIntentRecord | null> {
		const { clientOrderId, exchangeOrderId } = event;
		if (!clientOrderId && !exchangeOrderId) return null;
		const result = await this.dbHandle.client.execute({
			sql: `SELECT * FROM arb_leg_intents WHERE exchange=? AND network=? AND account_identity_key=?
				AND (client_order_id=? OR exchange_order_id=?) AND (? IS NULL OR contract_id=?) LIMIT 2`,
			args: [event.exchange, event.network, event.accountKey, clientOrderId ?? null, exchangeOrderId ?? null,
				event.contractId ?? null, event.contractId ?? null],
		});
		if (result.rows.length !== 1) return null;
		const intent = hydrateIntentRow(result.rows[0]);
		if ((clientOrderId && intent.clientOrderId !== clientOrderId) ||
			(exchangeOrderId && intent.exchangeOrderId && intent.exchangeOrderId !== exchangeOrderId) ||
			(event.side && event.side !== intent.side) || (event.positionSide && event.positionSide !== intent.positionSide)) return null;
		return intent;
	}

	private async loadPlanPayload(planToken: string): Promise<StoredPlanPayload> {
		return this.loadPlanPayloadWithExec(this.dbHandle.client, planToken);
	}

	private async loadPlanPayloadWithExec(exec: SqlExecutor, planToken: string): Promise<StoredPlanPayload> {
		const res = await exec.execute({
			sql: "SELECT plan_payload_json FROM arb_plans WHERE plan_token = ?",
			args: [planToken],
		});
		if (!res.rows[0]) throw new ArbExecError("关联执行计划不存在", 404, "plan_not_found");
		return JSON.parse(String(res.rows[0].plan_payload_json)) as StoredPlanPayload;
	}

	private async createLegIntent(
		exec: SqlExecutor,
		params: {
			operationId: string;
			positionId: string;
			legRole: "long" | "short";
			intentAction: "open" | "reduce" | "close";
			exchange: ArbVenue;
			network: "testnet" | "mainnet";
			accountIdentityKey: AccountIdentityKey;
			credentialGeneration: number;
			contractId: string;
			side: "BUY" | "SELL";
			positionSide: "LONG" | "SHORT";
			protectiveLimitPrice: string;
			requestedNativeQty: string;
			requestedBaseQty: string;
			economicSymbol: string;
		},
	): Promise<ArbLegIntentRecord> {
		const intentId = `int_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const clientOrderId = buildArbClientOrderId(params.intentAction, params.economicSymbol);
		const nowIso = new Date(this.nowFn()).toISOString();
		await exec.execute({
			sql: `INSERT INTO arb_leg_intents (
				intent_id, operation_id, position_id, leg_role, intent_action,
				exchange, network, account_identity_key, credential_generation,
				contract_id, side, position_side, tif, protective_limit_price,
				requested_native_qty, requested_base_qty, client_order_id, exchange_order_id,
				status, filled_base_qty, avg_fill_price, fee_usdt, last_error_code, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ioc', ?, ?, ?, ?, NULL, 'INTENT_CREATED', '0', NULL, 0, NULL, ?, ?)`,
			args: [
				intentId,
				params.operationId,
				params.positionId,
				params.legRole,
				params.intentAction,
				params.exchange,
				params.network,
				params.accountIdentityKey,
				params.credentialGeneration,
				params.contractId,
				params.side,
				params.positionSide,
				params.protectiveLimitPrice,
				params.requestedNativeQty,
				params.requestedBaseQty,
				clientOrderId,
				nowIso,
				nowIso,
			],
		});
		const record: ArbLegIntentRecord = {
			intentId,
			operationId: params.operationId,
			positionId: params.positionId,
			legRole: params.legRole,
			intentAction: params.intentAction,
			exchange: params.exchange,
			network: params.network,
			accountIdentityKey: params.accountIdentityKey,
			credentialGeneration: params.credentialGeneration,
			contractId: params.contractId,
			side: params.side,
			positionSide: params.positionSide,
			tif: "ioc",
			protectiveLimitPrice: params.protectiveLimitPrice,
			requestedNativeQty: params.requestedNativeQty,
			requestedBaseQty: params.requestedBaseQty,
			clientOrderId,
			exchangeOrderId: null,
			status: "INTENT_CREATED",
			filledBaseQty: "0",
			avgFillPrice: null,
			feeUsdt: 0,
			lastErrorCode: null,
			createdAt: nowIso,
			updatedAt: nowIso,
		};
		await this.appendOrderEvent(exec, record, "INTENT_CREATED", {
			side: record.side,
			positionSide: record.positionSide,
			requestedBaseQty: record.requestedBaseQty,
			protectiveLimitPrice: record.protectiveLimitPrice,
		});
		return record;
	}

	private async resolveFirstLeg(intent: ArbLegIntentRecord, expiresAt: number): Promise<ArbLegIntentRecord> {
		const read = async () => {
			const record = (await this.listIntentsByPosition(intent.positionId)).find(i => i.intentId === intent.intentId);
			if (!record) throw new ArbExecError("无法核实首腿委托记录", 409, "first_leg_intent_missing");
			return record;
		};
		const first = await read();
		if (["REJECTED_EXPLICIT", "CANCELLED_VERIFIED", "FILLED"].includes(first.status)) return first;
		// One bounded reconciliation attempt. A missing order is never proof of zero fill.
		try {
			const remaining = expiresAt - this.nowFn();
			if (remaining > 0) await this.queryLeg(first, Math.min(5_000, remaining));
		} catch {
			await this.appendOrderEvent(this.dbHandle.client, first, "FIRST_LEG_QUERY_PENDING", {});
		}
		return read();
	}

	private async prepareHedge(first: ArbLegIntentRecord, plan: StoredPlanPayload, expiresAt: number) {
		if (!["FILLED", "CANCELLED_VERIFIED"].includes(first.status) || !first.exchangeOrderId ||
			this.nowFn() >= expiresAt || (await this.getHaltState()).halted) return null;
		try {
			const filled = parseDecimal(first.filledBaseQty);
			if (filled.value <= 0n || cmpDec(filled, parseDecimal(first.requestedBaseQty)) > 0) return null;
			const ledger = await this.aggregateImmutableFillsForIntent(first.intentId);
			if (!ledger.count || cmpDec(filled, parseDecimal(ledger.totalBaseQty)) !== 0) return null;
			const long = await getAccountBinding(this.dbHandle.client, this.mode, plan.request.longExchange, this.nowFn());
			const short = await getAccountBinding(this.dbHandle.client, this.mode, plan.request.shortExchange, this.nowFn());
			if (!long || !short || long.identityKey !== plan.longAccountKey || short.identityKey !== plan.shortAccountKey ||
				long.credentialGeneration !== plan.longBindingGen || short.credentialGeneration !== plan.shortBindingGen) return null;
			const verified = await readServerSizing(this.serverSizingReader, plan.request, long, short,
				"hedge", this.riskLimits, this.egressBudget, this.nowFn);
			if (verified.ruleHash !== plan.ruleHash) return null;
			await this.enforceDailyLossGuard();
			const { shortLeg, worstCase } = plan.alignment;
			if (!shortLeg || !worstCase) return null;
			const size = sizeConfirmedHedge(verified.sizing, shortLeg, first.filledBaseQty, worstCase.conservativeRefPrice);
			return size && { ...size, expiresAt: Math.min(expiresAt, verified.observedAt + this.riskLimits.maxQuoteAgeMs) };
		} catch {
			return null;
		}
	}

	private cancelUnsent(intent: ArbLegIntentRecord, reason: string): Promise<ArbLegOrderStatus> {
		return this.runGovernanceWriteTx(async (tx, now) => {
			const cancelled = await tx.execute({
				sql: `UPDATE arb_leg_intents SET status='CANCELLED_VERIFIED', last_error_code=?, updated_at=?
					WHERE intent_id=? AND status='INTENT_CREATED'
					AND NOT EXISTS (SELECT 1 FROM arb_order_events WHERE intent_id=? AND event_type='SEND_STARTED')`,
				args: [reason, new Date(now).toISOString(), intent.intentId, intent.intentId],
			});
			if (cancelled.rowsAffected) {
				await this.appendOrderEvent(tx, intent, "SKIPPED_BEFORE_SEND", { reason });
				return "CANCELLED_VERIFIED";
			}
			const current = (await this.listIntentsByPositionWithExec(tx, intent.positionId)).find(i => i.intentId === intent.intentId);
			return current?.status ?? "UNKNOWN_OUTCOME";
		});
	}

	private async canStartOpen(tx: Transaction, intent: ArbLegIntentRecord, confirmedLong?: string) {
		const legs = await this.listIntentsByPositionWithExec(tx, intent.positionId);
		if (legs.length !== 2 || legs.some(i => i.intentAction !== "open") ||
			(await this.haltStateWithExec(tx)).halted) return false;
		const conflicts = await tx.execute({
			sql: "SELECT 1 FROM arb_conflict_queue WHERE environment=? AND status='open' AND (position_id=? OR position_id IS NULL) LIMIT 1",
			args: [this.mode, intent.positionId],
		});
		if (conflicts.rows.length) return false;
		for (const leg of legs) {
			const binding = await getAccountBinding(tx, this.mode, leg.exchange, this.nowFn());
			if (!binding || binding.admissionStatus !== "ADMITTED" || binding.network !== leg.network ||
				binding.identityKey !== leg.accountIdentityKey || binding.credentialGeneration !== leg.credentialGeneration ||
				(this.requireHealthyPrivateStreams && !this.streamPool.getAccountHealth(binding.identityKey)?.healthyForNewRisk)) return false;
		}
		const first = legs.find(i => i.legRole === "long");
		const second = legs.find(i => i.legRole === "short");
		if (!first || second?.status !== "INTENT_CREATED") return false;
		if (intent.legRole === "long") return first.status === "INTENT_CREATED";
		if (!confirmedLong || !["FILLED", "CANCELLED_VERIFIED"].includes(first.status) ||
			first.filledBaseQty !== confirmedLong) return false;
		const ledger = await this.aggregateImmutableFillsForIntent(first.intentId, tx);
		return ledger.count > 0 && cmpDec(parseDecimal(ledger.totalBaseQty), parseDecimal(confirmedLong)) === 0 &&
			cmpDec(parseDecimal(intent.requestedBaseQty), parseDecimal(confirmedLong)) <= 0 &&
			cmpDec(parseDecimal(intent.requestedNativeQty), parseDecimal(second.requestedNativeQty)) <= 0;
	}

	private async dispatchLegIntent(
		intent: ArbLegIntentRecord, approval?: { expiresAt: number; confirmedLong?: string },
	): Promise<ArbLegOrderStatus> {
		await this.dbHandle.assertWriterEpoch();
		const payload = buildVenueIocOrderPayload({
			exchange: intent.exchange,
			intentAction: intent.intentAction,
			contractId: intent.contractId,
			positionSide: intent.positionSide,
			nativeQty: intent.requestedNativeQty,
			protectiveLimitPrice: intent.protectiveLimitPrice,
			clientOrderId: intent.clientOrderId,
		});

		// Commit the verified quantity, one-time claim and send WAL together before network I/O.
		const claimed = await this.runGovernanceWriteTx(async tx => {
			if (intent.intentAction === "open" && (!approval || !(await this.canStartOpen(tx, intent, approval.confirmedLong)) ||
				this.nowFn() >= approval.expiresAt)) return false;
			const change = await tx.execute({
				sql: `UPDATE arb_leg_intents SET status='SEND_STARTED', requested_base_qty=?, requested_native_qty=?, updated_at=?
					WHERE intent_id=? AND status='INTENT_CREATED' AND filled_base_qty='0'`,
				args: [intent.requestedBaseQty, intent.requestedNativeQty, new Date(this.nowFn()).toISOString(), intent.intentId],
			});
			if (!change.rowsAffected) return false;
			await this.appendOrderEvent(tx, intent, "SEND_STARTED", {
				endpointPath: payload.endpointPath,
				wireClientOrderId: payload.wireClientOrderId,
				tif: "ioc",
				requestedBaseQty: intent.requestedBaseQty, requestedNativeQty: intent.requestedNativeQty,
				confirmedLong: approval?.confirmedLong,
			});
			return true;
		});
		if (!claimed) return this.cancelUnsent(intent, "authorization_changed_before_send");

		if (this.faultHooks.crashAfterSendStartedLeg === intent.legRole) {
			throw new ArbExecError(`simulated_crash_after_send_started:${intent.legRole}`, 503, "process_crash_simulated");
		}

		try {
			const res = await this.transport.submitOrder(payload, {
				network: intent.network,
				accountKey: intent.accountIdentityKey,
			});

			if (res.kind === "REJECTED_EXPLICIT") {
				await this.appendOrderEvent(this.dbHandle.client, intent, "REJECTED_EXPLICIT", { errorCode: res.errorCode });
				await this.updateLegIntentStatus(this.dbHandle.client, intent.intentId, "REJECTED_EXPLICIT", { lastErrorCode: res.errorCode });
				return "REJECTED_EXPLICIT";
			}

			if (res.kind === "UNKNOWN_OUTCOME") {
				if (res.reason === "http_429") {
					this.egressBudget.noteRateLimitHit(intent.exchange, res.retryAfterMs ?? 15_000);
				}
				await this.appendOrderEvent(this.dbHandle.client, intent, "UNKNOWN_OUTCOME", { reason: res.reason, errorCode: res.errorCode ?? null });
				await this.updateLegIntentStatus(this.dbHandle.client, intent.intentId, "UNKNOWN_OUTCOME", { lastErrorCode: res.errorCode ?? res.reason });
				return "UNKNOWN_OUTCOME";
			}

			if (!validId(res.exchangeOrderId) || parseDecimal(res.filledBaseQty).value < 0n || !Number.isFinite(res.feeUsdt)) {
				throw new ArbExecError("交易所订单回报无效，等待核验", 503, "invalid_order_evidence");
			}
			const exOrderId = res.exchangeOrderId;
			let anyConflict = false;
			if (res.fills && res.fills.length > 0) {
				for (const f of res.fills) {
					const ing = await this.ingestFillImmutable({
						network: intent.network,
						exchange: intent.exchange,
						accountKey: intent.accountIdentityKey,
						contractId: intent.contractId,
						exchangeFillId: f.exchangeFillId,
						exchangeOrderId: exOrderId,
						clientOrderId: intent.clientOrderId,
						positionId: intent.positionId,
						intentId: intent.intentId,
						side: intent.side,
						fillBaseQty: f.fillBaseQty,
						fillPrice: f.fillPrice,
						feeUsdt: f.feeUsdt,
						fillTimeMs: f.fillTimeMs,
						source: "submit_response",
					});
					if (ing.conflictId) anyConflict = true;
				}
			}
			await this.appendOrderEvent(this.dbHandle.client, intent, `SUBMIT_${res.status}`, {
				exchangeOrderId: exOrderId,
				filledBaseQty: res.filledBaseQty,
				feeUsdt: res.feeUsdt,
			});
			if (!anyConflict) {
				const agg = await this.aggregateImmutableFillsForIntent(intent.intentId);
				const status = this.verifiedOrderStatus(intent, res.status, res.filledBaseQty, agg.totalBaseQty);
				await this.updateLegIntentStatus(this.dbHandle.client, intent.intentId, status, {
					exchangeOrderId: exOrderId,
					filledBaseQty: agg.count > 0 ? agg.totalBaseQty : res.filledBaseQty,
					avgFillPrice: agg.count > 0 ? agg.avgPrice : res.avgFillPrice,
					feeUsdt: agg.count > 0 ? agg.totalFeeUsdt : res.feeUsdt,
				});
				return status;
			}
			await this.updateLegIntentStatus(this.dbHandle.client, intent.intentId, "UNKNOWN_OUTCOME", { lastErrorCode: "fill_conflict" });
			return "UNKNOWN_OUTCOME";
		} catch (err) {
			const msg = err instanceof Error ? err.message : "transport_exception";
			await this.appendOrderEvent(this.dbHandle.client, intent, "UNKNOWN_OUTCOME", { reason: "transport_exception", message: msg.slice(0, 120) });
			await this.updateLegIntentStatus(this.dbHandle.client, intent.intentId, "UNKNOWN_OUTCOME", { lastErrorCode: "transport_exception" });
			return "UNKNOWN_OUTCOME";
		}
	}

	private async recomputePositionFromIntents(
		positionId: string,
		conservativeRefPrice: string,
		evidence?: AccountingEvidence,
	): Promise<ArbPositionRecord> {
		return this.runGovernanceWriteTx(tx => this.projectPosition(tx, positionId, conservativeRefPrice, evidence));
	}

	private async projectPosition(
		tx: Transaction, positionId: string, conservativeRefPrice: string, evidence?: AccountingEvidence,
	): Promise<ArbPositionRecord> {
		const pos = await this.getPositionWithExec(tx, positionId);
		if (!pos) throw new ArbExecError("套利组合不存在", 404, "position_not_found");

		const intents = await this.listIntentsByPositionWithExec(tx, positionId);
		const zero = parseDecimal(0);
		let longNet = zero;
		let shortNet = zero;
		let longWorstInFlight = zero;
		let shortWorstInFlight = zero;
		let totalFee = 0;

		let hasUnknown = false;
		let hasOpenPending = false;
		let hasAnyOpenFill = false;
		let hadReductionOrClose = false;

		for (const i of intents) {
			const filled = parseDecimal(i.filledBaseQty || "0");
			const req = parseDecimal(i.requestedBaseQty || "0");
			totalFee += Number(i.feeUsdt || 0);

			if (i.intentAction === "open") {
				if (filled.value > 0n) hasAnyOpenFill = true;
				if (i.legRole === "long") longNet = addDec(longNet, filled);
				else shortNet = addDec(shortNet, filled);
			} else {
				hadReductionOrClose = true;
				if (i.legRole === "long") longNet = subDec(longNet, filled);
				else shortNet = subDec(shortNet, filled);
			}

			// P0-7: Include PARTIALLY_FILLED & INTENT_CREATED as non-terminal pending so worst-case exposure is NEVER freed early!
			if (["INTENT_CREATED", "SEND_STARTED", "ACKED", "PARTIALLY_FILLED", "CANCEL_PENDING", "UNKNOWN_OUTCOME"].includes(i.status)) {
				hasUnknown = true;
				if (i.intentAction === "open") {
					hasOpenPending = true;
					const rem = maxDec(zero, subDec(req, filled));
					if (i.legRole === "long") longWorstInFlight = addDec(longWorstInFlight, rem);
					else shortWorstInFlight = addDec(shortWorstInFlight, rem);
				}
			}
		}

		// P1-5: Check open conflicts scoped strictly to THIS position (plus unattributed global conflicts)
		const posConflictRes = await tx.execute({
			sql: `SELECT COUNT(*) AS cnt FROM arb_conflict_queue
				WHERE environment = ? AND status = 'open' AND (position_id = ? OR position_id IS NULL)`,
			args: [this.mode, positionId],
		});
		const hasConflicts = Number(posConflictRes.rows[0]?.cnt ?? 0) > 0;

		const overClosed = longNet.value < 0n || shortNet.value < 0n;
		longNet = maxDec(zero, longNet);
		shortNet = maxDec(zero, shortNet);
		const coverage = evidence
			? await verifyEvidence(tx, evidence, intents, positionId, this.nowFn(), this.riskLimits.maxQuoteAgeMs)
			: undefined;
		if (coverage) {
			coverage.conflictFree = !hasConflicts;
			if (overClosed) coverage.fills = false;
		}
		let nextPosStatus: ArbPositionStatus;
		let nextAccStatus: ArbAccountingStatus = hasConflicts ? "CONFLICT_REVIEW_REQUIRED" : pos.accountingStatus;
		let releaseActiveSlot = false;

		const refP = parseDecimal(conservativeRefPrice);
		const worstLongTotal = addDec(longNet, longWorstInFlight);
		const worstShortTotal = addDec(shortNet, shortWorstInFlight);
		const worstCombinedNotional = Number(
			decimalToNumber(mulDec(addDec(worstLongTotal, worstShortTotal), refP)).toFixed(4),
		);

		if (hasUnknown || hasOpenPending || overClosed) {
			nextPosStatus = "RECONCILING_UNKNOWN";
		} else if (longNet.value === 0n && shortNet.value === 0n) {
			if (!hasAnyOpenFill && !hadReductionOrClose) {
				nextPosStatus = "CANCELLED_VERIFIED";
				nextAccStatus = hasConflicts ? "CONFLICT_REVIEW_REQUIRED" : "RECONCILED";
				releaseActiveSlot = !hasConflicts;
			} else if (coverage && Object.values(coverage).every(Boolean)) {
				nextPosStatus = "CLOSED_RECONCILED";
				nextAccStatus = "RECONCILED";
				releaseActiveSlot = true;
			} else if (pos.positionStatus === "CLOSED_RECONCILED") {
				// Late amendments reopen financial review without reactivating an already released trade.
				nextPosStatus = pos.positionStatus;
			} else {
				nextPosStatus = "FLAT_PENDING_ACCOUNTING";
				nextAccStatus = hasConflicts ? "CONFLICT_REVIEW_REQUIRED" : "PENDING_LATE_FILLS";
			}
		} else {
			const resEval = evaluateResidualLimits(longNet, shortNet, refP, this.riskLimits.residualLimits);
			if (longNet.value > 0n && shortNet.value > 0n && resEval.passed) {
				nextPosStatus = "HEDGED_ACTIVE";
				nextAccStatus = hasConflicts ? "CONFLICT_REVIEW_REQUIRED" : "ACTIVE";
			} else {
				nextPosStatus = "IMBALANCED";
				nextAccStatus = hasConflicts ? "CONFLICT_REVIEW_REQUIRED" : "ACTIVE";
			}
		}

		const nowIso = new Date(this.nowFn()).toISOString();
		await tx.execute({
			sql: `UPDATE arb_positions SET
				version = version + 1,
				position_status = ?,
				accounting_status = ?,
				long_confirmed_base_qty = ?,
				short_confirmed_base_qty = ?,
				worst_reserved_notional_usdt = ?,
				long_worst_inflight_base_qty = ?,
				short_worst_inflight_base_qty = ?,
				realized_fee_usdt = ?,
				active_slot_key = CASE WHEN ? = 1 THEN NULL ELSE active_slot_key END,
				updated_at = ?
				WHERE position_id = ?`,
			args: [
				nextPosStatus,
				nextAccStatus,
				formatDecimal(longNet),
				formatDecimal(shortNet),
				releaseActiveSlot ? 0 : worstCombinedNotional,
				formatDecimal(longWorstInFlight),
				formatDecimal(shortWorstInFlight),
				Number(totalFee.toFixed(6)),
				releaseActiveSlot ? 1 : 0,
				nowIso,
				positionId,
			],
		});

		const updated = await this.getPositionWithExec(tx, positionId);
		if (!updated) throw new ArbExecError("套利组合不存在", 404, "position_not_found");
		if (coverage) {
			updated.accountingCoverage = coverage;
			if (intents[0]) await this.appendOrderEvent(tx, intents[0], "ACCOUNTING_VERIFICATION", {
				...coverage, throughMs: evidence?.windows[0]?.throughMs, positionStatus: nextPosStatus,
			});
		}
		return updated;
	}

	private async applyExternalPositionDelta(
		positionId: string,
		leg: "long" | "short",
		newQtyStr: string,
		externalEventId?: string,
	): Promise<void> {
		const pos = await this.getPosition(positionId);
		if (!pos) return;
		const prevQty = parseDecimal(leg === "long" ? pos.longConfirmedBaseQty : pos.shortConfirmedBaseQty);
		const nextQty = parseDecimal(newQtyStr);
		const planStored = await this.loadPlanPayload(pos.planToken);
		if (cmpDec(nextQty, prevQty) < 0) {
			const delta = subDec(prevQty, nextQty);
			const intentId = `ext_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
			const clientOrderId = `adl${(externalEventId || intentId).replace(/[^a-zA-Z0-9]/g, "").slice(0, 22)}`;
			const nowIso = new Date(this.nowFn()).toISOString();
			const isLong = leg === "long";
			await this.dbHandle.client.execute({
				sql: `INSERT INTO arb_leg_intents (
					intent_id, operation_id, position_id, leg_role, intent_action,
					exchange, network, account_identity_key, credential_generation,
					contract_id, side, position_side, tif, protective_limit_price,
					requested_native_qty, requested_base_qty, client_order_id, exchange_order_id,
					status, filled_base_qty, avg_fill_price, fee_usdt, last_error_code, created_at, updated_at
				) VALUES (?, 'external_event', ?, ?, 'reduce', ?, ?, ?, ?, ?, ?, ?, 'ioc', '0', ?, ?, ?, ?, 'FILLED', ?, NULL, 0, 'external_adl_or_liq', ?, ?)`,
				args: [
					intentId,
					pos.positionId,
					leg,
					isLong ? pos.longExchange : pos.shortExchange,
					isLong ? planStored.longNetwork : planStored.shortNetwork,
					isLong ? pos.longAccountKey : pos.shortAccountKey,
					isLong ? planStored.longBindingGen : planStored.shortBindingGen,
					isLong ? pos.longContractId : pos.shortContractId,
					isLong ? "SELL" : "BUY",
					isLong ? "LONG" : "SHORT",
					formatDecimal(delta),
					formatDecimal(delta),
					clientOrderId,
					externalEventId ?? intentId,
					formatDecimal(delta),
					nowIso,
					nowIso,
				],
			});
			await this.dbHandle.client.execute({
				sql: `INSERT INTO arb_order_events (
					event_id, environment, intent_id, position_id, exchange,
					client_order_id, exchange_order_id, event_type, detail_json, writer_epoch, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, 'EXTERNAL_ADL_REDUCTION', ?, ?, ?)`,
				args: [
					`oe_${randomUUID().replace(/-/g, "").slice(0, 14)}`,
					this.mode,
					intentId,
					pos.positionId,
					isLong ? pos.longExchange : pos.shortExchange,
					clientOrderId,
					externalEventId ?? intentId,
					JSON.stringify({ prevQty: formatDecimal(prevQty), nextQty: formatDecimal(nextQty), delta: formatDecimal(delta) }),
					this.dbHandle.writerEpoch,
					nowIso,
				],
			});
		}
		await this.recomputePositionFromIntents(positionId, planStored.alignment.worstCase?.conservativeRefPrice ?? "1");
	}

	private async updateLegIntentStatus(
		exec: SqlExecutor,
		intentId: string,
		status: ArbLegOrderStatus,
		patch: {
			exchangeOrderId?: string | null;
			filledBaseQty?: string;
			avgFillPrice?: string | null;
			feeUsdt?: number;
			lastErrorCode?: string | null;
		},
	): Promise<void> {
		const sets = ["status = ?", "updated_at = ?"];
		const args: Array<string | number | null> = [status, new Date(this.nowFn()).toISOString()];
		if (patch.exchangeOrderId !== undefined) {
			sets.push("exchange_order_id = ?");
			args.push(patch.exchangeOrderId);
		}
		if (patch.filledBaseQty !== undefined) {
			sets.push("filled_base_qty = ?");
			args.push(patch.filledBaseQty);
		}
		if (patch.avgFillPrice !== undefined) {
			sets.push("avg_fill_price = ?");
			args.push(patch.avgFillPrice);
		}
		if (patch.feeUsdt !== undefined) {
			sets.push("fee_usdt = ?");
			args.push(patch.feeUsdt);
		}
		if (patch.lastErrorCode !== undefined) {
			sets.push("last_error_code = ?");
			args.push(patch.lastErrorCode);
		}
		args.push(intentId);
		await exec.execute({
			sql: `UPDATE arb_leg_intents SET ${sets.join(", ")} WHERE intent_id = ?`,
			args,
		});
	}

	private async appendOrderEvent(
		exec: SqlExecutor,
		intent: ArbLegIntentRecord,
		eventType: string,
		detail: Record<string, unknown>,
	): Promise<void> {
		const eventId = `oe_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		await exec.execute({
			sql: `INSERT INTO arb_order_events (
				event_id, environment, intent_id, position_id, exchange,
				client_order_id, exchange_order_id, event_type, detail_json, writer_epoch, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				eventId,
				this.mode,
				intent.intentId,
				intent.positionId,
				intent.exchange,
				intent.clientOrderId,
				intent.exchangeOrderId,
				eventType,
				JSON.stringify(detail),
				this.dbHandle.writerEpoch,
				new Date(this.nowFn()).toISOString(),
			],
		});
	}

	private async recordOperatorAction(
		operatorId: string,
		action: string,
		targetId: string | null,
		beforeState: Record<string, unknown> | null,
		afterState: Record<string, unknown> | null,
	): Promise<void> {
		const actionId = `act_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		await this.dbHandle.client.execute({
			sql: `INSERT INTO arb_operator_actions (
				action_id, environment, operator_id, action, target_id,
				before_state_json, after_state_json, evidence_version, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, 'm2.2b-2', ?)`,
			args: [
				actionId,
				this.mode,
				operatorId,
				action,
				targetId,
				beforeState ? JSON.stringify(beforeState) : null,
				afterState ? JSON.stringify(afterState) : null,
				new Date(this.nowFn()).toISOString(),
			],
		});
	}

	private async recordRiskEvent(
		severity: string,
		category: string,
		exchange: ArbVenue | null,
		positionId: string | null,
		detail: Record<string, unknown>,
	): Promise<void> {
		const id = `rsk_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		await this.dbHandle.client.execute({
			sql: `INSERT INTO arb_risk_events (
				risk_event_id, environment, severity, category, exchange, position_id, detail_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [id, this.mode, severity, category, exchange, positionId, JSON.stringify(detail), new Date(this.nowFn()).toISOString()],
		});
	}
}

function hydratePositionRow(r: Record<string, unknown>): ArbPositionRecord {
	return {
		positionId: String(r.position_id),
		environment: String(r.environment) as ArbExecMode,
		economicSymbol: String(r.economic_symbol),
		longExchange: String(r.long_exchange) as ArbVenue,
		shortExchange: String(r.short_exchange) as ArbVenue,
		longAccountKey: String(r.long_account_key) as AccountIdentityKey,
		shortAccountKey: String(r.short_account_key) as AccountIdentityKey,
		longContractId: String(r.long_contract_id),
		shortContractId: String(r.short_contract_id),
		version: Number(r.version),
		positionStatus: String(r.position_status) as ArbPositionStatus,
		accountingStatus: String(r.accounting_status) as ArbAccountingStatus,
		targetBaseQty: String(r.target_base_qty),
		longConfirmedBaseQty: String(r.long_confirmed_base_qty),
		shortConfirmedBaseQty: String(r.short_confirmed_base_qty),
		worstReservedNotionalUsdt: Number(r.worst_reserved_notional_usdt),
		longWorstInFlightBaseQty: String(r.long_worst_inflight_base_qty),
		shortWorstInFlightBaseQty: String(r.short_worst_inflight_base_qty),
		realizedFeeUsdt: Number(r.realized_fee_usdt),
		realizedFundingUsdt: Number(r.realized_funding_usdt),
		dustResidualBaseQty: String(r.dust_residual_base_qty),
		planToken: String(r.plan_token),
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at),
	};
}

function hydrateIntentRow(r: Record<string, unknown>): ArbLegIntentRecord {
	return {
		intentId: String(r.intent_id),
		operationId: String(r.operation_id),
		positionId: String(r.position_id),
		legRole: String(r.leg_role) as "long" | "short",
		intentAction: String(r.intent_action) as "open" | "reduce" | "close",
		exchange: String(r.exchange) as ArbVenue,
		network: String(r.network) as "testnet" | "mainnet",
		accountIdentityKey: String(r.account_identity_key) as AccountIdentityKey,
		credentialGeneration: Number(r.credential_generation),
		contractId: String(r.contract_id),
		side: String(r.side) as "BUY" | "SELL",
		positionSide: String(r.position_side) as "LONG" | "SHORT",
		tif: "ioc",
		protectiveLimitPrice: String(r.protective_limit_price),
		requestedNativeQty: String(r.requested_native_qty),
		requestedBaseQty: String(r.requested_base_qty),
		clientOrderId: String(r.client_order_id),
		exchangeOrderId: r.exchange_order_id != null ? String(r.exchange_order_id) : null,
		status: String(r.status) as ArbLegOrderStatus,
		filledBaseQty: String(r.filled_base_qty),
		avgFillPrice: r.avg_fill_price != null ? String(r.avg_fill_price) : null,
		feeUsdt: Number(r.fee_usdt),
		lastErrorCode: r.last_error_code != null ? String(r.last_error_code) : null,
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at),
	};
}
