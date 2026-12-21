import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import {
	dispatchContext,
	positionFingerprint,
	type DispatchOutcome,
} from "../services/decisionDispatch";
import { getAccountHalt, latchAccountHalt } from "../services/accountSafety";
import { evaluateCurrentEventRisk } from "../services/eventRiskOverlay";
import {
	getAiLoopMaxLeverage,
	getAiLoopMaxPositions,
} from "../quant/quantPositionOwnership";
import { tradeExitContext } from "../quant/exitContext";
import { isPositionAutoManagePaused } from "../quant/executionContext";
import { getRuntimeNumber } from "../utils/runtimeConfig";
import { RISK_PARAMS } from "../config/riskParams";
import {
	withDecisionExecutionContext,
	requireDecisionExecutionState,
} from "../utils/decisionExecutionContext";
import { OrderNotSubmittedError } from "../services/orderSubmissionError";
import { portfolioApproval, portfolioExitCheck } from "./admission";
import { readBook, exitPermission } from "./capture";
import { dayLoss } from "./loss";
import { allocate, computePortfolioFallbackTakeProfit } from "./policy";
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
	const [balance, book, maxPositions, aiSlots, aiLeverage, event] =
		await Promise.all([
			client.getFuturesAccount(),
			client.getOrderBook(q.symbol + "_USDT", 5),
			getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS),
			getAiLoopMaxPositions(),
			getAiLoopMaxLeverage(),
			evaluateCurrentEventRisk("open", { client: db }),
		]);
	if (event?.action === "block") throw Error("event_blocked");
	const bid = Number(book.bids[0].p),
		ask = Number(book.asks[0].p);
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
	);
	if (!updated.ok || updated.leverage !== sizing.leverage)
		throw Error("budget_changed");
	if (orderQty > updated.quantity) {
		// Allow bounded <= 5% micro-drift from tick/spread/equity noise during 8-15s LLM latency,
		// provided available margin and risk/exposure ceilings (+5% tolerance) remain satisfied.
		const orderNotional = orderQty * q.multiplier * effectiveEntry;
		const liveCostBps = s.policy.costBps + liveSpreadBps;
		const orderRisk =
			orderNotional *
			(Math.abs(effectiveEntry - q.stop) / effectiveEntry + liveCostBps / 10000);
		const microDriftOk =
			orderQty <= updated.quantity * 1.05 &&
			orderNotional <= updated.margins.available * updated.leverage * 0.98 &&
			orderNotional <= updated.margins.gross * updated.leverage * 1.05 &&
			orderNotional <= updated.margins.side * updated.leverage * 1.05 &&
			orderRisk <= updated.approved * 1.05;
		if (!microDriftOk) throw Error("budget_changed");
	}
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
		);
		const id = await reserveEntry(db, s, v);
		let sent = false,
			denial = "entry_denied";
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
						beforeLeverage: () => check(true),
						beforeSend: async (intent, size, price, leverage) => {
							try {
								if (
									sent ||
									!(Math.abs(size) > 0 && Math.abs(size) <= sizing.quantity) ||
									leverage !== sizing.leverage ||
									(q.side === "long" ? size < 0 : size > 0) ||
									price < candidate.range[0] ||
									price > candidate.range[1]
								)
									throw Error("request_changed");
								await currentEntry(
									db,
									client,
									s,
									v,
									id,
									intent,
									risk(),
									price,
									Math.abs(size),
								);
								await check(true);
								if (maker) {
									if (intent !== id || price !== q.entry ||
										!await (await import("../system/symbolRegistry")).isSymbolAllowed(q.symbol))
										throw Error("request_changed");
									await check(true);
									return;
								}
								await markSending(db, s, id, { intent, size, price, leverage });
								sent = true;
							} catch (e) {
								if (e instanceof Error && /^(budget_changed|request_changed|stale_account|book_changed|event_blocked|price_changed|strategy_changed|lease_required)$/.test(e.message))
									denial = e.message;
								throw new OrderNotSubmittedError(e);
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
				if (
					!sent && denial === "entry_denied" &&
					typeof response?.reasonCode === "string" &&
					/^[a-z_]{1,64}$/.test(response.reasonCode)
				)
					denial = response.reasonCode;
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
				return { ...result(active, active ? "portfolio_resting" : denial), openedPosition:false };
			}
		}
		if (await finishReservation(db, id, ["reserved"], "released", denial))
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
		v.exits.map((exit) => s.holdings.find((h) => h.uid === exit.uid)!.symbol),
	);
	for (const review of v.plan.orderReviews ?? []) {
		if (review.action === "keep") continue;
		const order = s.orders.find(o => o.id === review.orderId && o.owner === "ai" && o.status === "resting");
		if (!order) throw Error("order_scope");
		const {cancelPortfolioOrder} = await import("../services/restingLimitOrderService");
		const status = await cancelPortfolioOrder(db,client,order.id,order.symbol,review.action,()=>check(true));
		await db.execute({
			sql:"UPDATE ai_portfolio_actions SET status=?,updated=? WHERE cycle_id=? AND target=?",
			args:[status,Date.now(),s.snapshotId,"order:"+order.id],
		});
	}
	let complete = true;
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
					reason: "portfolio_" + p.exitEvidence,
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
					reasonCode: response.reasonCode,
				}),
				Date.now(),
				s.snapshotId,
				target,
			],
		});
		if (!verified) {
			complete = false;
			break;
		}
	}
	await db.execute({
		sql: "UPDATE ai_portfolio_cycles SET status=?,updated=? WHERE id=?",
		args: [complete ? "reviewed" : "check_required", Date.now(), s.snapshotId],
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
