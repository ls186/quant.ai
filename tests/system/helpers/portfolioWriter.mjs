import "./safetyPreload.mjs";
import { createClient } from "@libsql/client";
import { adjudicate } from "../../../src/portfolio/planner.ts";
import { reserveEntry } from "../../../src/portfolio/reservation.ts";
import { setTimeout as wait } from "node:timers/promises";
const [url, id, at] = process.argv.slice(2);
if (!url.includes("portfolio-test-") || !url.endsWith("/fixture.db"))
	throw Error("fixture required");
const db = createClient({ url });
try {
	await db.execute("PRAGMA busy_timeout=3000");
	const row = (
		await db.execute({
			sql: "SELECT snapshot,proposal FROM ai_portfolio_cycles WHERE id=?",
			args: [id],
		})
	).rows[0];
	const s = JSON.parse(row.snapshot);
	const v = adjudicate(s, JSON.parse(row.proposal), Date.now());
	await wait(Math.max(0, Number(at) - Date.now()));
	console.log(await reserveEntry(db, s, v));
} catch (e) {
	if (!/risk_reservation_pending|SQLITE_BUSY/.test(String(e))) throw e;
	console.log("blocked");
} finally {
	db.close();
}
