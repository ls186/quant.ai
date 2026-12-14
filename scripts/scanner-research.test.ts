import assert from "node:assert/strict";
import { createClient } from "@libsql/client";

async function test() {
	process.env.DATABASE_URL = "file::memory:?cache=shared";
	const db = createClient({ url: process.env.DATABASE_URL });
	await db.execute("SELECT 1");
	process.env.BACKTEST_LLM_MODEL = "fixture";
	process.env.BACKTEST_RESEARCH_MAX_CANDIDATES = "2";
	process.env.BACKTEST_RESEARCH_TIMEOUT_MS = "1000";
	const { catalog, evidenceFor, propose, patchFor, researchInput } = await import(
		"../src/backtesting/scannerLab/research"
	);
	const { runResearchAssistant } = await import("../src/backtesting/backtestResearchAssistant");
	const opts = researchInput.parse({
		mode: "candidates",
		goal: "test",
		language: "en-US",
	});
	assert.throws(() => researchInput.parse({ ...opts, goal: "x".repeat(401) }));
	const edits = catalog(
		{ bridgeMinGrade: "A", cooldownMinutes: 1 },
		[
			{ id: "spread_quality", weight: 1, enabled: true, params: [] },
			{
				id: "momentum_surge",
				weight: 1,
				enabled: true,
				params: [{ key: "move", value: 1, min: 1, max: 2, step: 1 }],
			},
		],
		"history",
	);
	assert(!edits.some((e) => e.filter === "spread_quality" || e.to === 0));
	assert.deepEqual(patchFor([edits.length - 1], edits), {
		settings: {},
		filters: [{ id: "momentum_surge", params: { move: 2 } }],
	});
	assert.throws(() => patchFor([0, 1], edits));
	const evidence = evidenceFor(
		[
			{ at: 1, matched: ["trend"], reason: "grade" },
			{ at: 2, matched: ["private"], reason: "selected" },
		],
		2,
	);
	assert.deepEqual(evidence, {
		observations: 1,
		selected: 0,
		"reason.grade": 1,
		"hit.trend": 1,
	});
	const finding = {
		finding: "Low coverage",
		hypothesis: "Strict gates",
		counterEvidence: "Short sample",
		nextExperiment: "More data",
		evidence: [{ field: "selected", value: 0 }],
	};
	let calls = 0;
	const transport = async ({ prompt }: { prompt: string }) => {
		calls++;
		assert(!prompt.includes("private"));
		return { text: JSON.stringify({ findings: [finding], plans: [[0]] }) };
	};
	try {
		process.env.BACKTEST_RESEARCH_ENABLED = "false";
		await assert.rejects(propose("off", opts, evidence, edits, transport));
		assert.equal(calls, 0);
		process.env.BACKTEST_RESEARCH_ENABLED = "true";
		const a = await propose("sample", opts, evidence, edits, transport);
		assert.equal(a.status, "validated");
		assert.deepEqual(a.plans, [[0]]);
		assert.deepEqual(await propose("sample", opts, evidence, edits, transport), a);
		assert.equal(calls, 1);
		await assert.rejects(propose("sample", { ...opts, goal: "other" }, evidence, edits, transport));
		for (const [i, plans] of [[[99]], [[0], [0]], [[0, 1]], [[0], [1], [2]], [{ enabled: true }]].entries()) {
			const bad = await propose("bad" + i, opts, evidence, edits, async () => ({
				text: JSON.stringify({ findings: [finding], plans }),
			}));
			assert.equal(bad.status, "fallback");
			assert.deepEqual(bad.plans, []);
		}
		const diagnosis = { ...opts, mode: "diagnosis" as const };
		const invalid = await propose("badRef", diagnosis, evidence, edits, async () => ({
			text: JSON.stringify({
				findings: [{ ...finding, evidence: [{ field: "selected", value: 42 }] }],
				plans: [],
			}),
		}));
		assert.equal(invalid.status, "fallback");
		const valid = await propose("valid", diagnosis, evidence, edits, async () => ({
			text: JSON.stringify({ findings: [finding], plans: [] }),
		}));
		assert.equal(valid.findings?.length, 1);
		const legacy = await runResearchAssistant(
			{
				experimentId: "quant",
				scope: "development",
				kind: "diagnosis",
				evidence,
				enabled: true,
			},
			async () => ({ text: JSON.stringify({ findings: [finding] }) }),
		);
		assert.equal(legacy.status, "validated");
		process.env.BACKTEST_RESEARCH_TIMEOUT_MS = "20";
		const timeout = await propose("timeout", opts, evidence, edits, async () => new Promise(() => {}));
		assert.equal(timeout.status, "fallback");
		console.log("PASS isolation, evidence, allowlist, limits, duplicate calls, timeout and quant diagnosis");
	} finally {
		db.close();
	}
}
test().catch((e) => {
	console.error(e);
	process.exitCode = 1;
});
