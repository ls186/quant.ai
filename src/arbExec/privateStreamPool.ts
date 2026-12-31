/**
 * Isolated 3-Venue Private Stream Pool & Event Deduplication Manager (v2 Section 8.5).
 *
 * - Activates ONLY for bound isolated arbitrage accounts (never shares callbacks or sockets with main trading streams).
 * - Deduplicates out-of-order / repeated order, fill, position, ADL, and liquidation events.
 * - Immediately marks an account stream unhealthy on disconnect, unconfirmed subscription, sequence gap,
 *   or stale heartbeat -> freezes new risk on affected positions.
 * - NEVER resumes admission merely upon reconnect or waiting 30s: requires explicit REST snapshot cross-verification!
 */

import type { ArbVenue } from "../services/arbPaper/sizingAligner";
import type { AccountIdentityKey, ArbPrivateStreamEvent } from "./types";

export interface PrivateStreamAccountHealth {
	exchange: ArbVenue;
	accountKey: AccountIdentityKey;
	connected: boolean;
	subscriptionConfirmed: boolean;
	restReconciledAfterReconnect: boolean;
	healthyForNewRisk: boolean;
	lastSequence: number;
	sequenceGapDetected: boolean;
	lastEventAtMs: number | null;
	lastHeartbeatAtMs: number | null;
	unhealthyReason: string | null;
	eventsProcessed: number;
	duplicatesDropped: number;
	outOfOrderObserved: number;
}

const MAX_DEDUP_IDS_PER_ACCOUNT = 10_000;
const STREAM_HEARTBEAT_MAX_AGE_MS = 25_000;

export class ArbPrivateStreamPool {
	private readonly accounts = new Map<AccountIdentityKey, {
		health: PrivateStreamAccountHealth;
		seenEventIds: Set<string>;
		seenOrder: string[];
	}>();
	private readonly listeners: Array<(event: ArbPrivateStreamEvent) => void> = [];
	private readonly nowFn: () => number;

	constructor(nowMs: () => number = Date.now) {
		this.nowFn = nowMs;
	}

	onEvent(listener: (event: ArbPrivateStreamEvent) => void): () => void {
		this.listeners.push(listener);
		return () => {
			const idx = this.listeners.indexOf(listener);
			if (idx >= 0) this.listeners.splice(idx, 1);
		};
	}

	registerAccount(exchange: ArbVenue, accountKey: AccountIdentityKey): void {
		if (this.accounts.has(accountKey)) return;
		this.accounts.set(accountKey, {
			health: {
				exchange,
				accountKey,
				connected: false,
				subscriptionConfirmed: false,
				restReconciledAfterReconnect: false,
				healthyForNewRisk: false,
				lastSequence: 0,
				sequenceGapDetected: false,
				lastEventAtMs: null,
				lastHeartbeatAtMs: null,
				unhealthyReason: "stream_not_connected",
				eventsProcessed: 0,
				duplicatesDropped: 0,
				outOfOrderObserved: 0,
			},
			seenEventIds: new Set(),
			seenOrder: [],
		});
	}

	markConnected(accountKey: AccountIdentityKey, subscriptionConfirmed: boolean): void {
		const slot = this.accounts.get(accountKey);
		if (!slot) return;
		const now = this.nowFn();
		slot.health.connected = true;
		slot.health.subscriptionConfirmed = subscriptionConfirmed;
		slot.health.lastHeartbeatAtMs = now;
		// CRITICAL (v2 Section 8.5): Reconnect alone does NOT re-admit new risk; require explicit REST cross-check!
		slot.health.restReconciledAfterReconnect = false;
		this.recomputeHealth(slot.health, now);
	}

	markDisconnected(accountKey: AccountIdentityKey, reason = "ws_disconnected"): void {
		const slot = this.accounts.get(accountKey);
		if (!slot) return;
		slot.health.connected = false;
		slot.health.subscriptionConfirmed = false;
		slot.health.restReconciledAfterReconnect = false;
		slot.health.healthyForNewRisk = false;
		slot.health.unhealthyReason = reason;
	}

	/**
	 * Must be called ONLY after completing a budget-bounded REST snapshot & order/fill cross-check.
	 */
	confirmRestReconciled(accountKey: AccountIdentityKey): void {
		const slot = this.accounts.get(accountKey);
		if (!slot) return;
		const now = this.nowFn();
		slot.health.sequenceGapDetected = false;
		slot.health.restReconciledAfterReconnect = true;
		slot.health.lastHeartbeatAtMs = now;
		this.recomputeHealth(slot.health, now);
	}

	recordHeartbeat(accountKey: AccountIdentityKey): void {
		const slot = this.accounts.get(accountKey);
		if (!slot) return;
		const now = this.nowFn();
		slot.health.lastHeartbeatAtMs = now;
		this.recomputeHealth(slot.health, now);
	}

	/**
	 * Ingest a private stream event with strict idempotent deduplication, sequence-gap detection,
	 * and out-of-order tracking.
	 */
	ingestEvent(event: ArbPrivateStreamEvent): { accepted: boolean; duplicate: boolean; outOfOrder: boolean; sequenceGap: boolean } {
		let slot = this.accounts.get(event.accountKey);
		if (!slot) {
			this.registerAccount(event.exchange, event.accountKey);
			slot = this.accounts.get(event.accountKey)!;
		}
		const now = this.nowFn();
		const dedupKey = event.exchangeFillId
			? `${event.category}:fill:${event.contractId ?? ""}:${event.exchangeFillId}`
			: `${event.category}:${event.eventId}`;

		if (slot.seenEventIds.has(dedupKey)) {
			slot.health.duplicatesDropped++;
			return { accepted: false, duplicate: true, outOfOrder: false, sequenceGap: false };
		}

		slot.seenEventIds.add(dedupKey);
		slot.seenOrder.push(dedupKey);
		if (slot.seenOrder.length > MAX_DEDUP_IDS_PER_ACCOUNT) {
			const evicted = slot.seenOrder.shift();
			if (evicted) slot.seenEventIds.delete(evicted);
		}

		let outOfOrder = false;
		let sequenceGap = false;
		if (slot.health.lastSequence > 0) {
			if (event.sequence < slot.health.lastSequence) {
				outOfOrder = true;
				slot.health.outOfOrderObserved++;
			} else if (event.sequence > slot.health.lastSequence + 1) {
				sequenceGap = true;
				slot.health.sequenceGapDetected = true;
				slot.health.restReconciledAfterReconnect = false;
			}
		}
		if (event.sequence > slot.health.lastSequence) {
			slot.health.lastSequence = event.sequence;
		}

		slot.health.lastEventAtMs = event.receivedAtMs || now;
		slot.health.lastHeartbeatAtMs = now;
		slot.health.eventsProcessed++;
		this.recomputeHealth(slot.health, now);

		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Listener errors must never crash stream ingestion
			}
		}

		return { accepted: true, duplicate: false, outOfOrder, sequenceGap };
	}

	getAccountHealth(accountKey: AccountIdentityKey): PrivateStreamAccountHealth | null {
		const slot = this.accounts.get(accountKey);
		if (!slot) return null;
		this.recomputeHealth(slot.health, this.nowFn());
		return { ...slot.health };
	}

	listHealth(): PrivateStreamAccountHealth[] {
		const now = this.nowFn();
		const out: PrivateStreamAccountHealth[] = [];
		for (const slot of this.accounts.values()) {
			this.recomputeHealth(slot.health, now);
			out.push({ ...slot.health });
		}
		return out;
	}

	private recomputeHealth(h: PrivateStreamAccountHealth, now: number): void {
		if (!h.connected) {
			h.healthyForNewRisk = false;
			h.unhealthyReason = h.unhealthyReason || "ws_disconnected";
			return;
		}
		if (!h.subscriptionConfirmed) {
			h.healthyForNewRisk = false;
			h.unhealthyReason = "subscription_unconfirmed";
			return;
		}
		if (h.sequenceGapDetected) {
			h.healthyForNewRisk = false;
			h.unhealthyReason = "ws_sequence_gap_requires_rest_reconcile";
			return;
		}
		if (!h.restReconciledAfterReconnect) {
			h.healthyForNewRisk = false;
			h.unhealthyReason = "awaiting_rest_snapshot_verification";
			return;
		}
		if (h.lastHeartbeatAtMs == null || now - h.lastHeartbeatAtMs > STREAM_HEARTBEAT_MAX_AGE_MS) {
			h.healthyForNewRisk = false;
			h.unhealthyReason = "ws_heartbeat_stale";
			return;
		}
		h.healthyForNewRisk = true;
		h.unhealthyReason = null;
	}
}
