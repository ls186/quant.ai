import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { QuantScanCoordinator } from "../../src/scheduler/quantScanCoordinator";
let release!: () => void,
	calls = 0,
	intents = 0,
	version = "v1",
	safe = true;
const gate = new Promise<void>((resolve) => {
	release = resolve;
});
const q = new QuantScanCoordinator(
	async (markets, options) => {
		calls++;
		assert.equal(options.marketReadBudgetMs, 25000);
		assert.equal(markets[0].symbol, "AAA");
		await gate;
		if (options.isCurrent()) intents++;
		return false;
	},
	() => version,
	async () => safe,
);
q.activate("scanner");
const a = q.capture("scanner")!;
const trigger = () => q.trigger("scanner", 1, a, [{ symbol: "AAA" }], 25000);
const first = trigger();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(calls, 1);
const duplicate = trigger();
assert.equal(await q.drain(5), false);
assert.equal(q.status().blocked, "handover_timeout");
q.activate("standalone");
assert(!q.capture("scanner"));
const b = q.capture("standalone")!;
await q.trigger("standalone", 2, b, [], 25000);
release();
assert.equal(await first, false);
await duplicate;
assert.equal(intents, 0);
assert.equal(calls, 1);
await trigger();
version = "v2";
await q.trigger("standalone", 3, b, [], 25000);
assert.equal(calls, 1);
safe = false;
await q.trigger("standalone", 4, q.capture("standalone")!, [], 25000);
assert.equal(calls, 1);
safe = true;
const fresh = q.capture("standalone")!;
await q.trigger("standalone", 5, fresh, [{ symbol: "AAA" }], 25000);
await q.trigger("standalone", 5, fresh, [], 25000);
assert.equal(calls, 2);
assert.equal(intents, 1);
q.activate(null);
await q.trigger("standalone", 6, fresh, [], 25000);
assert.equal(calls, 2);
console.log("PASS quant ownership");
