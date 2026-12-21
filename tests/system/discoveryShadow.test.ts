import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { compareViews } from "../../src/marketDiscovery/shadow";
const a = {
	scope: "fixture",
	batchId: 1,
	budgetMs: 50,
	status: "ready" as const,
	route: "scanner" as const,
	items: [
		{ symbol: "AAA", timestamp: 1, bid: 4, sources: ["volume"] },
		{ symbol: "BBB" },
	],
};
assert.deepEqual(compareViews(a, structuredClone(a)), []);
assert.deepEqual(compareViews(a, { ...a, items: [...a.items].reverse() }), [
	"order",
]);
for (const [key, patch] of Object.entries({
	quote: { bid: undefined },
	time: { assembledAt: 2 },
	sources: { sources: [] },
})) {
	assert(
		compareViews(a, {
			...a,
			items: [{ ...a.items[0], ...patch }, a.items[1]],
		}).includes(key),
	);
}
assert.deepEqual(compareViews(a, { ...a, route: "portfolio" }), ["route"]);
assert.deepEqual(
	compareViews(a, { ...a, items: [a.items[0], { symbol: "CCC" }] }),
	["missing:BBB", "added:CCC"],
);

const { quote } = await import("../../src/marketDiscovery/metrics");
for (const timestamp of [100, 15100, 30100, 45100]) {
	const row = quote({
		symbol: "AAA",
		timestamp,
		lastRestUpdate: 100,
		lastWsUpdate: 0,
	});
	assert.equal(row.timestamp, 100);
	assert.equal(row.assembledAt, timestamp);
}

const { auditWindow } = await import("../../scripts/discovery-window");
const hour = 3600000;
const plan = {
	from: 1700000000000,
	until: 1700000000000 + 169 * hour,
	periodMs: hour,
};
const lines = Array.from({ length: 169 }, (_, index) => {
	const due = plan.from + index * hour;
	return {
		venue: "gate",
		started: plan.from,
		index,
		at: due,
		due,
		shadowReady: true,
		selected: ["BTC"],
		observed: 1,
		snapshotId: String(index),
		diff: [] as string[],
		requests: [{ path: "/tickers", status: 200 }],
	};
});
const audit = (rows: typeof lines) =>
	auditWindow(plan, "gate", rows, plan.until);
assert.equal(audit(lines).poolWindowPass, true);
assert.equal(audit(lines).replayWindowPass, false);
assert.equal(audit(lines.slice(0, -1)).poolWindowPass, false);
assert.equal(audit(lines.slice(1)).poolWindowPass, false);
assert.equal(audit(lines).runtime.httpMs.p95, null);
const measured = auditWindow(
	plan,
	"gate",
	lines.map((r, i) => ({
		...r,
		cpu: { user: 1000, system: 2000 },
		requests: [
			{ path: "/tickers", ms: i, weight: i === 3 ? "21" : null, status: 200 },
		],
	})),
	plan.until,
);
assert.equal(measured.runtime.httpMs.p95, 160);
assert.equal(measured.runtime.usedWeight1m.n, 1);
assert.equal(measured.runtime.cpuMs.max, 3);
assert.equal(audit(lines.slice(2)).poolWindowPass, false);
const repeated = audit([
	...lines,
	{ ...lines[4], requests: [{ path: "/tickers", status: 429 }] },
]);
assert.equal(repeated.duplicate, 1);
assert.equal(repeated.limited, 1);
assert.equal(repeated.poolWindowPass, false);
assert.equal(
	audit([...lines, { ...lines[3], at: plan.until + 1 }]).poolWindowPass,
	false,
);
const diff = structuredClone(lines);
diff[60].diff.push("order");
assert.equal(audit(diff).poolWindowPass, false);
const reused = structuredClone(lines);
reused[4].snapshotId = reused[3].snapshotId;
assert.equal(audit(reused).poolWindowPass, false);
const routes = {
	from: plan.from,
	venue: "gate",
	failures: 0,
	gaps: 0,
	results: lines.map((r) => ({
		id: r.snapshotId,
		digest: "fixture",
		deny: [] as string[],
		fine: 1,
		pool: 1,
		calls: [
			["scanner", 12000, 1],
			["standalone", 25000, 3],
		],
	})),
};
routes.results.push({ ...routes.results[0], deny: ["BTC"] });
assert.equal(
	auditWindow(plan, "gate", lines, plan.until, routes).replayWindowPass,
	true,
);
routes.results[1].calls[0][1] = 1;
assert.equal(
	auditWindow(plan, "gate", lines, plan.until, routes).replayWindowPass,
	false,
);
console.log("PASS shadow observation windows");

const { observerRequestAllowed, primaryOkxTickers } = await import(
	"../../scripts/discovery-observer-guard"
);
const alt = primaryOkxTickers.replace("www.", "");
const failed = { status: 0, transportFailure: true, primaryTicker: true };
const allow = (
	changes: Partial<typeof failed> = {},
	url = alt,
	method = "GET",
	cooling = false,
	count = 1,
	venue = "okx",
) =>
	observerRequestAllowed(
		venue,
		[primaryOkxTickers],
		url,
		method,
		Array(count).fill({ ...failed, ...changes }),
		cooling,
	);
assert(allow());
assert(!allow({ transportFailure: false }));
assert(!allow({ primaryTicker: false }));
for (const status of [200, 403, 418, 429, 500]) assert(!allow({ status }));
assert(!allow({}, alt, "POST"));
assert(!allow({}, alt, "GET", true));
assert(!allow({}, alt, "GET", false, 3));
assert(!allow({}, alt, "GET", false, 1, "gate"));
assert(!allow({}, alt + "&test=1"));
assert(!allow({}, alt, "GET", false, 0));

const interrupted = auditWindow(
	plan,
	"gate",
	[
		{
			...lines[0],
			requests: [{ path: "/tickers", status: 200, bytes: 0, ms: 0 }],
		},
	],
	plan.from + hour,
);
assert.equal(interrupted.failedRequests, 1);
assert.equal(interrupted.runtime.incompleteBodies, 1);
assert.equal(interrupted.runtime.httpMs.n, 0);
assert.equal(interrupted.runtime.byEndpoint["/tickers"].errors, 1);
assert.equal(interrupted.compared, 0);

for (const status of [403, 418, 429, 451]) {
	assert(!allow({ status }, primaryOkxTickers));
	const denied = auditWindow(
		plan,
		"gate",
		lines.map((r, i) =>
			i === 5 ? { ...r, requests: [{ path: "/tickers", status }] } : r,
		),
		plan.until,
	);
	assert.equal(denied.limited, Number([418, 429].includes(status)));
	assert.equal(denied.accessDenied, Number([403, 451].includes(status)));
	if (denied.accessDenied) assert.equal(denied.poolWindowPass, false);
}

// Exercise the observer with a local fetch stub; a second run must stop before fetch.
const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
const { join, resolve } = await import("node:path");
const { tmpdir } = await import("node:os");
const { pathToFileURL } = await import("node:url");
const { spawnSync } = await import("node:child_process");
const dir = mkdtempSync(join(tmpdir(), "discovery-denied-"));
const mock = join(dir, "deny.mjs");
writeFileSync(
	mock,
	`import {appendFileSync} from "node:fs";
globalThis.fetch=async url=>{appendFileSync(new URL("./calls.txt",import.meta.url),String(url)+"\\n");return new Response("denied",{status:451});};`,
);
const observe = (venue = "binance", count = 2) =>
	spawnSync(
		process.execPath,
		[
			"--import",
			import.meta.resolve("tsx"),
			"--import",
			pathToFileURL(resolve("tests/system/helpers/safetyPreload.mjs")).href,
			"--import",
			pathToFileURL(mock).href,
			resolve("scripts/discovery-observe.ts"),
			venue,
			String(count),
			"60",
			"pilot",
		],
		{ cwd: dir, timeout: 20000, encoding: "utf8", windowsHide: true },
	);
const firstAttempt = observe();
assert.equal(firstAttempt.status, 0, firstAttempt.stderr);
assert.equal(
	JSON.parse(
		readFileSync(join(dir, "reports/public-observation/binance/STOP"), "utf8"),
	).reason,
	"public_http_451",
);
const secondAttempt = observe();
assert.notEqual(secondAttempt.status, 0);
assert.match(secondAttempt.stderr, /observer_stopped/);
assert.equal(
	readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n").length,
	1,
);

writeFileSync(
	mock,
	`globalThis.fetch=async()=>({status:429,headers:new Headers({"retry-after":"120"}),arrayBuffer:async()=>{throw Error("interrupted")}});`,
);
const interruptedLimit = observe("gate", 1);
assert.equal(interruptedLimit.status, 0, interruptedLimit.stderr);
const limitedRow = JSON.parse(
	readFileSync(
		join(dir, "reports/public-pilot/gate/observations.jsonl"),
		"utf8",
	),
);
assert.equal(limitedRow.requests.length, 1);
assert.equal(limitedRow.requests[0].status, 429);
assert(limitedRow.cooldown >= limitedRow.at + 120000);
