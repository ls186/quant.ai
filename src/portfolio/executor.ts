import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { fetchCryptoRiskAccount, CryptoRiskReadError } from "../services/cryptoRiskReads";
import {
	dispatchContext,
	positionFingerprint,
	type DispatchOutcome,
} from "../services/decisionDispatch";
import { getAccountHalt, latchAccountHalt, inspectEntryAccount, withEntryAccount, assertAccountRiskIncreaseAllowed } from "../services/accountSafety";
import { evaluateCurrentEventRisk } from "../services/eventRiskOverlay";
import {
	getAiLoopMaxLeverage,
	getAiLoopMaxPositions,
} from "../quant/quantPositionOwnership";
import { tradeExitContext } from "../quant/exitContext";
import { effectiveLocalStopPrice, writeTightenedSoftStopNote } from "../quant/softStop";
import { isPositionAutoManagePaused } from "../quant/executionContext";
import { getRuntimeNumber } from "../utils/runtimeConfig";
import { RISK_PARAMS } from "../config/riskParams";
import {
	withDecisionExecutionContext,
	requireDecisionExecutionState,
} from "../utils/decisionExecutionContext";
import { OrderNotSubmittedError } from "../services/orderSubmissionError";
import { tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { assertCryptoCrossEngineRiskBudget, submitManagedCryptoOrder } from "../services/cryptoOrderGateway";
import { freezePositionPoolSnapshot, poolPositions } from "../quant/positionPoolProof";
import { pendingQuantOrders } from "../quant/orderJournal";
import { settlePositionAddition, finalizePositionAddition } from "../quant/positionAddition";
import { readContractQuantityRules } from "../utils/orderUtils";
import { acquireAdmission, portfolioApproval, portfolioExitCheck } from "./admission";
import { readBook, exitPermission } from "./capture";
import { dayLoss } from "./loss";
import { allocate, allocateAddition, computePortfolioFallbackTakeProfit } from "./policy";
import { additionEvidence, assertWinningAdd } from "./autonomy";
import { adjudicate, type Verdict } from "./planner";
import {
	assertRevision,
	assertBookUnchanged,
	finishReservation,
	markSending,
	reserveEntry,
} from "./reservation";
import { resolvePortfolioOrder } from "./recovery";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "portfolio-executor", level: "info" });
import type { PortfolioSnapshot } from "./snapshot";
import type { LiveAccountRisk } from "../services/accountSafety";
import { assertEntryFresh, entryStep, executionReason, finalQuoteWindowMs } from "./executionDiagnostics";
import { recordRestingBudgetRejection, type BudgetFailure, type BudgetRejection } from "./budgetRejection";

async function currentEntry(
	db: Client,
	client: IExchangeClient,
	s: PortfolioSnapshot,
	v: Verdict,
	id: string,
	intent: string,
	risk: LiveAccountRisk | null,
	orderPrice: number,
	orderQty: number,
	onBudgetRejection: (evidence: BudgetRejection) => void,
) {
	const { candidate, sizing } = v.entry!;
	const q = candidate.quote;
	if (
		!risk ||
		risk.status !== "verified" ||
		risk.blockNew ||
		risk.basis !== s.account.basis ||
		Date.parse(risk.observedAt) > Date.now() ||
		!(Date.now() - Date.parse(risk.observedAt) < 30000) ||
		(await getAccountHalt(db))
	)
		throw Error("stale_account");
	const { blocks, holdings, orders } = await readBook(
		db,
		client,
		s.environment,
		s.policy,
		Date.now(),
		intent,
		v.entry?.maker ? id : "",
	);
	const otherOrderIds = new Set(s.orders.map((o) => o.id));
	const nonSelfOrders = orders.filter((o) => o.id !== id);
	const relevantNow = holdings.filter(
		(h) => (h.owner !== "quant" && h.owner !== "equity_perp") || h.symbol === q.symbol,
	);
	const relevantBefore = s.holdings.filter(
		(p) => (p.owner !== "quant" && p.owner !== "equity_perp") || p.symbol === q.symbol,
	);
	if (
		blocks.length ||
		!orders.some((o) => o.id === id && o.status === "reserved") ||
		nonSelfOrders.some(
			(o) =>
				(o.owner !== "quant" && o.owner !== "equity_perp") ||
				!otherOrderIds.has(o.id) ||
				o.symbol === q.symbol,
		) ||
		relevantNow.length !== relevantBefore.length ||
		relevantNow.some(
			(h) =>
				!relevantBefore.some(
					(p) =>
						p.uid === h.uid &&
						p.fingerprint === h.fingerprint &&
						h.owner === p.owner,
				),
		)
	)
		throw Error("book_changed");
	const [{ account: balance }, [quote, maxPositions, aiSlots, aiLeverage, event]] =
		await withEntryAccount(inspectEntryAccount(db, () => client.getFuturesAccount()), () => Promise.all([
			client.getOrderBook(q.symbol + "_USDT", 5)
				.then(book => ({ book, received: Date.now() }))
				.catch(() => { throw Error("portfolio_quote_unavailable"); }),
			getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS),
			getAiLoopMaxPositions(),
			getAiLoopMaxLeverage(),
			evaluateCurrentEventRisk("open", { client: db }),
		]));
	if (event?.action === "block") throw Error("event_blocked");
	const { book, received } = quote;
	const bid = Number(book?.bids?.[0]?.p),
		ask = Number(book?.asks?.[0]?.p);
	if (!(Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid))
		throw Error("portfolio_quote_unavailable");
	const observed = Number(book.exchangeTimestamp ?? received);
	const assertQuoteFresh = () => {
		if (!Number.isSafeInteger(observed) || Math.abs(Date.now() - observed) > finalQuoteWindowMs ||
			Date.now() - received > finalQuoteWindowMs) throw Error("portfolio_quote_stale");
	};
	assertQuoteFresh();
	const mark = q.side === "long" ? ask : bid;
	const capacity =
		Number((q.side === "long" ? book.asks : book.bids)[0].s) *
		mark *
		q.multiplier;
	if (
		!(
			bid > 0 &&
			ask >= bid &&
			mark >= candidate.range[0] &&
			mark <= candidate.range[1]
		) ||
		(book.exchangeTimestamp &&
			Math.abs(Date.now() - Number(book.exchangeTimestamp)) > 10000)
	)
		throw Error("price_changed");
	const effectiveEntry =
		q.side === "long"
			? Math.max(q.entry, orderPrice)
			: Math.min(q.entry, orderPrice);
	const liveBook = [...holdings, ...nonSelfOrders];
	const liveSpreadBps = ((ask - bid) * 20000) / (ask + bid);
	const updated = allocate(
		s.policy,
		{
			...s.account,
			dailyLoss: Math.max(
				s.account.dailyLoss,
				await dayLoss(db, s.environment, Date.now()),
			),
			equity: Math.min(s.account.equity, risk.currentEquity!),
			available: Number(balance.available),
			maxPositions,
			aiSlots,
			aiLeverage,
			held: holdings.length,
			reserved: nonSelfOrders.length,
			aiHeld: holdings.filter((p) => p.owner === "ai" || p.owner === "scanner").length,
			aiReserved: nonSelfOrders.filter((o) => o.owner === "ai").length,
			warn: risk.warn || s.account.warn,
			remainingLoss: risk.remainingLossCapacity,
		},
		liveBook,
		{
			...q,
			entry: effectiveEntry,
			capacity,
			spreadBps: liveSpreadBps,
		},
		liveBook
			.filter((p) =>
				candidate.members.some(
					(m) => m.symbol === p.symbol && m.side === p.side,
				),
			)
			.reduce((n, p) => n + p.risk, 0),
		v.plan.stance,
		s.adaptation?.knobs.riskScale ?? 1,
	);
	if (updated.ok && updated.leverage !== sizing.leverage) throw Error("portfolio_leverage_changed");
	const rejectBudget = (failures: BudgetFailure[]): never => {
		onBudgetRejection({
			stage: "recheck", symbol: q.symbol, side: q.side, execution: v.entry!.maker ? "gtx" : "ioc",
			reason: updated.ok ? "micro_drift" : updated.reason,
			requested: orderQty, allowed: updated.ok ? updated.quantity : null,
			capacity: Number.isFinite(capacity) ? capacity : null,
			spreadBps: Number.isFinite(liveSpreadBps) ? liveSpreadBps : null,
			limit: updated.ok ? updated.limits.at(-1)?.reason ?? null : null, failures,
		});
		throw Error("budget_changed");
	};
	if (!updated.ok) return rejectBudget([]);
	if (orderQty > updated.quantity) {
		// Allow bounded <= 5% micro-drift from tick/spread/equity noise during 8-15s LLM latency,
		// provided available margin and risk/exposure ceilings (+5% tolerance) remain satisfied.
		const orderNotional = orderQty * q.multiplier * effectiveEntry;
		const liveCostBps = s.policy.costBps + liveSpreadBps;
		const orderRisk =
			orderNotional *
			(Math.abs(effectiveEntry - q.stop) / effectiveEntry + liveCostBps / 10000);
		const checks: BudgetFailure[] = [
			{ check:"quantity", actual:orderQty, ceiling:updated.quantity * 1.05 },
			{ check:"available", actual:orderNotional, ceiling:updated.margins.available * updated.leverage * 0.98 },
			{ check:"gross", actual:orderNotional, ceiling:updated.margins.gross * updated.leverage * 1.05 },
			{ check:"side", actual:orderNotional, ceiling:updated.margins.side * updated.leverage * 1.05 },
			{ check:"risk", actual:orderRisk, ceiling:updated.approved * 1.05 },
		];
		// Preserve the original <= checks, including rejection of non-finite comparisons.
		const failures = checks.filter(c => !(c.actual <= c.ceiling));
		if (failures.length) rejectBudget(failures);
	}
	return assertQuoteFresh;
}
export async function executePortfolio(
	db: Client,
	client: IExchangeClient,
	s: PortfolioSnapshot,
	verdict: Verdict,
	assertCurrent: () => Promise<void>,
	risk: () => LiveAccountRisk | null,
): Promise<DispatchOutcome> {
	const check = async (forEntry: boolean) => {
		await assertCurrent();
		await assertRevision(db, s, Date.now());
		if (
			!s.exitPermission ||
			JSON.stringify(await exitPermission()) !==
				JSON.stringify(s.exitPermission)
		)
			throw Error("strategy_changed");
		const ctx = dispatchContext.getStore();
		const validSource = forEntry
			? ctx?.job.sources.length === 1 &&
				ctx.job.sources[0] === (s.signalBatch ? "scanner" : "periodic") &&
				ctx.job.symbol === "ALL"
			: Boolean(
					ctx?.job.sources.length &&
						ctx.job.sources.every((src) =>
							["alert", "periodic", "scanner"].includes(src),
						),
				);
		if (
			!ctx?.valid ||
			!ctx.leaseOwner ||
			!validSource ||
			JSON.stringify(ctx.job.options.signalBatch) !== JSON.stringify(s.signalBatch) ||
			ctx.job.options.dispatchKind !== "portfolio" ||
			ctx.job.options.epoch !== s.epoch ||
			ctx.job.options.cycle !== s.cycle ||
			ctx.job.environment !== s.environment
		)
			throw Error("lease_required");
	};
	const v = adjudicate(s, verdict.plan, Date.now());
	if (v.entry) {
		await entryStep(db,s,"preflight",Date.now());
		assertEntryFresh(s,Date.now(),finalQuoteWindowMs);
	}
	await check(Boolean(v.entry));
	const { openPositionTool, closePositionTool } = await import(
		"../tools/trading/tradeExecution"
	);
	const result = (completed: boolean, reasonCode: string): DispatchOutcome => ({
		started: true,
		completed,
		reasonCode,
		message: completed ? "组合裁决已处理" : "组合执行已阻断或等待订单核验",
	});
	if (v.entry) {
		const { candidate, sizing, maker } = v.entry;
		const q = candidate.quote;
		const fallbackTakeProfit = computePortfolioFallbackTakeProfit(
			q.side,
			q.entry,
			q.stop,
			s.adaptation?.knobs.fallbackTpR,
		);
		const id = await reserveEntry(db, s, v);
		let quoteRejection: import("./executionDiagnostics").QuoteRejection | undefined;
		let budgetRejection: BudgetRejection | undefined;
		let sent = false,
			denial = "entry_denied";
		const before = async (stage: "quote" | "leverage") => {
			try {
				await entryStep(db,s,stage,Date.now());
				await check(true);
				assertEntryFresh(s,Date.now());
			} catch (error) {
				denial = executionReason(error, "portfolio_execution_failed");
				throw new OrderNotSubmittedError(denial);
			}
		};
		try {
			await withDecisionExecutionContext(async () => {
				requireDecisionExecutionState().allowedSymbols = new Set([q.symbol]);
				const response: any = await portfolioApproval.run(
					{
						id,
						...(maker ? { resting: {cycle:s.snapshotId, epoch:s.epoch} } : {}),
						symbol: q.symbol,
						side: q.side,
						stop: q.stop,
						...(fallbackTakeProfit ? { takeProfit: fallbackTakeProfit } : {}),
						price: q.entry,
						range: [candidate.range[0], candidate.range[1]],
						quantity: sizing.quantity,
						leverage: sizing.leverage,
						beforeQuote: () => before("quote"),
						onQuoteRejection: evidence => { quoteRejection = evidence; },
						beforeLeverage: () => before("leverage"),
						beforeSend: async (intent, size, price, leverage, finalCheck) => {
							try {
								await entryStep(db,s,"recheck",Date.now());
								assertEntryFresh(s,Date.now());
								if (leverage !== sizing.leverage) throw Error("portfolio_leverage_changed");
								if (
									sent ||
									!(Math.abs(size) > 0 && Math.abs(size) <= sizing.quantity) ||
									(q.side === "long" ? size < 0 : size > 0) ||
									price < candidate.range[0] ||
									price > candidate.range[1]
								)
									throw Error("request_changed");
								const assertQuoteFresh = await currentEntry(db, client, s, v, id, intent, risk(), price, Math.abs(size),
									evidence => { budgetRejection = evidence; });
								const authorize = await finalCheck();
								await check(true);
								if (maker) {
									if (intent !== id || price !== q.entry ||
										!await (await import("../system/symbolRegistry")).isSymbolAllowed(q.symbol))
										throw Error("request_changed");
									await check(true);
									await authorize();
									assertEntryFresh(s,Date.now());
									assertQuoteFresh();
									return;
								}
								// A local cancellation may arrive during commit. Only this
								// callback knows that no transport has started yet.
								let claimed = false;
								try {
									await authorize(async guard => {
										await markSending(db, s, id, { intent, size, price, leverage }, assertQuoteFresh, guard);
										claimed = true;
									});
								} catch (error) {
									if (claimed) await finishReservation(db, id, ["sending"], "released",
										executionReason(error, "portfolio_execution_failed"));
									throw error;
								}
								sent = true;
							} catch (e) {
								denial = executionReason(e, "portfolio_execution_failed");
								throw new OrderNotSubmittedError(denial);
							}
						},
					},
					async () => maker
						? (await import("../services/restingLimitOrderService")).placeLlmRestingLimitOrder({
							symbol:q.symbol, side:q.side, limitPrice:q.entry, stopLoss:q.stop,
							...(fallbackTakeProfit ? { takeProfit: fallbackTakeProfit } : {}),
							amountUsdt:sizing.margin, leverage:sizing.leverage, timeHorizon:"medium_term",
							riskProfile:"medium_term", ttlMinutes:90, maxTtlMinutesOverride:90,
							intentNote:JSON.stringify({portfolio:id,exitPermission:s.exitPermission}),
						},{db,client})
						: openPositionTool.execute!(
							{
								symbol: q.symbol,
								side: q.side,
								amountUsdt: sizing.margin,
								leverage: sizing.leverage,
								source: "llm",
								timeHorizon: "medium_term",
								riskProfile: "medium_term",
								intentNote: "portfolio:" + id,
							} as any,
							{} as any,
						),
				);
				if (!sent && denial === "entry_denied")
					denial = executionReason(response?.reasonCode, denial);
			});
			if (sent && (await resolvePortfolioOrder(db, client, id))) {
				const { status, reason } = (
					await db.execute({
						sql: "SELECT r.status,c.reason FROM account_risk_reservations r JOIN ai_portfolio_cycles c ON c.id=r.cycle_id WHERE r.id=?",
						args: [id],
					})
				).rows[0];
				if (reason === "closed_after_fill")
					return {
						...result(false, "closed_after_fill"),
						openedPosition: false,
					};
				return {
					...result(true, String(status)),
					openedPosition: status === "settled",
					...(status === "settled" && candidate.signalId ? {openedSignalId: candidate.signalId} : {}),
					reviews: v.plan.reviews.map((r) => ({
						positionUid: r.positionUid,
						action: r.action,
						reason: r.thesis,
					})),
				};
			}
		} catch (execErr) {
			/* Below, only never-dispatched requests can be released. */
			logger.warn(
				{ reservationId: id, symbol: q.symbol, side: q.side, maker: Boolean(maker), denial, err: String((execErr as any)?.message || execErr) },
				"组合开仓/挂单执行未完成，将按未发单或挂起态收敛",
			);
		}
		if (maker) {
			// Reconcile immediately for fills racing the initial acknowledgement.
			const {syncLlmRestingOrders} = await import("../services/restingLimitOrderService");
			await syncLlmRestingOrders({db,client,onlyId:id});
			const order = (await db.execute({
				sql:"SELECT status FROM llm_resting_orders WHERE id=? AND environment=? AND decision_id=? AND owner='portfolio'",
				args:[id,s.environment,s.snapshotId],
			})).rows[0];
			if (order) {
				if (order.status === "filled" || order.status === "partially_filled")
					return { ...result(true, String(order.status)), openedPosition:true,
						...(candidate.signalId ? {openedSignalId:candidate.signalId} : {}) };
				const active = order.status === "open";
				if (order.status === "uncertain" || order.status === "preparing")
					return result(false, "receipt_pending");
				if (order.status === "failed" && denial === "budget_changed" && budgetRejection) {
					const recorded = await recordRestingBudgetRejection(db, s.environment, s.snapshotId, id, budgetRejection)
						.catch(() => false);
					if (!recorded) logger.warn("组合挂单预算复核明细未写入，保留原始失败回执");
				}
				return { ...result(active, active ? "portfolio_resting" : denial), openedPosition:false };
			}
		}
		const rejectionReceipt = !sent && !maker && denial === "portfolio_quote" && quoteRejection
			? { quoteRejection: { ...quoteRejection, symbol: q.symbol } }
			: !sent && !maker && denial === "budget_changed" && budgetRejection ? { budgetRejection } : undefined;
		if (await finishReservation(db, id, ["reserved"], "released", denial, rejectionReceipt))
			return result(false, denial);
		if (
			!(await finishReservation(
				db,
				id,
				["sending"],
				"uncertain",
				"receipt_pending",
			))
		) {
			const state = (
				await db.execute({
					sql: "SELECT status FROM account_risk_reservations WHERE id=?",
					args: [id],
				})
			).rows[0]?.status;
			if (state === "settled" || state === "released")
				return {
					...result(true, String(state)),
					openedPosition: state === "settled",
					...(state === "settled" && candidate.signalId ? {openedSignalId: candidate.signalId} : {}),
				};
		}
		await latchAccountHalt(db, "portfolio_uncertain:" + id);
		return result(false, "receipt_pending");
	}
	const claim = await db.execute({
		sql: "UPDATE ai_portfolio_cycles SET status='reviewing',updated=? WHERE id=? AND status='validated' AND proposal=?",
		args: [Date.now(), s.snapshotId, JSON.stringify(v.plan)],
	});
	if (!claim.rowsAffected) throw Error("cycle_consumed");
	await assertBookUnchanged(
		db,
		s,
		[
			...v.exits.map((exit) => s.holdings.find((h) => h.uid === exit.uid)!.symbol),
			...v.stopTightens.map((st) => st.symbol),
			...v.adds.map((ad) => ad.symbol),
		],
	);
	for (const review of v.plan.orderReviews ?? []) {
		if (review.action === "keep") continue;
		const order = s.orders.find(o => o.id === review.orderId && o.owner === "ai" && o.status === "resting");
		if (!order) throw Error("order_scope");
		const {cancelPortfolioOrder} = await import("../services/restingLimitOrderService");
		const status = await cancelPortfolioOrder(db,client,order.id,order.symbol,review.action,async () => {
			await check(true);
			const claim = await db.execute({
				sql: "UPDATE ai_portfolio_actions SET status='submitting',updated=? WHERE cycle_id=? AND target=? AND status='validated'",
				args: [Date.now(),s.snapshotId,"order:"+order.id],
			});
			if (claim.rowsAffected !== 1) throw Error("order_scope");
		});
		await db.execute({
			sql:"UPDATE ai_portfolio_actions SET status=?,updated=? WHERE cycle_id=? AND target=?",
			args:[status,Date.now(),s.snapshotId,"order:"+order.id],
		});
	}
	let complete = true;
	let needsCheck = false;
	for (const exit of v.exits) {
		const p = s.holdings.find((h) => h.uid === exit.uid)!;
		const recheck = async () => {
			await check(false);
			const current = (
				await db.execute({
					sql: "SELECT * FROM positions WHERE position_uid=?",
					args: [p.uid],
				})
			).rows[0];
			if (
				!current ||
				current.source !== "llm" ||
				isPositionAutoManagePaused(current.intent_note) ||
				positionFingerprint(current) !== exit.fingerprint ||
				!p.manageable ||
				!s.exitPermission?.allowed ||
				!p.thesis
			)
				throw new OrderNotSubmittedError("portfolio_exit_changed");
		};
		await recheck();
		const target = "position:" + p.uid;
		const attempt = await db.execute({
			sql: "UPDATE ai_portfolio_actions SET status='submitting',updated=? WHERE cycle_id=? AND target=? AND status='validated'",
			args: [Date.now(), s.snapshotId, target],
		});
		if (!attempt.rowsAffected) throw Error("exit_consumed");
		const response: any = await portfolioExitCheck.run(recheck, () =>
			tradeExitContext.run(
				{
					source: "unified_position_review",
					reason: exit.reason,
					metadata: { cycle: s.snapshotId },
					positionBasis: {
						positionUid: p.uid,
						side: p.side,
						quantity: p.quantity,
						entryPrice: p.entry,
						leverage: Number(
							dispatchContext
								.getStore()!
								.positions.find((row) => row.position_uid === p.uid)?.leverage,
						),
						partialClosePercentage: Number(
							dispatchContext
								.getStore()!
								.positions.find((row) => row.position_uid === p.uid)
								?.partial_close_percentage || 0,
						),
					},
				},
				() =>
					closePositionTool.execute!(
						{
							positionUid: p.uid,
							percentage: exit.percentage,
							force: false,
						} as any,
						{} as any,
					),
			),
		);
		let verified = false;
		if (response.success) {
			try {
				const { ensureNativeProtection } = await import(
					"../services/nativeProtection"
				);
				await ensureNativeProtection(db, client);
				const book = await readBook(
					db,
					client,
					s.environment,
					s.policy,
					Date.now(),
				);
				const remaining = book.holdings.find((row) => row.uid === p.uid);
				verified =
					!!response.orderId &&
					response.closedSize > 0 &&
					!book.blocks.includes("inventory_mismatch") &&
					Math.abs(
						(remaining?.quantity ?? 0) +
							Number(response.closedSize) -
							p.quantity,
					) < 1e-8 &&
					(!remaining || remaining.protected);
			} catch {
				/* Keep the action unresolved until the account is reconciled. */
			}
			if (!verified) await latchAccountHalt(db, "portfolio_exit:" + p.uid);
		}
		const actionStatus = verified
			? "settled"
			: response.success || response.orderId || response.state === "reconciling" || response.reasonCode === "receipt_pending" || Number(response.closedSize) > 0
				? "check_required"
				: "rejected";
		await db.execute({
			sql: "UPDATE ai_portfolio_actions SET status=?,receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
			args: [
				actionStatus,
				JSON.stringify({
					orderId: response.orderId,
					quantity: response.closedSize,
					price: response.exitPrice,
					fee: response.fee,
					intentId: response.quantOrderIntentId,
					pnl: response.pnl,
					reasonCode: verified ? undefined : response.reasonCode,
				}),
				Date.now(),
				s.snapshotId,
				target,
			],
		});
		if (!verified) {
			complete = false;
			if (actionStatus === "check_required") needsCheck = true;
			break;
		}
	}
	if (complete) {
		for (const tighten of v.stopTightens) {
			const p = s.holdings.find((h) => h.uid === tighten.uid)!;
			const target = "position:" + p.uid;
			const attempt = await db.execute({
				sql: "UPDATE ai_portfolio_actions SET status='submitting',updated=? WHERE cycle_id=? AND target=? AND status='validated'",
				args: [Date.now(), s.snapshotId, target],
			});
			if (!attempt.rowsAffected) throw Error("exit_consumed");
			const releaseExec = tryAcquireTradeExecution(p.symbol, false);
			if (!releaseExec) {
				await db.execute({
					sql: "UPDATE ai_portfolio_actions SET status='rejected',receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
					args: [
						JSON.stringify({ reasonCode: "execution_busy", tier: tighten.tier, targetStop: tighten.targetStop }),
						Date.now(),
						s.snapshotId,
						target,
					],
				});
				continue;
			}
			let oldStop = Number(p.stop ?? 0);
			let wroteDb = false;
			try {
				await check(false);
				const current = (
					await db.execute({
						sql: "SELECT * FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0",
						args: [p.uid],
					})
				).rows[0];
				if (
					!current ||
					current.source !== "llm" ||
					isPositionAutoManagePaused(current.intent_note) ||
					positionFingerprint(current) !== tighten.fingerprint ||
					!p.manageable
				) {
					throw new OrderNotSubmittedError("portfolio_exit_changed");
				}
				const nativeStop = Number(current.stop_loss ?? 0);
				const long = p.side === "long";
				oldStop = effectiveLocalStopPrice(p.side, nativeStop, current.intent_note) ?? nativeStop;
				const strictlyTighter =
					!(oldStop > 0) ||
					(long ? tighten.targetStop > oldStop + 1e-8 : tighten.targetStop < oldStop - 1e-8);
				const contract = `${p.symbol}_USDT`;
				const book = await client.getOrderBook(contract, 5);
				const bid = Number(book?.bids?.[0]?.p ?? 0);
				const ask = Number(book?.asks?.[0]?.p ?? 0);
				if (!(bid > 0 && ask >= bid && Number.isFinite(ask))) throw new OrderNotSubmittedError("price_changed");
				const liveMark = long ? bid : ask;
				const safelyBuffered = long
					? tighten.targetStop <= liveMark * 0.9985
					: tighten.targetStop >= liveMark * 1.0015;
				if (!strictlyTighter || !safelyBuffered) {
					await db.execute({
						sql: "UPDATE ai_portfolio_actions SET status='rejected',receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
						args: [
							JSON.stringify({
								reasonCode: !strictlyTighter ? "stop_not_tighter" : "price_changed",
								tier: tighten.tier,
								oldStop,
								targetStop: tighten.targetStop,
								liveMark,
							}),
							Date.now(),
							s.snapshotId,
							target,
						],
					});
					continue;
				}
				await check(false);
				const supportsAtomicAmend = typeof client.amendProtectiveStop === "function";
				if (!supportsAtomicAmend && nativeStop > 0) {
					// Exchange does not support atomic stop amendment (Binance / Gate): preserve the
					// verified exchange native STOP_MARKET anchor and layer the tightened stop in
					// intent_note.softStopLoss (monitored locally by stopLossMonitor) without latching halt.
					const tx = await db.transaction("write");
					try {
						const fresh = (await tx.execute({
							sql: "SELECT * FROM positions WHERE position_uid=? AND source='llm' AND ABS(quantity)>0",
							args: [p.uid],
						})).rows[0];
						if (!fresh || positionFingerprint(fresh) !== tighten.fingerprint ||
							isPositionAutoManagePaused(fresh.intent_note))
							throw new OrderNotSubmittedError("portfolio_position_changed");
						const softNote = writeTightenedSoftStopNote(
							fresh.intent_note,
							p.side,
							tighten.targetStop,
							`portfolio_tighten_${tighten.tier}`,
						);
						const changed = await tx.execute({
							sql: "UPDATE positions SET intent_note=? WHERE position_uid=? AND stop_loss IS ? AND ABS(quantity)>0",
							args: [softNote, p.uid, current.stop_loss],
						});
						if (changed.rowsAffected !== 1) throw new OrderNotSubmittedError("portfolio_position_changed");
						await tx.commit();
					} finally {
						tx.close();
					}
					await db.execute({
						sql: "UPDATE ai_portfolio_actions SET status='settled',receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
						args: [
							JSON.stringify({
								mode: "soft_stop_layered",
								tier: tighten.tier,
								nativeStop,
								oldStop,
								newStop: tighten.targetStop,
								stopPrice: tighten.targetStop,
							}),
							Date.now(),
							s.snapshotId,
							target,
						],
					});
					continue;
				}
				// No network I/O inside the writer transaction. Recheck the full fingerprint
				// after the quote read, including quantity, management flags and protection.
				const tx = await db.transaction("write");
				try {
					const fresh = (await tx.execute({
						sql: "SELECT * FROM positions WHERE position_uid=? AND source='llm' AND ABS(quantity)>0",
						args: [p.uid],
					})).rows[0];
					if (!fresh || positionFingerprint(fresh) !== tighten.fingerprint ||
						isPositionAutoManagePaused(fresh.intent_note))
						throw new OrderNotSubmittedError("portfolio_position_changed");
					const changed = await tx.execute({
						sql: "UPDATE positions SET stop_loss=? WHERE position_uid=? AND stop_loss IS ? AND ABS(quantity)>0",
						args: [tighten.targetStop, p.uid, current.stop_loss],
					});
					if (changed.rowsAffected !== 1) throw new OrderNotSubmittedError("portfolio_position_changed");
					wroteDb = true;
					await tx.commit();
				} finally {
					tx.close();
				}
				const { ensureNativeProtection } = await import("../services/nativeProtection");
				await ensureNativeProtection(db, client);
				const refreshed = await readBook(db, client, s.environment, s.policy, Date.now());
				const updated = refreshed.holdings.find((row) => row.uid === p.uid);
				const stopVerified = Boolean(
					updated &&
						updated.protected &&
						updated.stop !== null &&
						Math.abs(updated.stop - tighten.targetStop) <= Math.max(tighten.targetStop * 1e-4, 1e-8),
				);
				if (!stopVerified) {
					await latchAccountHalt(db, "portfolio_stop:" + p.uid);
					await db.execute({
						sql: "UPDATE ai_portfolio_actions SET status='check_required',receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
						args: [
							JSON.stringify({
								tier: tighten.tier,
								oldStop,
								newStop: tighten.targetStop,
								reasonCode: "stop_unverified",
							}),
							Date.now(),
							s.snapshotId,
							target,
						],
					});
					complete = false;
					needsCheck = true;
					break;
				}
				await db.execute({
					sql: "UPDATE ai_portfolio_actions SET status='settled',receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
					args: [
						JSON.stringify({
							tier: tighten.tier,
							oldStop,
							newStop: tighten.targetStop,
							stopPrice: tighten.targetStop,
						}),
						Date.now(),
						s.snapshotId,
						target,
					],
				});
			} catch (err) {
				if (wroteDb) {
					await latchAccountHalt(db, "portfolio_stop:" + p.uid).catch(() => {});
				}
				await db.execute({
					sql: "UPDATE ai_portfolio_actions SET status=?,receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
					args: [
						wroteDb ? "check_required" : "rejected",
						JSON.stringify({
							tier: tighten.tier,
							oldStop,
							targetStop: tighten.targetStop,
							reasonCode: err instanceof Error ? err.message : String(err),
						}),
						Date.now(),
						s.snapshotId,
						target,
					],
				});
				if (wroteDb) {
					complete = false;
					needsCheck = true;
					break;
				}
			} finally {
				releaseExec();
			}
		}
	}
	if (complete) {
		for (const add of v.adds) {
			const p = s.holdings.find((h) => h.uid === add.uid)!;
			const target = "position:" + p.uid;
			const attempt = await db.execute({
				sql: "UPDATE ai_portfolio_actions SET status='submitting',updated=? WHERE cycle_id=? AND target=? AND status='validated'",
				args: [Date.now(), s.snapshotId, target],
			});
			if (!attempt.rowsAffected) throw Error("exit_consumed");
			const releaseExec = tryAcquireTradeExecution(p.symbol, true);
			if (!releaseExec) {
				await db.execute({
					sql: "UPDATE ai_portfolio_actions SET status='rejected',receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
					args: [
						JSON.stringify({ reasonCode: "execution_busy", scale: add.scale }),
						Date.now(),
						s.snapshotId,
						target,
					],
				});
				continue;
			}
			let admission: Awaited<ReturnType<typeof acquireAdmission>> | undefined;
			let intentId: string | undefined;
			let confirmed: Awaited<ReturnType<typeof settlePositionAddition>> | undefined;
			let linkedIntent = false;
			try {
				await check(false);
				const liveRisk = risk();
				if (
					!liveRisk ||
					liveRisk.status !== "verified" ||
					liveRisk.blockNew ||
					liveRisk.basis !== s.account.basis ||
					Date.parse(liveRisk.observedAt) > Date.now() ||
					!(Date.now() - Date.parse(liveRisk.observedAt) < 30000) ||
					(await getAccountHalt(db))
				) {
					throw new OrderNotSubmittedError("stale_account");
				}
				const event = await evaluateCurrentEventRisk("open", { client: db });
				if (event?.action === "block") throw new OrderNotSubmittedError("event_blocked");
				admission = await acquireAdmission(db, "portfolio_add");
				const current = (
					await db.execute({
						sql: "SELECT * FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0",
						args: [p.uid],
					})
				).rows[0];
				if (
					!current ||
					current.source !== "llm" ||
					isPositionAutoManagePaused(current.intent_note) ||
					positionFingerprint(current) !== add.fingerprint ||
					!p.manageable
				) {
					throw new OrderNotSubmittedError("portfolio_exit_changed");
				}
				const contract = `${p.symbol}_USDT`;
				const [{ account: balance }, [liveBookState, ob, info, maxPositions, aiSlots, aiLeverage]] =
					await withEntryAccount(inspectEntryAccount(db, () => client.getFuturesAccount()), () => Promise.all([
						readBook(db, client, s.environment, s.policy, Date.now()),
						client.getOrderBook(contract, 5),
						client.getContractInfo(contract),
						getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS),
						getAiLoopMaxPositions(),
						getAiLoopMaxLeverage(),
					]));
				if (liveBookState.blocks.length) throw new OrderNotSubmittedError("book_changed");
				const bid = Number(ob?.bids?.[0]?.p ?? 0);
				const ask = Number(ob?.asks?.[0]?.p ?? 0);
				if (!(bid > 0 && ask >= bid)) throw new OrderNotSubmittedError("price_changed");
				const long = p.side === "long";
				assertWinningAdd(p, bid, ask, s.adaptation?.knobs.pyramidAddMinR);
				const liveEntry = long ? ask : bid;
				const liveSpreadBps = ((ask - bid) * 20000) / (ask + bid);
				const stopSafe = long
					? add.newStop <= bid * 0.997 && add.newStop < liveEntry
					: add.newStop >= ask * 1.003 && add.newStop > liveEntry;
				if (!stopSafe || liveSpreadBps > s.policy.maxSpreadBps) {
					throw new OrderNotSubmittedError("price_changed");
				}
				const rules = readContractQuantityRules(info, "market");
				const liveCapacity =
					Number((long ? ob.asks?.[0]?.s : ob.bids?.[0]?.s) ?? 0) *
					liveEntry *
					rules.multiplier;
				const liveHolding = liveBookState.holdings.find((h) => h.uid === p.uid);
				if (!liveHolding || !liveHolding.protected) {
					throw new OrderNotSubmittedError("book_changed");
				}
				const liveBook = [...liveBookState.holdings, ...liveBookState.orders];
				const liveOpt = allocateAddition(
					s.policy,
					{
						...s.account,
						dailyLoss: Math.max(
							s.account.dailyLoss,
							await dayLoss(db, s.environment, Date.now()),
						),
						equity: Math.min(s.account.equity, liveRisk.currentEquity!),
						available: Number(balance.available),
						maxPositions,
						aiSlots,
						aiLeverage,
						held: liveBookState.holdings.length,
						reserved: liveBookState.orders.length,
						aiHeld: liveBookState.holdings.filter(
							(h) => h.owner === "ai" || h.owner === "scanner",
						).length,
						aiReserved: liveBookState.orders.filter((o) => o.owner === "ai").length,
						warn: liveRisk.warn || s.account.warn,
						remainingLoss: liveRisk.remainingLossCapacity,
					},
					liveBook,
					{
						symbol: p.symbol,
						side: p.side,
						quantity: liveHolding.quantity,
						notional: liveHolding.notional,
						leverage: add.leverage,
						addCount: Math.max(0, Math.floor(Number(current.pyramid_layer_index ?? 0))),
					},
					{
						symbol: p.symbol,
						side: p.side,
						entry: liveEntry,
						stop: add.newStop,
						capacity: liveCapacity,
						step: rules.step,
						min: rules.min,
						max: rules.max,
						multiplier: rules.multiplier,
						minNotional: Math.max(0, Number(info?.minNotional ?? info?.min_notional ?? 5)) || 5,
						spreadBps: liveSpreadBps,
					},
					add.groupUsed,
					2,
					s.adaptation?.knobs.riskScale ?? 1,
				);
				const liveSlice = liveOpt?.scales?.[add.scale];
				if (!liveOpt || !liveSlice || liveSlice.quantity <= 0) {
					throw new OrderNotSubmittedError("budget_changed");
				}
				const finalQty = Math.min(add.quantity, liveSlice.quantity);
				const finalMargin = (finalQty * rules.multiplier * liveEntry) / add.leverage;
				const crossBudget = await assertCryptoCrossEngineRiskBudget({
					db,
					client,
					symbol: p.symbol,
					side: p.side,
					accountSnapshot: await assertAccountRiskIncreaseAllowed(db, () => fetchCryptoRiskAccount(client)),
					requiredMarginUsdt: finalMargin,
					notionalUsdt: finalMargin * add.leverage,
					channel: "portfolio",
				});
				if (!crossBudget.allowed) {
					throw new OrderNotSubmittedError(crossBudget.reasonCode || "budget_changed");
				}
				const pool = await freezePositionPoolSnapshot(
					db,
					client,
					await poolPositions(db, p.symbol, p.side),
				);
				const maxMargin = Math.max(add.margin, finalMargin) * 1.05;
					const supportsAtomicAmendForAdd = typeof client.amendProtectiveStop === "function";
				const hasNativeStopForAdd = Number.isFinite(Number(current.stop_loss)) && Number(current.stop_loss) > 0;
				const deferTightenToSoftStop = !supportsAtomicAmendForAdd && hasNativeStopForAdd;
				const managed = await submitManagedCryptoOrder({
					db,
					client,
					symbol: p.symbol,
					action: "open",
					execution: pool.environment.network,
					environmentId: pool.environment.id,
					request: {
						contract,
						size: long ? finalQty : -finalQty,
						price: 0,
						expectedLeverage: add.leverage,
					},
					context: {
						position: current,
						positionAddition: {
							version: 1,
							pool,
							expiresAt: Date.now() + 60_000,
							maxMargin,
							persistLayer: true,
							reason: "portfolio_add",
							tightenStopLoss: add.newStop,
						},
					},
					admission,
					onPrepared: (id) => { intentId = id; },
					// The journal aborts prepared orders if this link cannot be persisted.
					beforeSubmit: async () => {
						if (linkedIntent) return;
						const linked = await db.execute({
							sql: "UPDATE ai_portfolio_actions SET intent_id=? WHERE cycle_id=? AND target=? AND action='add' AND status='submitting' AND intent_id IS NULL",
							args: [intentId!, s.snapshotId, target],
						});
						if (linked.rowsAffected !== 1) throw new OrderNotSubmittedError("portfolio_position_changed");
						linkedIntent = true;
					},
					beforeTransport: async () => {
						await assertAccountRiskIncreaseAllowed(db, () => fetchCryptoRiskAccount(client), finalMargin);
						await admission!.check();
						await check(false);
						const latest = await client.getOrderBook(contract, 5);
						const exitBid = Number(latest?.bids?.[0]?.p);
						const exitAsk = Number(latest?.asks?.[0]?.p);
						assertWinningAdd(p, exitBid, exitAsk, s.adaptation?.knobs.pyramidAddMinR);
						const fresh = (await db.execute({
							sql: "SELECT * FROM positions WHERE position_uid=? AND source='llm' AND ABS(quantity)>0",
							args: [p.uid],
						})).rows[0];
						if (!fresh || positionFingerprint(fresh) !== add.fingerprint || isPositionAutoManagePaused(fresh.intent_note))
							throw new OrderNotSubmittedError("portfolio_position_changed");
						if ((exitAsk-exitBid)*20000/(exitAsk+exitBid) > s.policy.maxSpreadBps ||
							(long ? add.newStop > exitBid*0.997 : add.newStop < exitAsk*1.003))
							throw new OrderNotSubmittedError("price_changed");
						await admission!.check();
						await check(false);
					},
				});
				if (managed.unfilled) {
					await db.execute({
						sql: "UPDATE ai_portfolio_actions SET status='rejected',receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
						args: [
							JSON.stringify({
								orderId: managed.orderId,
								intentId: managed.intentId,
								reasonCode: "unfilled",
								scale: add.scale,
							}),
							Date.now(),
							s.snapshotId,
							target,
						],
					});
					continue;
				}
				const intent = (await pendingQuantOrders(db, p.symbol)).find(
					(row) => row.client_order_id === managed.intentId,
				)!;
				const fill = await settlePositionAddition(
					db,
					client,
					intent,
					managed.orderId,
					managed.filledSize,
				);
				confirmed = fill;
				const nativeSynced = await finalizePositionAddition(db, client, intent, fill);
				if (nativeSynced && deferTightenToSoftStop && Number.isFinite(add.newStop) && add.newStop > 0) {
					const latestAddRow = (await db.execute({
						sql: "SELECT intent_note FROM positions WHERE position_uid=? AND ABS(quantity)>0 LIMIT 1",
						args: [p.uid],
					})).rows[0];
					if (latestAddRow) {
						const softNote = writeTightenedSoftStopNote(latestAddRow.intent_note, p.side, add.newStop, "portfolio_add_breakeven");
						await db.execute({
							sql: "UPDATE positions SET intent_note=? WHERE position_uid=? AND ABS(quantity)>0",
							args: [softNote, p.uid],
						});
					}
				}
				// A failed native sync already latched its own halt. Preserve its
				// diagnostic and let receipt recovery perform the next fresh read.
				const afterBook = nativeSynced ? await readBook(db, client, s.environment, s.policy, Date.now()) : undefined;
				const afterPos = afterBook?.holdings.find((row) => row.uid === p.uid);
				const addVerified = Boolean(
					afterBook &&
						afterPos &&
						afterPos.protected && afterPos.symbol === p.symbol && afterPos.side === p.side &&
						afterPos.stop && (long ? afterPos.stop >= add.newStop : afterPos.stop <= add.newStop) &&
						!afterBook.blocks.includes("inventory_mismatch"),
				);
				if (nativeSynced && !addVerified) {
					await latchAccountHalt(db, `portfolio_add:${p.symbol}:${managed.intentId}`);
				}
				await db.execute({
					sql: "UPDATE ai_portfolio_actions SET status=?,receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
					args: [
						addVerified ? "settled" : "check_required",
						JSON.stringify({
							orderId: managed.orderId,
							intentId: managed.intentId,
							scale: add.scale,
							state: "filled",
							reasonCode: addVerified ? undefined : "protection_pending",
							quantity: fill.quantity,
							price: fill.price,
							fee: fill.fee,
							layer: fill.nextLayer,
							stopPrice: addVerified ? afterPos?.stop : undefined,
						}),
						Date.now(),
						s.snapshotId,
						target,
					],
				});
				if (!addVerified) {
					complete = false;
					needsCheck = true;
					break;
				}
			} catch (err) {
				const evidence = intentId
					? await additionEvidence(db, s.environment, p.uid, intentId).catch(() => undefined)
					: undefined;
				const filled = confirmed ? {
					state: "filled", orderId: confirmed.orderId, quantity: confirmed.quantity,
					price: confirmed.price, fee: confirmed.fee, layer: confirmed.nextLayer,
				} : evidence?.fill;
				const needsRecon = !!filled || (!!intentId && !["prepared","unfilled","aborted"].includes(evidence?.status ?? ""));
				if (needsRecon) {
					await latchAccountHalt(db, `${confirmed ? "portfolio_add" : "unknown_add_order"}:${p.symbol}:${intentId}`).catch(
						() => {},
					);
				}
				await db.execute({
					sql: "UPDATE ai_portfolio_actions SET status=?,receipt=?,updated=? WHERE cycle_id=? AND target=? AND status='submitting'",
					args: [
						needsRecon ? "check_required" : "rejected",
						JSON.stringify({
							intentId,
							scale: add.scale,
							...filled,
							reasonCode: filled ? "protection_pending" :
								needsRecon
									? "receipt_pending"
									: err instanceof CryptoRiskReadError ? err.reasonCode : err instanceof Error
										? err.message
										: String(err),
						}),
						Date.now(),
						s.snapshotId,
						target,
					],
				});
				if (needsRecon) {
					complete = false;
					needsCheck = true;
					break;
				}
			} finally {
				await admission?.release().catch(() => {});
				releaseExec();
			}
		}
	}
	await db.execute({
		sql: "UPDATE ai_portfolio_cycles SET status=?,updated=? WHERE id=?",
		args: [complete ? "reviewed" : needsCheck ? "check_required" : "failed", Date.now(), s.snapshotId],
	});
	return {
		...result(complete, "portfolio_review"),
		reviews: complete
			? v.plan.reviews.map((r) => ({
					positionUid: r.positionUid,
					action: r.action,
					reason: r.thesis,
				}))
			: [],
	};
}
