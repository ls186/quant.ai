import { parentPort } from "node:worker_threads";
import { buildDirectedUniverse, canReuseRanking, type CrossRanking, type RankingFrame, selectDirectedUniverse, type DirectedUniverse, type PublicRows, type CrossQuery } from "./crossRanking";
import { FormulaValidationError } from "./formulaEngine";

let sources: PublicRows | undefined;
let last: { universe: DirectedUniverse; id: number; result: CrossRanking } | undefined;
const cache = new Map<string, DirectedUniverse>();
const port = parentPort;
if (!port) throw new Error("ranking_worker_port_missing");
port.on("message", (msg: { id: number; sources?: PublicRows; now: number; query: CrossQuery }) => {
	const { id, query, now } = msg;
	try {
		if (msg.sources) {
			last = undefined;
			sources = msg.sources;
			cache.clear();
		}
		if (!sources) throw new Error("missing_feed");
		const key = `${query.board}:${query.viewMode}`;
		let universe = cache.get(key);
		if (!universe || now >= universe.expiresAt || now < universe.evaluatedAt) {
			universe = buildDirectedUniverse(sources, query, now);
			cache.set(key, universe);
		}
		const result = selectDirectedUniverse(universe, query, now);
		const frame: RankingFrame = { id, result, expiresAt: universe.expiresAt };
		if (last?.universe === universe && canReuseRanking(last.result, result)) {
			frame.reuse = {
				id: last.id,
				ages: result.ranked.map(({ row }) => {
					if (!row.curated) throw new Error("missing_curated_direction");
					return [row.curated.quoteAgeMs, row.curated.fundingAgeMs ?? null];
				}),
			};
			frame.result = { ...result, ranked: [], alternates: undefined };
		} else {
			last = { id, result, universe };
		}
		port.postMessage(frame);
	} catch (error) {
		port.postMessage({ id, error: error instanceof FormulaValidationError
			? { code: error.code, message: error.message } : {} });
	}
});
