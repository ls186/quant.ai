import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import {
	chartPeriods,
	type PortfolioCandleHub,
	type Exchange,
} from "../services/portfolioCandleHub";

export function portfolioCandleStream(
	c: Context,
	portfolioCandles: PortfolioCandleHub,
	exchange: Exchange,
) {
	const symbol = c.req.query("symbol") || "";
	const timeframe = c.req.query("timeframe") || "";
	if (!/^[A-Z0-9]{1,32}$/.test(symbol) || !chartPeriods.has(timeframe))
		return c.json({ error: "合约或周期无效" }, 400);
	c.header("X-Accel-Buffering", "no");
	c.header("Cache-Control", "no-store, no-transform");
	return streamSSE(c, async (stream) => {
		let busy = false;
		let finish!: () => void;
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		stream.onAbort(finish);
		const release = portfolioCandles.subscribe(
			exchange,
			symbol,
			timeframe,
			(frame) => {
				if (busy) {
					finish();
					return;
				}
				busy = true;
				void stream
					.writeSSE({ data: JSON.stringify(frame) })
					.catch(finish)
					.finally(() => {
						busy = false;
					});
			},
		);
		// Periodic reconnect revalidates the existing read-only dashboard session.
		const expiry = setTimeout(finish, 5 * 60_000);
		try {
			await stream.writeSSE({
				data: '{"mode":"delayed","bars":[]}',
				retry: 5000,
			});
			await done;
		} finally {
			clearTimeout(expiry);
			release();
		}
	});
}
