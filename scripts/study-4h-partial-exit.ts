/**
 * Out-of-Sample A/B/C study for 4H EMA20 GTX post-TP1 (+2.0R 50% partial) stop policies:
 *   - breakeven    : move remaining 50% stop to fee-buffered breakeven (+0.15% / -0.15%) [current]
 *   - half_risk    : tighten remaining 50% stop to -0.5R
 *   - keep_initial : retain original structural stop loss to TP2 (4.0R)
 *
 * Usage:
 *   npx tsx ./scripts/study-4h-partial-exit.ts [--days=365] [--folds=4] [--symbols=ETH,SOL,BNB,XRP,DOGE,ADA,ZEC]
 */

import {
	type PostTp1StopMode,
	runQuantLabBacktest,
} from "../src/backtesting/quantLabBacktester";

function parseArg(name: string, fallback: string): string {
	const prefix = `--${name}=`;
	const hit = process.argv.find((a) => a.startsWith(prefix));
	return hit ? hit.slice(prefix.length) : fallback;
}

const days = Number(parseArg("days", "365"));
const folds = Number(parseArg("folds", "4"));
const symbols = parseArg("symbols", "ETH,SOL,BNB,XRP,DOGE,ADA,ZEC")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);

const modes: PostTp1StopMode[] = ["breakeven", "half_risk", "keep_initial"];

async function main() {
	console.log(
		`Running 4H EMA20 GTX Post-TP1 Stop Study: days=${days}, folds=${folds}, symbols=${symbols.join(",")}`,
	);
	const rows: Array<Record<string, string | number>> = [];

	for (const mode of modes) {
		const res = await runQuantLabBacktest(
			{
				strategy: "midterm_4h_ema20_gtx",
				symbols,
				days,
				folds,
				initialEquity: 1000,
				riskPercent: 1.0,
				maxConcurrent: 3,
				tpRMultiple: 4.0,
				applyRealFunding: true,
				postTp1StopMode: mode,
				label: `study-post-tp1-${mode}`,
			},
			{ persist: false },
		);
		const s = res.summary;
		const tb = s.tripleBarrier;
		rows.push({
			mode,
			trades: s.trades,
			winRatePct: s.winRatePct,
			returnPct: s.returnPct,
			profitFactor: s.profitFactor,
			maxDdPct: s.maxDrawdownPct,
			calmar: s.calmarRatio,
			posFolds: `${s.positiveFolds}/${s.totalFolds}`,
			avgMfeR: tb?.avgMfeR ?? "-",
			avgRealR: tb?.avgRealizedR ?? "-",
			exitEff: tb?.avgExitEfficiency ?? "-",
			prematurePct:
				tb !== undefined ? `${(tb.prematureExitRate * 100).toFixed(1)}%` : "-",
		});
	}

	console.table(rows);
}

main().catch((err) => {
	console.error("Study failed:", err);
	process.exit(1);
});
