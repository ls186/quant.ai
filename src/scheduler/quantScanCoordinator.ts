import {withConsumer} from "../marketDiscovery/cost";
import { quantEnvironment } from "../quant/environment";
import { riskConfigRevision } from "../quant/riskConfigRevision";
import { scannerMarketSource } from "../services/scannerMarketSource";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { createLogger } from "../utils/loggerUtils";
import type { runMultiQuant } from "../quant/runtime";

type Source = "scanner" | "standalone";
type Options = NonNullable<Parameters<typeof runMultiQuant>[1]>;
type Runner = (
	markets: { symbol: string }[],
	options: Options & { isCurrent: () => boolean },
) => Promise<boolean>;
type Ticket = Readonly<{ source: Source; generation: number; scope: string }>;
const log = createLogger({ name: "quant-scan-coordinator", level: "info" });

export class QuantScanCoordinator {
	private owner: Source | null = null;
	private generation = 0;
	private lastBatch = 0;
	private busy?: Promise<boolean>;
	private blocked = "";
	private serial = 0;
	constructor(
		private readonly run: Runner,
		private readonly scope: () => string,
		private readonly ready: () => Promise<boolean>,
	) {}

	activate(source: Source | null) {
		this.generation++;
		this.owner = source;
		this.lastBatch = 0;
		this.blocked = "";
	}
	invalidate() {
		this.activate(this.owner);
	}
	nextBatch() {
		return ++this.serial;
	}
	capture(source: Source): Ticket | undefined {
		if (this.owner !== source) return;
		return Object.freeze({
			source,
			generation: this.generation,
			scope: this.scope(),
		});
	}
	current(ticket: Ticket) {
		return (
			this.owner === ticket.source &&
			this.generation === ticket.generation &&
			ticket.scope === this.scope()
		);
	}
	status() {
		return {
			owner: this.owner,
			generation: this.generation,
			busy: !!this.busy,
			blocked: this.blocked,
		};
	}
	async drain(timeoutMs = 30000) {
		if (!this.busy) return true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const done = await Promise.race([
				this.busy.then(
					() => true,
					() => true,
				),
				new Promise<false>((resolve) => {
					timer = setTimeout(() => resolve(false), timeoutMs);
				}),
			]);
			if (!done) {
				this.blocked = "handover_timeout";
				log.error("量化交接超时，暂停接收新批次");
			}
			return done;
		} finally {
			clearTimeout(timer);
		}
	}
	trigger(
		source: Source,
		batchId: number,
		ticket: Ticket,
		markets: { symbol: string }[],
		marketReadBudgetMs: number,
		options: Options = {},
	): Promise<boolean> {
		// A suppressed trigger must never reactivate the legacy scalp lane.
		const current = () =>
			source === ticket.source &&
			this.current(ticket) &&
			(options.isCurrent?.() ?? true);
		if (
			!Number.isSafeInteger(batchId) ||
			batchId <= this.lastBatch ||
			!current()
		)
			return Promise.resolve(true);
		this.lastBatch = batchId;
		if (this.busy) return Promise.resolve(true);
		const task = Promise.resolve()
			.then(async () => {
				if (!current()) return true;
				if (!(await this.ready())) {
					if (current() && !this.blocked)
						log.warn("量化准入暂停，等待总开关或订单核对");
					if (current()) this.blocked = "waiting_for_clearance";
					return true;
				}
				if (!current()) return true;
				this.blocked = "";
                options.onAccepted?.();
				return withConsumer("quant:"+source,()=>this.run(markets, {
					...options,
					marketReadBudgetMs,
					isCurrent: current,
				}));
			})
			.finally(() => {
				if (this.busy === task) this.busy = undefined;
			});
		this.busy = task;
		return task;
	}
}

export const quantScans = new QuantScanCoordinator(
	async (markets, options) =>
		(await import("../quant/runtime")).runMultiQuant(markets, options),
	() =>
		[quantEnvironment().id, scannerMarketSource(), riskConfigRevision()].join(
			"|",
		),
	async () => {
		if (!(await isTradingLoopsEnabled())) return false;
		const { pendingQuantOrders } = await import("../quant/orderJournal");
		const { quantDb } = await import("../quant/storage");
		const intents = await pendingQuantOrders(quantDb);
		return intents.length === 0;
	},
);
