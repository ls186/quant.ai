import { profile } from "./quality";
import { clearHistory, createBatch, runInBatch } from "./journal";
import { readPolicy } from "../system/instrumentPolicy";
import { getRuntimeString } from "../utils/runtimeConfig";
import { scannerMarketSource } from "../services/scannerMarketSource";
import { compareViews } from "./shadow";
import { SnapshotStore } from "./snapshotStore";
import type { Item, Route, View } from "./contracts";

let sequence = 0;
let generation = 0;
let current = "";
let lastRead = 0;
const channels = new Map<
	Route,
	{
		store: SnapshotStore;
		samples: number;
		mismatches: number;
		errors: number;
		last?: ReturnType<typeof observation>;
	}
>();

// Only scalar fields enter the audit. Never retain mutable aggregator objects.
export function quote(row: Item & { contract?: string }): Item {
	const {
		timestamp: assembledAt,
		bid,
		ask,
		price,
		volume5m,
		volumeAvg5m,
		lastRestUpdate,
		lastWsUpdate,
	} = row;
	const timestamp =
		lastRestUpdate === undefined && lastWsUpdate === undefined
			? assembledAt
			: Math.max(lastRestUpdate || 0, lastWsUpdate || 0) || undefined;
	return {
		symbol: row.symbol ?? row.contract ?? "",
		assembledAt: row.assembledAt ?? assembledAt,
		lastRestUpdate,
		lastWsUpdate,
		timestamp,
		bid,
		ask,
		price,
		volume5m,
		volumeAvg5m,
	};
}
function observation(
	view: View,
	diff: string[],
	excluded: Record<string, string>,
	expected: readonly Item[] = [],
) {
	return {
		batchId: view.batchId,
		at: Date.now(),
		status: view.status,
		budgetMs: view.budgetMs,
		diff,
		excluded,
		formal: expected.map((row) => row.symbol),
		called: false,
		calls: 0,
		evaluated: [] as string[],
		deadline: false,
		failed: false,
		strategySymbols: undefined as string[] | undefined,
	};
}

export async function discoveryContext() {
	const id = ++sequence;
	const mode = await getRuntimeString("MARKET_DISCOVERY_MODE", "legacy");
	const policy =
		mode === "shadow" || mode === "shared"
			? await readPolicy("crypto_perp")
			: null;
	const source = scannerMarketSource();
	const scope = policy
		? [
				mode,
				policy.scope,
				policy.assetClass,
				policy.revision,
				source,
				profile(),
				...(policy.revision ? [] : [JSON.stringify(policy)]),
			].join("|")
		: "";
	if (id < lastRead && current !== scope) return;
	lastRead = Math.max(lastRead, id);
	if (scope !== current) {
		current = scope;
		generation++;
		channels.clear();
		clearHistory();
	}
	return { scope, id, generation, source, policy, mode };
}

export async function beginDiscovery(route: Route, budgetMs: number) {
	try {
		const ctx = await discoveryContext();
		if (!ctx?.policy) return;
		const { id: batchId, scope } = ctx;
		let channel = channels.get(route);
		if (!channel) {
			channel = {
				store: new SnapshotStore(scope),
				samples: 0,
				mismatches: 0,
				errors: 0,
			};
			channels.set(route, channel);
		}
		const target = channel;
		const base = { scope, batchId, route, budgetMs };
		let record: ReturnType<typeof observation> | undefined;
		let batch: ReturnType<typeof createBatch> | undefined;
		const active = () =>
			ctx.generation === generation &&
			(target.store.latest?.batchId ?? 0) < batchId;
		return {
			compare(
				expected: readonly Item[],
				compute: () => readonly Item[],
				excluded: Record<string, string> = {},
				raw: readonly Item[] = expected,
				snapshotId?: string,
			) {
				if (!active()) return;
				try {
					const actual = ctx.mode === "shadow" ? compute() : expected;
					const view: View = {
						...base,
						items: actual,
						status: actual.length ? "ready" : "empty",
					};
					const diff =
						ctx.mode === "shared"
							? []
							: compareViews(
									{
										...base,
										items: expected,
										status: expected.length ? "ready" : "empty",
									},
									view,
								);
					if (!target.store.publish(view)) return;
					record = target.last = observation(view, diff, excluded, expected);
					batch = createBatch(
						route,
						scope,
						batchId,
						expected,
						raw,
						excluded,
						record,
						snapshotId,
					);
					target.samples++;
					if (diff.length) target.mismatches++;
				} catch {
					this.error();
				}
			},
			run<T>(work: () => T) {
				return runInBatch(ctx.mode === "shared" ? batch : undefined, work);
			},
			error() {
				if (!active()) return;
				const view: View = { ...base, items: [], status: "error" };
				if (target.store.publish(view)) {
					target.errors++;
					record = target.last = observation(view, [], {});
				}
			},
			dispatch(
				actualRoute: Route,
				actualBudget: number,
				markets: readonly Item[],
			) {
				if (!record) return;
				const conflicts: string[] = [];
				if (actualRoute !== "portfolio") {
					record.called = true;
					if (++record.calls > 1) conflicts.push("duplicate");
				}
				if (route !== actualRoute) conflicts.push("route");
				if (budgetMs !== actualBudget) conflicts.push("budgetMs");
				if (
					markets.length !== record.formal.length ||
					markets.some((r, i) => r.symbol !== record!.formal[i])
				)
					conflicts.push("dispatch_inputs");
				if (!record.diff.length && conflicts.length) target.mismatches++;
				record.diff.push(...conflicts);
			},
			failed() {
				if (record) record.failed = true;
			},
			evaluation(symbol: string, stage: "completed" | "deadline" | "strategy") {
				if (!record) return;
				if (stage === "deadline") record.deadline = true;
				else if (stage === "strategy")
					(record.strategySymbols ??= []).push(symbol);
				else record.evaluated.push(symbol);
			},
		};
	} catch {
		return;
	}
}
export type DiscoveryTrace = Awaited<ReturnType<typeof beginDiscovery>>;

export async function discoveryStatus() {
	try {
		const ctx = await discoveryContext();
		if (!ctx) return { mode: "unavailable" };
		if (!ctx.policy) return { mode: "legacy" };
		const batches = [...channels].map(([route, ch]) => ({
			route,
			samples: ch.samples,
			mismatches: ch.mismatches,
			errors: ch.errors,
			latest: ch.last && {
				...structuredClone(ch.last),
				items: ch.store.latest?.items,
			},
		}));
		return {
			mode: ctx.mode,
			source: ctx.source,
			revision: ctx.policy.revision,
			executionEnvironmentId: ctx.policy.scope,
			batches,
		};
	} catch {
		return { mode: "unavailable" };
	}
}
