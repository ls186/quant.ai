import type { MarketBoardExchange } from "./types";

/**
 * Demand-leased, isolated Market Board Realtime Hub & Budget Governor (v2 Section 5.1 & 5.2).
 *
 * Key architectural invariants:
 * 1. Completely independent from live trading streams, scanner subscriptions, and private user streams.
 * 2. Demand-leased: zero upstream sockets/timers when no viewer lease is active; automatically tears down
 *    all board-only resources `idleReleaseMs` (default 60_000 ms) after the last viewer lease exits.
 * 3. Protocol fidelity across all 3 exchanges:
 *    - Binance: `/market/stream?streams=!ticker@arr/!markPrice@arr@1s` for bulk ticker+mark/funding,
 *      separate `/public` route for hotspot `<symbol>@bookTicker` (<= 30 contracts); NEVER trusts
 *      `bookTicker`'s `X-MBX-USED-WEIGHT-1M` to release local budget; missing symbol in an incremental
 *      array update NEVER implies delisting or refreshes that symbol's `observedAt`!
 *    - OKX: pure ACK validation + hotspot `tickers` updates + index-ticker basis calculation only when
 *      both mark and index prices are fresh.
 *    - Gate: `futures.tickers` / `futures.book_ticker` hotspot decoding + dynamic `funding_next_apply`
 *      clock separated from 15-minute static contract metadata (expired clock becomes null, never rolled).
 * 4. Monotonic per-venue `overlayRevision` integrated into `publicFeeds.ts` normalized snapshot cache keys,
 *    ensuring live WS updates immediately propagate through 1s SSE v2 streams.
 */

export const BOARD_HUB_IDLE_RELEASE_MS = 60_000;
export const BOARD_HUB_MAX_HOTSPOTS_PER_VENUE = 30;
export const BINANCE_MARKET_WS_URL = "wss://fstream.binance.com/market/stream?streams=!ticker@arr/!markPrice@arr@1s";
export const BINANCE_PUBLIC_WS_BASE = "wss://fstream.binance.com/public/stream";
export const OKX_PUBLIC_WS_URL = "wss://ws.okx.com:8443/ws/v5/public";
export const GATE_PUBLIC_WS_URL = "wss://fx-ws.gateio.ws/v4/ws/usdt";

export type FieldFreshnessState = "live" | "delayed" | "stale" | "unavailable";

export function classifyFieldFreshness(
	observedAt: number | null | undefined,
	now: number,
	maxAgeMs: number,
): { state: FieldFreshnessState; ageMs: number | null } {
	if (observedAt == null || !Number.isFinite(observedAt) || observedAt <= 0) {
		return { state: "unavailable", ageMs: null };
	}
	const ageMs = Math.max(0, now - observedAt);
	if (observedAt > now + 5_000) return { state: "stale", ageMs: null };
	if (ageMs > maxAgeMs) return { state: "stale", ageMs };
	if (ageMs > Math.floor(maxAgeMs * 0.4)) return { state: "delayed", ageMs };
	return { state: "live", ageMs };
}

export interface NormalizedWsPatch {
	exchange: MarketBoardExchange;
	nativeContract: string;
	price?: number | null;
	priceChange24h?: number | null;
	quoteVolume24h?: number | null;
	high24h?: number | null;
	low24h?: number | null;
	bid?: number | null;
	ask?: number | null;
	markPrice?: number | null;
	indexPrice?: number | null;
	fundingRate?: number | null;
	nextFundingTimeMs?: number | null;
	observedAt?: number;
	bookAt?: number;
	fundingAt?: number;
}

/** Minimal WebSocket-like transport interface for isolated demand-leased public market feeds. */
export interface BoardWsSocketLike {
	readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open" | "message" | "error" | "close", listener: (ev: any) => void): void;
}

export type BoardWsFactory = (url: string) => BoardWsSocketLike;

function toFiniteNum(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function clampEventMs(raw: unknown, receivedAt: number): number {
	const ts = toFiniteNum(raw);
	if (!ts || ts <= 0) return receivedAt;
	const ms = ts < 1e12 ? ts * 1000 : ts;
	return ms > receivedAt + 5_000 ? receivedAt : Math.min(receivedAt, ms);
}

/**
 * Pure Binance `/market/stream` & `/public` WS packet decoder (v2 Section 5.1).
 * Handles combined stream envelopes `{ stream, data }`, raw arrays, and single bookTicker frames.
 * Only emits patches for contracts explicitly present in the payload — NEVER infers delisting or
 * refreshes timestamps for omitted symbols!
 */
export function decodeBinanceBoardWsMessage(raw: unknown, receivedAt = Date.now()): NormalizedWsPatch[] {
	const obj = typeof raw === "string" ? safeJson(raw) : raw;
	if (!obj || typeof obj !== "object") return [];
	const envelope = obj as Record<string, unknown>;
	const stream = typeof envelope.stream === "string" ? envelope.stream : "";
	const payload = envelope.data !== undefined ? envelope.data : obj;
	const patches: NormalizedWsPatch[] = [];

	if (Array.isArray(payload)) {
		for (const item of payload) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const sym = String(rec.s || "").toUpperCase();
			if (!sym.endsWith("USDT")) continue;
			const evType = String(rec.e || "");
			if (evType === "24hrTicker" || stream.includes("!ticker@arr")) {
				const ts = clampEventMs(rec.E, receivedAt);
				const price = toFiniteNum(rec.c);
				if (price !== null && price > 0) {
					patches.push({
						exchange: "binance",
						nativeContract: sym,
						price,
						priceChange24h: toFiniteNum(rec.P),
						quoteVolume24h: toFiniteNum(rec.q),
						high24h: toFiniteNum(rec.h),
						low24h: toFiniteNum(rec.l),
						observedAt: ts,
					});
				}
			} else if (evType === "markPriceUpdate" || stream.includes("!markPrice@arr")) {
				const ts = clampEventMs(rec.E, receivedAt);
				const nextMs = toFiniteNum(rec.T);
				patches.push({
					exchange: "binance",
					nativeContract: sym,
					markPrice: toFiniteNum(rec.p),
					indexPrice: toFiniteNum(rec.i),
					fundingRate: toFiniteNum(rec.r),
					nextFundingTimeMs: nextMs && nextMs > receivedAt ? nextMs : null,
					fundingAt: ts,
				});
			}
		}
		return patches;
	}

	const rec = payload as Record<string, unknown>;
	const evType = String(rec.e || "");
	if (evType === "bookTicker" || stream.includes("@bookTicker")) {
		const sym = String(rec.s || "").toUpperCase();
		const bid = toFiniteNum(rec.b);
		const ask = toFiniteNum(rec.a);
		if (sym.endsWith("USDT") && bid !== null && ask !== null && bid > 0 && ask >= bid) {
			patches.push({
				exchange: "binance",
				nativeContract: sym,
				bid,
				ask,
				bookAt: clampEventMs(rec.E ?? rec.T, receivedAt),
			});
		}
	}
	return patches;
}

/**
 * Pure OKX public WS packet decoder (`tickers` + pure ACK classification).
 */
export function decodeOkxBoardWsMessage(
	raw: unknown,
	receivedAt = Date.now(),
): { ack: boolean; error: string | null; patches: NormalizedWsPatch[] } {
	const obj = typeof raw === "string" ? safeJson(raw) : raw;
	if (!obj || typeof obj !== "object") return { ack: false, error: null, patches: [] };
	const rec = obj as Record<string, unknown>;
	if (rec.event === "subscribe" || rec.event === "unsubscribe") {
		return { ack: true, error: null, patches: [] };
	}
	if (rec.event === "error") {
		return { ack: false, error: String(rec.msg || rec.code || "okx_ws_error"), patches: [] };
	}
	const arg = rec.arg as Record<string, unknown> | undefined;
	const channel = String(arg?.channel || "");
	const data = Array.isArray(rec.data) ? rec.data : [];
	if (channel !== "tickers" || !data.length) return { ack: false, error: null, patches: [] };

	const patches: NormalizedWsPatch[] = [];
	for (const item of data) {
		if (!item || typeof item !== "object") continue;
		const d = item as Record<string, unknown>;
		const instId = String(d.instId || "").toUpperCase();
		if (!instId.endsWith("-USDT-SWAP")) continue;
		const price = toFiniteNum(d.last);
		const bid = toFiniteNum(d.bidPx);
		const ask = toFiniteNum(d.askPx);
		const ts = clampEventMs(d.ts, receivedAt);
		if (price !== null && price > 0) {
			patches.push({
				exchange: "okx",
				nativeContract: instId,
				price,
				bid,
				ask,
				high24h: toFiniteNum(d.high24h),
				low24h: toFiniteNum(d.low24h),
				observedAt: ts,
				...(bid !== null && ask !== null && bid > 0 && ask >= bid ? { bookAt: ts } : {}),
			});
		}
	}
	return { ack: false, error: null, patches };
}

/**
 * Pure Gate.io public WS packet decoder (`futures.tickers` and `futures.book_ticker`).
 * Separates dynamic `funding_next_apply` updates from static 15m metadata.
 */
export function decodeGateBoardWsMessage(
	raw: unknown,
	receivedAt = Date.now(),
): { ack: boolean; error: string | null; patches: NormalizedWsPatch[] } {
	const obj = typeof raw === "string" ? safeJson(raw) : raw;
	if (!obj || typeof obj !== "object") return { ack: false, error: null, patches: [] };
	const rec = obj as Record<string, unknown>;
	if (rec.event === "subscribe" || rec.event === "unsubscribe") {
		const err = rec.error ? String((rec.error as any)?.message || rec.error) : null;
		return { ack: !err, error: err, patches: [] };
	}
	if (rec.event !== "update") return { ack: false, error: null, patches: [] };
	const channel = String(rec.channel || "");
	const result = rec.result;
	const patches: NormalizedWsPatch[] = [];

	if (channel === "futures.tickers") {
		const items = Array.isArray(result) ? result : result ? [result] : [];
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const d = item as Record<string, unknown>;
			const contract = String(d.contract || "").toUpperCase();
			if (!contract.endsWith("_USDT")) continue;
			const ts = clampEventMs(rec.time_ms ?? rec.time, receivedAt);
			const nextApplyRaw = toFiniteNum(d.funding_next_apply);
			const nextFundingMs = nextApplyRaw && nextApplyRaw > 0
				? (nextApplyRaw < 1e12 ? nextApplyRaw * 1000 : nextApplyRaw)
				: null;
			patches.push({
				exchange: "gate",
				nativeContract: contract,
				price: toFiniteNum(d.last),
				priceChange24h: toFiniteNum(d.change_percentage),
				quoteVolume24h: toFiniteNum(d.volume_24h_quote),
				high24h: toFiniteNum(d.high_24h),
				low24h: toFiniteNum(d.low_24h),
				markPrice: toFiniteNum(d.mark_price),
				indexPrice: toFiniteNum(d.index_price),
				fundingRate: toFiniteNum(d.funding_rate),
				nextFundingTimeMs: nextFundingMs && nextFundingMs > receivedAt ? nextFundingMs : undefined,
				observedAt: ts,
				fundingAt: ts,
			});
		}
	} else if (channel === "futures.book_ticker" && result && typeof result === "object") {
		const d = result as Record<string, unknown>;
		const contract = String(d.s || d.contract || "").toUpperCase();
		const bid = toFiniteNum(d.b);
		const ask = toFiniteNum(d.a);
		if (contract.endsWith("_USDT") && bid !== null && ask !== null && bid > 0 && ask >= bid) {
			patches.push({
				exchange: "gate",
				nativeContract: contract,
				bid,
				ask,
				bookAt: clampEventMs(d.t ?? rec.time_ms, receivedAt),
			});
		}
	}
	return { ack: false, error: null, patches };
}

function safeJson(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

export interface LeaseSpec {
	leaseId: string;
	venues: MarketBoardExchange[];
	hotspots?: Partial<Record<MarketBoardExchange, string[]>>;
	acquiredAt: number;
}

export interface VenueBudgetSnapshot {
	exchange: MarketBoardExchange;
	mode: "idle" | "ws_hybrid" | "rest_fallback";
	transportState: "idle" | "connected" | "rest_fallback";
	activeLeases: number;
	hotspotCount: number;
	hotspotCap: number;
	marketBudgetUsed: number;
	marketBudgetLimit: number;
	analysisBudgetUsed: number;
	analysisBudgetLimit: number;
	degraded: boolean;
	degradedReasons: string[];
	optionalEnrichmentAllowed: boolean;
	wsOverlaySymbols: number;
	overlayRevision: number;
	lastWsUpdateAt: number | null;
}

export interface RealtimeHubDiagnostics {
	activeLeases: number;
	idleReleasePending: boolean;
	idleReleaseMs: number;
	venues: Record<MarketBoardExchange, VenueBudgetSnapshot>;
}

interface ActiveVenueSockets {
	primary?: BoardWsSocketLike;
	publicHotspot?: BoardWsSocketLike;
	subscribedHotspots: string[];
}

/**
 * Demand-leased realtime overlay, optional isolated WS transport, & budget governance hub.
 * Keeps hot WS patches separate from REST baseline and guarantees zero residual
 * connections/timers once all UI viewers leave + idleReleaseMs elapses.
 */
export class MarketBoardRealtimeHub {
	private readonly leases = new Map<string, LeaseSpec>();
	private readonly knownContracts: Record<MarketBoardExchange, Set<string>> = {
		binance: new Set(),
		okx: new Set(),
		gate: new Set(),
	};
	private readonly overlays: Record<MarketBoardExchange, Map<string, NormalizedWsPatch>> = {
		binance: new Map(),
		okx: new Map(),
		gate: new Map(),
	};
	private readonly overlayRevision: Record<MarketBoardExchange, number> = {
		binance: 0,
		okx: 0,
		gate: 0,
	};
	private readonly lastWsAt: Record<MarketBoardExchange, number | null> = {
		binance: null,
		okx: null,
		gate: null,
	};
	private readonly wsMode: Record<MarketBoardExchange, "idle" | "ws_hybrid" | "rest_fallback"> = {
		binance: "idle",
		okx: "idle",
		gate: "idle",
	};
	private readonly sockets: Record<MarketBoardExchange, ActiveVenueSockets> = {
		binance: { subscribedHotspots: [] },
		okx: { subscribedHotspots: [] },
		gate: { subscribedHotspots: [] },
	};
	private readonly degradedReasons: Record<MarketBoardExchange, Set<string>> = {
		binance: new Set(),
		okx: new Set(),
		gate: new Set(),
	};
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly idleReleaseMs: number;
	private onTeardownHook: (() => void) | null = null;
	private wsFactory: BoardWsFactory | null = null;

	constructor(opts?: {
		idleReleaseMs?: number;
		onTeardown?: () => void;
		wsFactory?: BoardWsFactory | null;
	}) {
		this.idleReleaseMs = Math.max(50, opts?.idleReleaseMs ?? BOARD_HUB_IDLE_RELEASE_MS);
		this.onTeardownHook = opts?.onTeardown ?? null;
		this.wsFactory = opts?.wsFactory ?? null;
	}

	/** Allow runtime/tests to inject an isolated WebSocket factory (never shares trading WS clients). */
	public setWsFactory(factory: BoardWsFactory | null): void {
		this.wsFactory = factory;
	}

	private resolveWsFactory(): BoardWsFactory | null {
		if (this.wsFactory) return this.wsFactory;
		// Only auto-connect in live runtime when explicitly opted in via BOARD_WS_HYBRID_ENABLED=true
		if (process.env.BOARD_WS_HYBRID_ENABLED === "true" && typeof globalThis.WebSocket === "function") {
			return (url: string) => new globalThis.WebSocket(url) as unknown as BoardWsSocketLike;
		}
		return null;
	}

	public setKnownContracts(exchange: MarketBoardExchange, contracts: Iterable<string>): void {
		const next = new Set<string>();
		for (const c of contracts) {
			const clean = String(c || "").toUpperCase().trim();
			if (clean) next.add(clean);
		}
		this.knownContracts[exchange] = next;
	}

	public hasActiveLease(exchange?: MarketBoardExchange): boolean {
		if (!exchange) return this.leases.size > 0;
		for (const lease of this.leases.values()) {
			if (lease.venues.includes(exchange)) return true;
		}
		return false;
	}

	public getOverlayRevision(exchange: MarketBoardExchange): number {
		return this.overlayRevision[exchange];
	}

	public acquireLease(
		leaseId: string,
		venues: MarketBoardExchange[],
		hotspots?: Partial<Record<MarketBoardExchange, string[]>>,
		now = Date.now(),
	): () => void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		const uniqueVenues = [...new Set(venues)].filter(
			(v): v is MarketBoardExchange => v === "binance" || v === "okx" || v === "gate",
		);
		this.leases.set(leaseId, { leaseId, venues: uniqueVenues, hotspots, acquiredAt: now });
		for (const ex of uniqueVenues) {
			if (this.wsMode[ex] === "idle") {
				this.wsMode[ex] = "rest_fallback";
			}
			this.ensureVenueTransport(ex);
		}
		return () => this.releaseLease(leaseId);
	}

	private ensureVenueTransport(exchange: MarketBoardExchange): void {
		const factory = this.resolveWsFactory();
		if (!factory || !this.hasActiveLease(exchange)) return;
		const slot = this.sockets[exchange];
		if (!slot.primary) {
			const url = exchange === "binance"
				? BINANCE_MARKET_WS_URL
				: exchange === "okx"
					? OKX_PUBLIC_WS_URL
					: GATE_PUBLIC_WS_URL;
			try {
				const sock = factory(url);
				slot.primary = sock;
				sock.addEventListener("open", () => {
					if (this.sockets[exchange].primary !== sock) return;
					this.clearDegraded(exchange, "ws_disconnected");
					if (exchange === "okx" || exchange === "gate") {
						this.syncHotspotSubscriptions(exchange);
					}
				});
				sock.addEventListener("message", (ev: any) => {
					if (this.sockets[exchange].primary !== sock) return;
					const payload = typeof ev?.data === "string" ? ev.data : ev;
					if (exchange === "binance") {
						this.ingestWsPatches(decodeBinanceBoardWsMessage(payload));
					} else if (exchange === "okx") {
						const dec = decodeOkxBoardWsMessage(payload);
						if (dec.error) this.markDegraded("okx", `ws_${dec.error}`);
						if (dec.patches.length) this.ingestWsPatches(dec.patches);
					} else {
						const dec = decodeGateBoardWsMessage(payload);
						if (dec.error) this.markDegraded("gate", `ws_${dec.error}`);
						if (dec.patches.length) this.ingestWsPatches(dec.patches);
					}
				});
				sock.addEventListener("error", () => {
					if (this.sockets[exchange].primary !== sock) return;
					this.markDegraded(exchange, "ws_error");
				});
				sock.addEventListener("close", () => {
					if (this.sockets[exchange].primary === sock) {
						this.sockets[exchange].primary = undefined;
						this.sockets[exchange].subscribedHotspots = [];
						if (this.hasActiveLease(exchange)) {
							this.wsMode[exchange] = "rest_fallback";
						}
					}
				});
			} catch {
				this.markDegraded(exchange, "ws_connect_failed");
			}
		}
		if (exchange === "binance") {
			this.syncHotspotSubscriptions("binance");
		}
	}

	private syncHotspotSubscriptions(exchange: MarketBoardExchange): void {
		const factory = this.resolveWsFactory();
		if (!factory || !this.hasActiveLease(exchange)) return;
		const hotspots = this.getEffectiveHotspots(exchange);
		const slot = this.sockets[exchange];
		const key = hotspots.join(",");
		if (key === slot.subscribedHotspots.join(",")) return;

		if (exchange === "binance") {
			// Separate `/public` stream route strictly for <=30 hotspot `<symbol>@bookTicker` (v2 Section 5.1)
			if (slot.publicHotspot) {
				try { slot.publicHotspot.close(); } catch {}
				slot.publicHotspot = undefined;
			}
			if (!hotspots.length) {
				slot.subscribedHotspots = [];
				return;
			}
			const streams = hotspots.map((s) => `${s.toLowerCase()}@bookTicker`).join("/");
			try {
				const pubSock = factory(`${BINANCE_PUBLIC_WS_BASE}?streams=${streams}`);
				slot.publicHotspot = pubSock;
				slot.subscribedHotspots = hotspots;
				pubSock.addEventListener("message", (ev: any) => {
					if (this.sockets.binance.publicHotspot !== pubSock) return;
					const payload = typeof ev?.data === "string" ? ev.data : ev;
					this.ingestWsPatches(decodeBinanceBoardWsMessage(payload));
				});
				pubSock.addEventListener("close", () => {
					if (this.sockets.binance.publicHotspot === pubSock) {
						this.sockets.binance.publicHotspot = undefined;
						this.sockets.binance.subscribedHotspots = [];
					}
				});
			} catch {
				this.markDegraded("binance", "ws_public_connect_failed");
			}
			return;
		}

		const sock = slot.primary;
		if (!sock || sock.readyState !== 1 || !hotspots.length) return;
		try {
			if (exchange === "okx") {
				sock.send(JSON.stringify({
					op: "subscribe",
					args: hotspots.map((instId) => ({ channel: "tickers", instId })),
				}));
				slot.subscribedHotspots = hotspots;
			} else if (exchange === "gate") {
				const ts = Math.floor(Date.now() / 1000);
				sock.send(JSON.stringify({ time: ts, channel: "futures.tickers", event: "subscribe", payload: hotspots }));
				sock.send(JSON.stringify({ time: ts, channel: "futures.book_ticker", event: "subscribe", payload: hotspots }));
				slot.subscribedHotspots = hotspots;
			}
		} catch {
			this.markDegraded(exchange, "ws_subscribe_failed");
		}
	}

	public updateLeaseHotspots(
		leaseId: string,
		hotspots: Partial<Record<MarketBoardExchange, string[]>>,
	): void {
		const existing = this.leases.get(leaseId);
		if (!existing) return;
		existing.hotspots = hotspots;
		for (const ex of existing.venues) {
			this.syncHotspotSubscriptions(ex);
		}
	}

	public releaseLease(leaseId: string): void {
		this.leases.delete(leaseId);
		if (this.leases.size === 0 && !this.idleTimer) {
			this.idleTimer = setTimeout(() => {
				this.idleTimer = null;
				if (this.leases.size === 0) {
					this.teardownAllResources();
				}
			}, this.idleReleaseMs);
			if (typeof this.idleTimer.unref === "function") this.idleTimer.unref();
		}
	}

	public teardownAllResources(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		for (const ex of ["binance", "okx", "gate"] as const) {
			const slot = this.sockets[ex];
			if (slot.primary) {
				try { slot.primary.close(1000, "idle_teardown"); } catch {}
				slot.primary = undefined;
			}
			if (slot.publicHotspot) {
				try { slot.publicHotspot.close(1000, "idle_teardown"); } catch {}
				slot.publicHotspot = undefined;
			}
			slot.subscribedHotspots = [];
			this.wsMode[ex] = "idle";
			if (this.overlays[ex].size > 0) {
				this.overlays[ex].clear();
				this.overlayRevision[ex]++;
			}
			this.degradedReasons[ex].clear();
			this.lastWsAt[ex] = null;
		}
		this.onTeardownHook?.();
	}

	/**
	 * Merge bounded hotspot contracts across all active leases (fair round-robin, strictly <= 30,
	 * only accepting contracts verified in the known active board universe).
	 */
	public getEffectiveHotspots(exchange: MarketBoardExchange): string[] {
		const known = this.knownContracts[exchange];
		const perLeaseLists: string[][] = [];
		for (const lease of this.leases.values()) {
			const list = lease.hotspots?.[exchange];
			if (!list?.length) continue;
			const valid = list
				.map((s) => String(s || "").toUpperCase().trim())
				.filter((s) => s && (known.size === 0 || known.has(s)));
			if (valid.length) perLeaseLists.push(valid);
		}
		const merged: string[] = [];
		const seen = new Set<string>();
		let roundIdx = 0;
		while (merged.length < BOARD_HUB_MAX_HOTSPOTS_PER_VENUE) {
			let progressed = false;
			for (const list of perLeaseLists) {
				if (roundIdx < list.length) {
					progressed = true;
					const sym = list[roundIdx];
					if (!seen.has(sym)) {
						seen.add(sym);
						merged.push(sym);
						if (merged.length >= BOARD_HUB_MAX_HOTSPOTS_PER_VENUE) break;
					}
				}
			}
			if (!progressed) break;
			roundIdx++;
		}
		return merged;
	}

	public ingestWsPatches(patches: readonly NormalizedWsPatch[], now = Date.now()): number {
		let applied = 0;
		const touchedVenues = new Set<MarketBoardExchange>();
		for (const p of patches) {
			const known = this.knownContracts[p.exchange];
			if (known.size > 0 && !known.has(p.nativeContract)) continue;
			const map = this.overlays[p.exchange];
			const prev = map.get(p.nativeContract);
			const next: NormalizedWsPatch = {
				exchange: p.exchange,
				nativeContract: p.nativeContract,
				price: p.price !== undefined ? p.price : prev?.price,
				priceChange24h: p.priceChange24h !== undefined ? p.priceChange24h : prev?.priceChange24h,
				quoteVolume24h: p.quoteVolume24h !== undefined ? p.quoteVolume24h : prev?.quoteVolume24h,
				high24h: p.high24h !== undefined ? p.high24h : prev?.high24h,
				low24h: p.low24h !== undefined ? p.low24h : prev?.low24h,
				bid: p.bid !== undefined ? p.bid : prev?.bid,
				ask: p.ask !== undefined ? p.ask : prev?.ask,
				markPrice: p.markPrice !== undefined ? p.markPrice : prev?.markPrice,
				indexPrice: p.indexPrice !== undefined ? p.indexPrice : prev?.indexPrice,
				fundingRate: p.fundingRate !== undefined ? p.fundingRate : prev?.fundingRate,
				nextFundingTimeMs: p.nextFundingTimeMs !== undefined ? p.nextFundingTimeMs : prev?.nextFundingTimeMs,
				observedAt: p.observedAt !== undefined ? Math.max(prev?.observedAt ?? 0, p.observedAt) : prev?.observedAt,
				bookAt: p.bookAt !== undefined ? Math.max(prev?.bookAt ?? 0, p.bookAt) : prev?.bookAt,
				fundingAt: p.fundingAt !== undefined ? Math.max(prev?.fundingAt ?? 0, p.fundingAt) : prev?.fundingAt,
			};
			if (map.size >= 1_000 && !map.has(p.nativeContract)) {
				const oldest = map.keys().next().value;
				if (oldest !== undefined) map.delete(oldest);
			}
			map.set(p.nativeContract, next);
			this.lastWsAt[p.exchange] = now;
			if (this.leases.size > 0) this.wsMode[p.exchange] = "ws_hybrid";
			touchedVenues.add(p.exchange);
			applied++;
		}
		for (const ex of touchedVenues) {
			this.overlayRevision[ex]++;
		}
		return applied;
	}

	public readWsOverlay(exchange: MarketBoardExchange, nativeContract: string): NormalizedWsPatch | null {
		return this.overlays[exchange].get(nativeContract.toUpperCase()) ?? null;
	}

	public markDegraded(exchange: MarketBoardExchange, reason: string): void {
		this.degradedReasons[exchange].add(reason);
		if (this.leases.size > 0) this.wsMode[exchange] = "rest_fallback";
	}

	public clearDegraded(exchange: MarketBoardExchange, reason?: string): void {
		if (reason) this.degradedReasons[exchange].delete(reason);
		else this.degradedReasons[exchange].clear();
	}

	/**
	 * Priority budget shedding (v2 Section 5.2):
	 * Optional enrichment (Binance Top-50 OI, sentiment, decorative sparkline prewarm) is ONLY permitted
	 * when the venue is NOT cooling down / degraded, has ample remaining local budget (< 65% used),
	 * and (for background samplers) at least one active viewer lease exists for that venue.
	 */
	public isOptionalEnrichmentAllowed(
		exchange: MarketBoardExchange,
		budgetUsed: number,
		budgetLimit: number,
		coolingDown: boolean,
		opts?: { requireActiveLease?: boolean },
	): boolean {
		if (opts?.requireActiveLease !== false && !this.hasActiveLease(exchange)) return false;
		if (coolingDown) return false;
		if (this.degradedReasons[exchange].size > 0) return false;
		if (budgetLimit <= 0) return false;
		return budgetUsed <= Math.floor(budgetLimit * 0.65);
	}

	public getDiagnostics(
		budgetReader: (exchange: MarketBoardExchange) => {
			marketUsed: number;
			marketLimit: number;
			analysisUsed: number;
			analysisLimit: number;
			coolingDown: boolean;
		},
	): RealtimeHubDiagnostics {
		const buildVenue = (exchange: MarketBoardExchange): VenueBudgetSnapshot => {
			const b = budgetReader(exchange);
			const activeForVenue = [...this.leases.values()].filter((l) => l.venues.includes(exchange)).length;
			const reasons = [...this.degradedReasons[exchange]];
			if (b.coolingDown && !reasons.includes("rate_limit_cooldown")) reasons.push("rate_limit_cooldown");
			const optionalAllowed = this.isOptionalEnrichmentAllowed(exchange, b.marketUsed, b.marketLimit, b.coolingDown, {
				requireActiveLease: true,
			});
			const connected = Boolean(this.sockets[exchange].primary);
			return {
				exchange,
				mode: activeForVenue === 0 ? "idle" : this.wsMode[exchange],
				transportState: activeForVenue === 0 ? "idle" : (connected ? "connected" : "rest_fallback"),
				activeLeases: activeForVenue,
				hotspotCount: this.getEffectiveHotspots(exchange).length,
				hotspotCap: BOARD_HUB_MAX_HOTSPOTS_PER_VENUE,
				marketBudgetUsed: b.marketUsed,
				marketBudgetLimit: b.marketLimit,
				analysisBudgetUsed: b.analysisUsed,
				analysisBudgetLimit: b.analysisLimit,
				degraded: reasons.length > 0 || (activeForVenue > 0 && !optionalAllowed),
				degradedReasons: reasons,
				optionalEnrichmentAllowed: optionalAllowed,
				wsOverlaySymbols: this.overlays[exchange].size,
				overlayRevision: this.overlayRevision[exchange],
				lastWsUpdateAt: this.lastWsAt[exchange],
			};
		};
		return {
			activeLeases: this.leases.size,
			idleReleasePending: this.idleTimer !== null,
			idleReleaseMs: this.idleReleaseMs,
			venues: {
				binance: buildVenue("binance"),
				okx: buildVenue("okx"),
				gate: buildVenue("gate"),
			},
		};
	}

	public resetForTests(): void {
		this.leases.clear();
		this.teardownAllResources();
		for (const ex of ["binance", "okx", "gate"] as const) {
			this.knownContracts[ex].clear();
			this.overlayRevision[ex] = 0;
		}
		this.wsFactory = null;
	}
}

export const marketBoardRealtimeHub = new MarketBoardRealtimeHub();
