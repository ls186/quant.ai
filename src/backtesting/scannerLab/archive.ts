import { mkdir, readdir, stat, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";

const pack = promisify(gzip),
	unpack = promisify(gunzip);
const limit = 384 * 1024 * 1024;
const day = 86400000;
export const folder = (id: string) =>
	join(".voltagent", "scanner-lab", createHash("sha256").update(id).digest("hex").slice(0, 16));
let next = 0,
	busy = false,
	dropped = 0;
export const missedCaptures = () => dropped;
export async function archiveFiles(id: string) {
	const dir = folder(id);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return (await readdir(dir))
		.filter((n) => /^\d{13}\.gz$/.test(n))
		.sort()
		.reverse();
}
async function prune(id: string) {
	let bytes = 0;
	for (const name of await archiveFiles(id)) {
		const file = join(folder(id), name);
		bytes += (await stat(file)).size;
		if (bytes > limit || Number(name.slice(0, 13)) < Date.now() - 7 * day) await unlink(file);
	}
}
let lastCleanup = 0;
// No queue growth, even when disk I/O stalls. Never delay a scan for compression.
export function rollingCapture(id: string) {
	const now = Date.now();
	if (now < next || process.env.SCANNER_LAB_CAPTURE === "false") return;
	next = now + 60000;
	if (busy) {
		dropped++;
		return;
	}
	const path = join(folder(id), now + ".gz");
	return {
		path,
		save: async (payload: any) => {
			if (
				payload.outcome.status !== "complete" ||
				!payload.configurationStable ||
				payload.omittedReads ||
				payload.omittedGateObservations
			) {
				dropped++;
				return;
			}
			busy = true;
			try {
				await mkdir(folder(id), { recursive: true, mode: 0o700 });
				const data = await pack(JSON.stringify(payload), { level: 1 });
				await writeFile(path + ".tmp", data, { mode: 0o600 });
				await rename(path + ".tmp", path);
				if (now - lastCleanup >= 300000) {
					await prune(id);
					lastCleanup = now;
				}
			} catch {
				dropped++;
				await unlink(path + ".tmp").catch(() => {});
			} finally {
				busy = false;
			}
		},
	};
}
export async function loadFrames(id: string, from: number, end: number, symbols: string[]) {
	const files = (await archiveFiles(id)).filter((n) => +n.slice(0, 13) >= from && +n.slice(0, 13) < end);
	let skipped = Math.max(0, files.length - 240),
		bytes = 0;
	const frames = [];
	for (const [index, name] of files.slice(0, 240).entries()) {
		try {
			const buffer = await unpack(await readFile(join(folder(id), name)), { maxOutputLength: 24000000 });
			const p = JSON.parse(buffer.toString());
			if (
				p.configuration.executionEnvironmentId !== id ||
				!p.configurationStable ||
				p.outcome.status !== "complete" ||
				p.omittedPolicyReads
			)
				throw Error();
			const match = (s: string) => symbols.includes(String(s).replace(/_?USDT$/, ""));
			const market = p.observation.map((r: any) => r.market).filter((m: any) => match(m.symbol));
			if (!market.length || p.startedAt >= end || p.startedAt < from) {
				skipped++;
				continue;
			}
			const frame = {
				at: p.startedAt,
				market,
				reads: p.candleReads.filter((r: any) => match(r.contract)),
				books: p.bookReads.filter((r: any) => match(r.request.symbol)),
				gates: p.gateObservations.filter((r: any) => match(r.symbol)),
				configHash: p.configurationHash,
				source: p.build?.sourceHash,
			};
			bytes += Buffer.byteLength(JSON.stringify(frame));
			if (bytes > 24000000) {
				skipped += Math.min(240, files.length) - index;
				break;
			}
			frames.push(frame);
		} catch {
			skipped++;
		}
	}
	return { frames: frames.reverse(), skipped };
}

// Independent of signal frames: legacy final candidates cannot reconstruct discovery.
export {readDiscoveryArchive,replayDiscovery} from "../../marketDiscovery/archive";
