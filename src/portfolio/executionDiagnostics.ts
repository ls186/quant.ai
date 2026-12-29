import { CryptoRiskReadError, isCryptoRiskReadCode } from "../services/cryptoRiskReads";
import { getExchangeCapabilities } from "../services/exchangeCapabilities";
import type { Client } from "@libsql/client";
import { freshSignals } from "../scanner/portfolioSignals";
import type { PortfolioSnapshot } from "./snapshot";

// Never persist exception text, an exchange response, or model output as a failure code.
const codes = [
	"portfolio_execution_unavailable",
	"portfolio_execution_failed",
	"portfolio_changed",
	"portfolio_signal_expired",
	"portfolio_plan_expired",
	"portfolio_entry_deadline",
	"portfolio_quote_unavailable",
	"portfolio_quote_stale",
	"portfolio_quote",
	"portfolio_price_changed",
	"portfolio_leverage_changed",
	"portfolio_execution_type",
	"portfolio_scope",
	"portfolio_inventory_changed",
	"portfolio_exit_changed",
	"execution_scope_changed",
	"strategy_changed",
	"lease_required",
	"budget_changed",
	"request_changed",
	"stale_account",
	"book_changed",
	"event_blocked",
	"price_changed",
	"stale_plan",
	"account_safety_blocked",
	"risk_writer_busy",
	"risk_writer_expired",
	"risk_reservation_pending",
	"action_pending",
	"quant_pending",
	"resting_pending",
	"reservation_unavailable",
	"execution_busy",
	"symbol_action_busy",
	"invalid_amount",
	"invalid_leverage",
	"shared_leverage_limit",
	"trade_state_check_failed",
	"conditional_orders_unsupported",
	"conditional_orders_unknown",
	"conditional_orders_invalid",
	"conditional_without_position",
	"conditional_ownership_unverified",
	"entry_denied",
	"check_failed",
	"risk_budget_exceeded",
	"final_exposure_limit",
	"order_busy",
	"order_scope",
	"open_execution_error",
	"open_execution_uncertain",
	"post_only_rejected",
	"protected",
	"unfilled",
	"closed_after_fill",
	"receipt_pending",
	"pending_reconciliation",
	"interrupted",
	"expired_before_send",
	"portfolio_review_incomplete",
	"portfolio_exit_unverified",
	"portfolio_cancel",
	"portfolio_reprice",
	"ttl_expired",
	"price_ran_away",
	"structure_invalidated",
	"portfolio_disabled",
];
export function executionReason(error: unknown, fallback: string) {
	const code = error instanceof CryptoRiskReadError ? error.reasonCode : error instanceof Error ? error.message : error;
	if (isCryptoRiskReadCode(code)) return code;
	return typeof code === "string" && codes.includes(code) ? code : fallback;
}

// Leave one final quote-verification window for entry checks. A position review or
// cancellation retains its original deadline, including when triggered by a scan.
export const finalQuoteWindowMs = 5_000;
export function expiryReason(s: PortfolioSnapshot, now: number) {
	if (s.signalBatch && !freshSignals(s.signalBatch, now))
		return "portfolio_signal_expired";
	if (!Number.isSafeInteger(now) || now < s.asOf || now >= s.expiresAt)
		return "portfolio_plan_expired";
	return null;
}
export function assertEntryFresh(
	s: PortfolioSnapshot,
	now: number,
	reserveMs = 0,
) {
	const reason = expiryReason(s, now);
	if (reason) throw Error(reason);
	if (s.expiresAt - now <= reserveMs) throw Error("portfolio_entry_deadline");
}

// Stored only with an atomic reserved -> released transition. receivedAt is
// the local receipt time of the actual book used (possibly cached).
export type QuoteRejection = {
	stage: "before_submission";
	side: "long" | "short";
	bookSide: "ask" | "bid";
	price: number;
	receivedAt: number;
	blockedAt: number;
	snapshotPrice: number;
	low: number;
	high: number;
};

export function portfolioQuoteBlock(
	approval: { price: number; leverage: number; range?: readonly number[] },
	input: {
		exchange: string;
		executionType: string;
		source: string;
		side: string;
		price: number;
		leverage: number;
	},
) {
	const capabilities = getExchangeCapabilities(input.exchange);
	// The portfolio's risk budget is denominated in USDT principal.
	if (!capabilities.supportsUsdtPrincipalRiskLedger || !capabilities.supportsProtectedIoc ||
		input.executionType !== "protected_ioc")
		return {
			reasonCode: "portfolio_execution_type",
			message: "组合保护限价执行方式不可用",
		};
	if (input.leverage !== approval.leverage)
		return {
			reasonCode: "portfolio_leverage_changed",
			message: "组合授权杠杆已变化",
		};
	if (
		input.source !== "orderbook" ||
		!Number.isFinite(input.price) ||
		input.price <= 0
	)
		return {
			reasonCode: "portfolio_quote_unavailable",
			message: "组合执行盘口不可核验",
		};
	if (
		approval.range ? input.price < approval.range[0] || input.price > approval.range[1] : input.side === "long"
			? input.price > approval.price
			: input.price < approval.price
	)
		return {
			reasonCode: approval.range ? "portfolio_quote" : "portfolio_price_changed",
			message: "组合最新报价超过授权限价",
		};
	return null;
}

// One row per distinct transition. Repeated recovery probes cannot grow the journal.
// Keep terminal events in the transaction that changes the action, including GTX
// fills projected by the resting-order trigger and exits reconciled after restart.
export const executionDiagnosticsSchema = `
	CREATE TABLE IF NOT EXISTS ai_portfolio_execution_steps(
		cycle_id TEXT NOT NULL, target TEXT NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL,
		reason TEXT, observed_at INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL, signal_age_ms INTEGER,
		PRIMARY KEY(cycle_id,target,stage,status));
	CREATE INDEX IF NOT EXISTS portfolio_action_recovery ON ai_portfolio_actions(status,action,cycle_id)
		WHERE status IN ('validated','submitting','check_required');
	CREATE TRIGGER IF NOT EXISTS portfolio_execution_step_v1
	AFTER UPDATE OF status ON ai_portfolio_actions
	WHEN NEW.status<>OLD.status AND NEW.action IN ('select','reduce','close','cancel','reprice','add','tighten_stop')
	BEGIN
		INSERT OR IGNORE INTO ai_portfolio_execution_steps
		SELECT NEW.cycle_id,NEW.target,
			CASE WHEN NEW.status='reserved' THEN 'reservation'
				WHEN NEW.status IN ('sending','submitting','resting') THEN 'submission'
				WHEN NEW.status IN ('rejected','expired','released','failed') AND OLD.status IN ('validated','reserved')
					THEN COALESCE((SELECT stage FROM ai_portfolio_execution_steps
						WHERE cycle_id=NEW.cycle_id AND target=NEW.target ORDER BY rowid DESC LIMIT 1),'validation')
				ELSE 'reconciliation' END,
			NEW.status,
			CASE WHEN NEW.status='uncertain' THEN 'receipt_pending'
				WHEN c.reason IN ('${codes.join("','")}') THEN c.reason
				WHEN NEW.status='failed' THEN 'entry_denied'
				WHEN NEW.status='check_required' THEN 'pending_reconciliation'
				WHEN NEW.status='rejected' THEN 'portfolio_execution_failed' END,
			NEW.updated,MAX(0,NEW.updated-c.as_of),
			NEW.updated-json_extract(CASE WHEN json_valid(c.snapshot) THEN c.snapshot END,'$.signalBatch.closedAt')
		FROM ai_portfolio_cycles c WHERE c.id=NEW.cycle_id;
	END;
	CREATE TRIGGER IF NOT EXISTS portfolio_execution_cleanup_v1
	AFTER DELETE ON ai_portfolio_cycles BEGIN
		DELETE FROM ai_portfolio_execution_steps WHERE cycle_id=OLD.id;
	END;
`;

export async function entryStep(
	db: Pick<Client, "execute">,
	s: PortfolioSnapshot,
	stage: "validation" | "preflight" | "quote" | "leverage" | "recheck",
	now: number,
) {
	await db.execute({
		sql: `INSERT OR IGNORE INTO ai_portfolio_execution_steps
			SELECT cycle_id,target,?,status,NULL,?,?,? FROM ai_portfolio_actions
			WHERE cycle_id=? AND action='select' AND status IN ('validated','reserved')`,
		args: [
			stage,
			now,
			Math.max(0, now - s.asOf),
			s.signalBatch ? now - s.signalBatch.closedAt : null,
			s.snapshotId,
		],
	});
}

export async function portfolioSteps(
	db: Pick<Client, "execute">,
	cycleIds: readonly string[],
) {
	if (
		!cycleIds.length ||
		!(
			await db.execute(
				"SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_execution_steps'",
			)
		).rows.length
	)
		return [];
	const rows = (
		await db.execute({
			sql: `SELECT * FROM ai_portfolio_execution_steps
			WHERE cycle_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
			args: [JSON.stringify(cycleIds)],
		})
	).rows;
	return rows.map((r) => ({
		cycleId: String(r.cycle_id),
		target: String(r.target),
		stage: String(r.stage),
		status: String(r.status),
		reason:
			r.reason === null
				? null
				: executionReason(r.reason, "portfolio_execution_failed"),
		observedAt: Number(r.observed_at),
		elapsedMs: Number(r.elapsed_ms),
		signalAgeMs: r.signal_age_ms === null ? null : Number(r.signal_age_ms),
	}));
}

export async function latestPortfolioSteps(
	db: Pick<Client, "execute">,
	cycleIds: readonly string[],
) {
	const rows = await portfolioSteps(db, cycleIds);
	return [
		...new Map(
			rows.map((r) => [JSON.stringify([r.cycleId, r.target]), r]),
		).values(),
	];
}
