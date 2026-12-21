import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { GateRestPoller } from "../../src/scanner/dataAcquisition/gateRestPoller";
import { OkxRestPoller } from "../../src/scanner/dataAcquisition/okxRestPoller";
import { BinanceRestPoller } from "../../src/scanner/dataAcquisition/binanceRestPoller";
import { scannerEventBus as bus } from "../../src/scanner/utils/eventBus";
for (const Cls of [GateRestPoller, BinanceRestPoller, OkxRestPoller]) {
	const poller: any = new Cls();
	const coarse = () =>
		Cls === GateRestPoller ? poller.pollCoarse() : poller.coarsePoll();
	const fine = () =>
		Cls === GateRestPoller ? poller.pollFine() : poller.finePoll();
	const events: string[] = [];
	const receive = (rows: any[]) => {
		events.push(rows[0].symbol);
	};
	bus.on("market:fine_snapshots", receive);
	try {
		poller.isRunning = true;
		poller.fetchMarketSnapshots = async () => [{ symbol: "OLD" }];
		await coarse();
		await fine();
		assert.deepEqual(events, ["OLD"]);
		poller.fetchMarketSnapshots = async () => {
			throw Error("fixture_disconnect");
		};
		await coarse();
		await fine();
		assert.deepEqual(events, ["OLD"]);
		poller.fetchMarketSnapshots = async () => [{ symbol: "RECOVERED" }];
		await coarse();
		await fine();
		poller.lastCoarseScanTime -= 90000;
		await fine();
		assert.deepEqual(events, ["OLD", "RECOVERED"]);
		await coarse();
		poller.fetchMarketSnapshots = async () => [];
		await coarse();
		await fine();
		assert.equal(events.length, 2);
		for (const fail of [false, true]) {
			let complete!: (rows: any[]) => void, reject!: (e: Error) => void;
			let calls = 0;
			const deferred = new Promise<any[]>((resolve, deny) => {
				complete = resolve;
				reject = deny;
			});
			poller.fetchMarketSnapshots = () => {
				calls++;
				return deferred;
			};
			const pending = coarse();
			if (Cls === GateRestPoller) {
				await coarse();
				assert.equal(calls, 1);
			}
			poller.stop();
			assert.deepEqual(poller.cachedFullSnapshot, []);
			poller.isRunning = true;
			poller.fetchMarketSnapshots = async () => [{ symbol: "NEW" }];
			await coarse();
			if (fail) reject(Error("outdated_error"));
			else complete([{ symbol: "LATE" }]);
			await pending;
			await fine();
			assert.equal(events.at(-1), "NEW");
		}
		assert.deepEqual(events, ["OLD", "RECOVERED", "NEW", "NEW"]);
	} finally {
		poller.stop();
		bus.off("market:fine_snapshots", receive);
	}
}
console.log(
	"PASS cache invalidation, restart, delayed error and duplicate Gate ticks",
);

const poller: any = new GateRestPoller();
const saved = globalThis.fetch;
let attempts = 0;
const disconnected = () =>
	new TypeError("fetch failed", {
		cause: Object.assign(
			new Error(
				"Client network socket disconnected before secure TLS connection was established",
			),
			{ code: "ECONNRESET" },
		),
	});
try {
	globalThis.fetch = async () => {
		attempts++;
		if (attempts === 1) throw disconnected();
		return new Response("", { status: 503 });
	};
	await assert.rejects(poller.fetchMarketSnapshots(), /503/);
	assert.equal(attempts, 2);
	attempts = 0;
	globalThis.fetch = async () => {
		attempts++;
		throw disconnected();
	};
	await assert.rejects(poller.fetchMarketSnapshots(), /fetch failed/);
	assert.equal(attempts, 2);
	attempts = 0;
	globalThis.fetch = async () => {
		attempts++;
		throw new TypeError("fetch failed", {
			cause: Object.assign(new Error("read ECONNRESET"), {
				code: "ECONNRESET",
			}),
		});
	};
	await assert.rejects(poller.fetchMarketSnapshots(), /fetch failed/);
	assert.equal(attempts, 1);
	attempts = 0;
	globalThis.fetch = async () => {
		attempts++;
		poller.stop();
		throw disconnected();
	};
	await assert.rejects(poller.fetchMarketSnapshots(), /fetch failed/);
	assert.equal(attempts, 1);
	attempts = 0;
	globalThis.fetch = async () => {
		attempts++;
		return new Response("", { status: 429, headers: { "Retry-After": "100" } });
	};
	await assert.rejects(poller.fetchMarketSnapshots(), /429/);
	assert.equal(attempts, 1);
} finally {
	globalThis.fetch = saved;
	poller.stop();
}
console.log("PASS retry only before TLS, once within the poll deadline");
