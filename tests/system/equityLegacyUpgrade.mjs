// Optional argument: path to a local checkout of the old release with dependencies.
// Without it, exercise the same v0 CSV and v1 policy schema using the current writer.
import "./helpers/offlineTrading.mjs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const previous = process.argv[2] || fileURLToPath(new URL("../../", import.meta.url));
const url = process.env.DATABASE_URL;
for (const [raw, mode, allowed, pending, stored] of [
	["SPY_PERP", "manage_only", "", "SPY", ""],
	["NVDA,SPY_PERP", "normal", "NVDA", "SPY", ""],
	["NVDA", "normal", "NVDA", "", "v1"],
	["SPY_PERP", "manage_only", "", "SPY", "paused"],
]) {
	execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./helpers/seedLegacyEquity.mjs", import.meta.url))], {
		cwd: previous,
		env: { ...process.env, TEST_UPGRADE_DB: url, TEST_CSV: raw, TEST_MODE: mode, TEST_STORED: stored },
	});
	execFileSync(process.execPath, [
		"--import", "tsx", fileURLToPath(new URL("./helpers/equityColdStart.mjs", import.meta.url)),
		url, mode, allowed, pending, stored,
	]);
}
console.log("PASS equity legacy upgrade", previous);
