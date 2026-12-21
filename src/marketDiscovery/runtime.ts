import { OkxRestPoller } from "../scanner/dataAcquisition/okxRestPoller";
import { OkxWebSocketStream } from "../scanner/dataAcquisition/okxWebSocketStream";
import { BinanceRestPoller } from "../scanner/dataAcquisition/binanceRestPoller";
import { BinanceWebSocketStream } from "../scanner/dataAcquisition/binanceWebSocketStream";
import { GateRestPoller } from "../scanner/dataAcquisition/gateRestPoller";
import { GateWebSocketStream } from "../scanner/dataAcquisition/gateWebSocketStream";
import { MarketDataAggregator } from "../scanner/dataAcquisition/marketDataAggregator";
import { CandidatePoolManager } from "../scanner/dataAcquisition/candidatePoolManager";
import { pickDiscoveryConfig } from "../scanner/discoveryConfig";
import { scannerEventBus } from "../scanner/utils/eventBus";
import type { MarketScannerConfig } from "../scanner/marketScanner";
import type { MarketSnapshot } from "../scanner/types";
import { scannerUsesMainnet } from "../services/scannerMarketSource";
import { getAllowedSymbols } from "../system/symbolRegistry";
import { toContract } from "../utils/contractUtils";
import { createLogger } from "../utils/loggerUtils";
import { acquisitionScope, bindDiscoveryPool } from "./compatibility";

const logger = createLogger({ name: "discovery-runtime", level: "info" });
type Consumer = "quant" | "scannerSignal" | "portfolio";
type Start = (scope: string) => () => void;

export class DiscoveryRuntime {
	private leases = new Map<Consumer, () => void>();
	private close?: () => void;
	private scope?: string;
	constructor(private start: Start) {}
	consumers() {
		return [...this.leases.keys()];
	}
	matches(scope: string) {
		return this.scope === scope;
	}
	reset() {
		this.leases.clear();
		this.close = undefined;
		this.scope = undefined;
	}
	acquire(consumer: Consumer, scope: string) {
		if (this.scope && this.scope !== scope)
			throw Error("discovery_scope_conflict");
		if (
			(consumer === "portfolio" && this.leases.has("scannerSignal")) ||
			(consumer === "scannerSignal" && this.leases.has("portfolio"))
		)
			throw Error("discovery_bridge_conflict");
		const existing = this.leases.get(consumer);
		if (existing) return existing;
		if (!this.close) {
			this.close = this.start(scope);
			this.scope = scope;
		}
		const release = () => {
			if (this.leases.get(consumer) !== release) return;
			this.leases.delete(consumer);
			if (!this.leases.size) {
				const stop = this.close;
				this.close = undefined;
				this.scope = undefined;
				stop?.();
			}
		};
		this.leases.set(consumer, release);
		return release;
	}
}

export function createFeeds(config: MarketScannerConfig) {
	let rest: OkxRestPoller | GateRestPoller | BinanceRestPoller | undefined;
	let ws:
		| OkxWebSocketStream
		| GateWebSocketStream
		| BinanceWebSocketStream
		| undefined;
	if (config.exchange === "okx") {
		if (config.restEnabled) {
			// 根据是否启用分层扫描配置 REST Poller
			rest = new OkxRestPoller({
				interval: config.restInterval,
				enabled: true,
				tieredScanEnabled: config.tieredScanEnabled,
				coarseInterval: config.coarseScanInterval,
				fineInterval: config.fineScanInterval,
			});
		}

		if (config.wsEnabled) {
			ws = new OkxWebSocketStream({
				enabled: true,
			});
		}
	} else if (config.exchange === "binance") {
		if (scannerUsesMainnet()) {
			config.restEnabled = true;
			config.wsEnabled = false;
		}
		if (config.restEnabled) {
			rest = new BinanceRestPoller({
				interval: config.restInterval,
				enabled: true,
				tieredScanEnabled: config.tieredScanEnabled,
				coarseInterval: config.coarseScanInterval,
				fineInterval: config.fineScanInterval,
			});
		}
		if (config.wsEnabled) {
			ws = new BinanceWebSocketStream({
				enabled: true,
			});
		}
	} else if (config.exchange === "gate") {
		if (config.restEnabled) {
			rest = new GateRestPoller({
				pollInterval: config.restInterval,
				layeredScan: {
					enabled: config.tieredScanEnabled,
					coarseIntervalMs: config.coarseScanInterval,
					fineIntervalMs: config.fineScanInterval,
				},
			});
		}
		if (config.wsEnabled) {
			ws = new GateWebSocketStream();
		}
	}

	return { rest, ws };
}

function poolConfig(config: MarketScannerConfig) {
	return {
		...pickDiscoveryConfig(config),
		enabled: true,
		maxPoolSize: config.candidatePoolSize,
		minPoolSize: Math.min(15, config.candidatePoolSize),
		minVolume24h: config.candidateMinVolume,
		maxSpreadPct: config.candidateMaxSpreadPct,
		coarseScanInterval: config.coarseScanInterval,
		fineScanInterval: config.fineScanInterval,
	};
}

class Acquisition {
	readonly aggregator: MarketDataAggregator;
	readonly candidatePoolManager?: CandidatePoolManager;
	private feeds: ReturnType<typeof createFeeds>;
	private get wsStream() {
		return this.feeds.ws;
	}
	private wsSubscribed = new Set<string>();
	private refreshId = 0;
	private active = true;
	private timer?: ReturnType<typeof setTimeout>;
	private unbind: () => void;
	constructor(
		private config: MarketScannerConfig,
		private scope: string,
	) {
		if (
			config.exchange !== process.env.EXCHANGE?.toLowerCase() &&
			process.env.EXCHANGE
		)
			throw Error("discovery_venue_conflict");
		this.feeds = createFeeds(config);
		if (config.tieredScanEnabled)
			this.candidatePoolManager = new CandidatePoolManager(poolConfig(config));
		this.aggregator = new MarketDataAggregator({
			processInterval: config.processInterval,
		});
		this.unbind = bindDiscoveryPool(scope, this.candidatePoolManager);
	}
	start() {
		scannerEventBus.on("market:coarse_snapshots", this.coarse);
		scannerEventBus.on("market:fine_snapshots", this.fine);
		scannerEventBus.on("config:scanner_updated", this.refresh);
		this.candidatePoolManager?.start();
		this.aggregator.start();
		this.feeds.rest?.start();
		const ws = this.wsStream;
		if (ws) {
			const ms = Math.max(
				1000,
				Number(process.env.SCANNER_WS_START_TIMEOUT_MS) || 8000,
			);
			this.timer = setTimeout(
				() => logger.warn("WebSocket startup delayed"),
				ms,
			);
			void ws
				.connect()
				.then(() => {
					if (this.active) this.refresh();
				})
				.catch((error) => logger.warn({ error }, "WebSocket unavailable"))
				.finally(() => clearTimeout(this.timer));
		}
	}
	stop() {
		this.active = false;
		this.unbind();
		clearTimeout(this.timer);
		scannerEventBus.off("market:coarse_snapshots", this.coarse);
		scannerEventBus.off("market:fine_snapshots", this.fine);
		scannerEventBus.off("config:scanner_updated", this.refresh);
		this.feeds.rest?.stop();
		this.wsStream?.disconnect();
		this.aggregator.dispose();
		this.candidatePoolManager?.stop();
	}
	update(config: MarketScannerConfig) {
		this.candidatePoolManager?.updateConfig(poolConfig(config));
		if (config.processInterval !== this.config.processInterval) {
			this.aggregator.stop();
			this.aggregator.updateConfig({ processInterval: config.processInterval });
			this.aggregator.start();
		}
		this.config = { ...config };
	}
	private scanning = false;
	private coarse = async (rows: MarketSnapshot[]) => {
		if (
			!this.active ||
			!this.candidatePoolManager ||
			this.scope !== acquisitionScope()
		)
			return;
		if (this.scanning) return;
		this.scanning = true;
		try {
			const result = await this.candidatePoolManager.coarseScan(rows);
			if (!this.active || this.scope !== acquisitionScope()) return;
			scannerEventBus.emit("scanner:candidate_pool_updated", {
				poolSize: result.candidatesSelected,
				candidates: result.candidates.map((c) => c.symbol),
			});
			this.refresh();
		} catch (error) {
			logger.error({ error }, "Discovery scan failed");
		} finally {
			this.scanning = false;
		}
	};
	private fine = (rows: MarketSnapshot[]) => {
		if (
			!this.active ||
			!this.candidatePoolManager ||
			this.scope !== acquisitionScope()
		)
			return;
		const selected = rows.filter((r) =>
			this.candidatePoolManager!.isCandidate(r.symbol),
		);
		if (selected.length) scannerEventBus.emit("market:snapshots", selected.map(r=>this.candidatePoolManager!.fineSnapshot(r)));
	};
	private refresh = () => {
		void this.refreshWsSubscriptions().catch((error) =>
			logger.warn({ error }, "WS subscriptions"),
		);
	};
	private async refreshWsSubscriptions(): Promise<void> {
		const generation = ++this.refreshId;
		if (!this.wsStream || !this.config.wsEnabled) return;
		let allowed: string[] = [];
		try {
			allowed = await getAllowedSymbols();
		} catch {
			allowed = [];
		}

		let targets = allowed;
		try {
			const { getSymbolFilterMode } = await import("../system/symbolRegistry");
			const mode = await getSymbolFilterMode();
			const candidateSymbols =
				this.candidatePoolManager?.getCandidateSymbols() || [];
			if (mode === "blacklist" && candidateSymbols.length > 0) {
				const allowedSet = new Set(allowed);
				targets = candidateSymbols
					.map((symbol) =>
						String(symbol)
							.replace(/[-_]?USDT$/i, "")
							.toUpperCase(),
					)
					.filter((symbol) => allowedSet.has(symbol));
			}
		} catch {}
		if (
			!this.active ||
			generation !== this.refreshId ||
			this.scope !== acquisitionScope()
		)
			return;
		const maxSubscriptions = Math.max(
			1,
			Number.parseInt(process.env.SCANNER_WS_MAX_SUBSCRIPTIONS || "50") || 50,
		);
		const targetContracts = new Set<string>(
			targets.slice(0, maxSubscriptions).map((s) => toContract(s)),
		);

		const toUnsub: string[] = [];
		for (const c of this.wsSubscribed) {
			if (!targetContracts.has(c)) toUnsub.push(c);
		}
		if (toUnsub.length > 0) {
			try {
				await this.wsStream.unsubscribe(toUnsub);
				if (!this.active || generation !== this.refreshId) return;
				toUnsub.forEach((c) => this.wsSubscribed.delete(c));
			} catch {}
		}

		const toSub: string[] = [];
		for (const c of targetContracts) {
			if (!this.wsSubscribed.has(c)) toSub.push(c);
		}
		if (toSub.length > 0) {
			try {
				if (!this.active || generation !== this.refreshId) return;
				await this.wsStream.subscribe(toSub);
				if (!this.active || generation !== this.refreshId) return;
				toSub.forEach((c) => this.wsSubscribed.add(c));
			} catch {}
		}
	}
}

let active: Acquisition | undefined;
let settings: MarketScannerConfig | undefined;
function start(scope: string) {
	if (!settings || scope !== acquisitionScope())
		throw Error("discovery_scope_unavailable");
	const next = new Acquisition({ ...settings }, scope);
	try {
		next.start();
	} catch (error) {
		next.stop();
		throw error;
	}
	active = next;
}
const leases = new DiscoveryRuntime((scope) => {
	start(scope);
	return () => {
		active?.stop();
		active = undefined;
	};
});
export const sharedFeeds = {
	current: () => !!active && leases.matches(acquisitionScope()),
	configure(config: MarketScannerConfig) {
		if (leases.consumers().length && !leases.matches(acquisitionScope()))
			throw Error("discovery_scope_conflict");
		const keys: (keyof MarketScannerConfig)[] = [
			"exchange",
			"restEnabled",
			"restInterval",
			"wsEnabled",
			"processInterval",
			"tieredScanEnabled",
			"candidatePoolSize",
			"candidateMinVolume",
			"candidateMaxSpreadPct",
			"coarseScanInterval",
			"fineScanInterval",
			...(Object.keys(
				pickDiscoveryConfig(config),
			) as (keyof MarketScannerConfig)[]),
		];
		if (
			active &&
			settings &&
			keys.every((key) => settings![key] === config[key])
		)
			return;
		if (
			active &&
			settings &&
			settings.exchange === config.exchange &&
			settings.restEnabled === config.restEnabled &&
			settings.wsEnabled === config.wsEnabled &&
			settings.restInterval === config.restInterval &&
			settings.tieredScanEnabled === config.tieredScanEnabled &&
			settings.coarseScanInterval === config.coarseScanInterval &&
			settings.fineScanInterval === config.fineScanInterval
		) {
			active.update(config);
			settings = { ...config };
			return;
		}
		const prevSettings = settings;
		settings = { ...config };
		if (active) {
			active.stop();
			active = undefined;
			try {
				start(acquisitionScope());
			} catch (error) {
				settings = prevSettings;
				try {
					if (prevSettings) start(acquisitionScope());
					else leases.reset();
				} catch {
					leases.reset();
				}
				throw error;
			}
		}
	},
	acquire: (consumer: Consumer) => leases.acquire(consumer, acquisitionScope()),
	consumers: () => leases.consumers(),
	get aggregator() {
		return active?.aggregator;
	},
	get pool() {
		return active?.candidatePoolManager;
	},
};
