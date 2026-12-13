import WebSocket from "ws";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "portfolio-candles", level: "info" });
export type Exchange = "binance" | "okx" | "gate";
export type ChartBar = {
	time: number;
	open: number;
	high: number;
	low: number;
	close: number;
	volume: number;
};
type Frame = { bars: ChartBar[]; mode: "live" | "delayed" | "snapshot" };
type Listener = (frame: Frame) => void;
export const chartPeriods = new Set([
	"1m",
	"3m",
	"5m",
	"15m",
	"30m",
	"1h",
	"4h",
	"1d",
]);

export function candleWire(
	exchange: Exchange,
	symbol: string,
	timeframe: string,
) {
	const demo = process.env[exchange.toUpperCase() + "_USE_TESTNET"] === "true";
	const pair = symbol + "USDT";
	const instId = symbol + "-USDT-SWAP";
	const channel = "candle" + timeframe.replace("h", "H").replace("d", "D");
	const contract = symbol + "_USDT";
	if (exchange === "binance")
		return {
			url:
				process.env.BINANCE_WS_URL ||
				(demo
					? "wss://stream.binancefuture.com/market/ws"
					: "wss://fstream.binance.com/market/ws"),
			message: {
				method: "SUBSCRIBE",
				params: [pair.toLowerCase() + "@kline_" + timeframe],
				id: 1,
			},
			rows(m: any) {
				const k = m.k;
				return m.e === "kline" && m.s === pair && k?.i === timeframe
					? [[k.t / 1000, k.o, k.h, k.l, k.c, k.v]]
					: [];
			},
		};
	if (exchange === "okx")
		return {
			url: demo
				? "wss://wspap.okx.com:8443/ws/v5/business"
				: "wss://ws.okx.com:8443/ws/v5/business",
			message: { op: "subscribe", args: [{ channel, instId }] },
			rows(m: any) {
				return m.arg?.channel === channel &&
					m.arg.instId === instId &&
					Array.isArray(m.data)
					? m.data.map((r: any[]) => [Number(r[0]) / 1000, ...r.slice(1, 6)])
					: [];
			},
		};
	return {
		url: demo
			? "wss://ws-testnet.gate.com/v4/ws/futures/usdt"
			: "wss://fx-ws.gateio.ws/v4/ws/usdt",
		message: {
			time: Math.floor(Date.now() / 1000),
			channel: "futures.candlesticks",
			event: "subscribe",
			payload: [timeframe, contract],
		},
		rows(m: any) {
			return m.channel === "futures.candlesticks" &&
				m.event === "update" &&
				Array.isArray(m.result)
				? m.result
						.filter((r: any) => r.n === timeframe + "_" + contract)
						.map((r: any) => [r.t, r.o, r.h, r.l, r.c, r.v])
				: [];
		},
	};
}

function parseBar(values: unknown[]): ChartBar | undefined {
	if (values.length !== 6 || values.some((v) => v == null || v === "")) return;
	const [time, open, high, low, close, volume] = values.map(Number);
	if (
		!Number.isSafeInteger(time) ||
		time <= 0 ||
		time > Date.now() / 1000 + 1 ||
		![open, high, low, close, volume].every(Number.isFinite) ||
		low <= 0 ||
		volume < 0 ||
		low > Math.min(open, close) ||
		high < Math.max(open, close)
	)
		return;
	return { time, open, high, low, close, volume };
}

// One producer per exchange/environment/contract/period, independent of trading subscriptions.
export class PortfolioCandleHub {
	private feeds = new Map<
		string,
		{ listeners: Set<Listener>; stop: () => void }
	>();
	private reads = 0;
	constructor(
		private readTail: (symbol: string, period: string) => Promise<ChartBar[]>,
		private connect = (url: string) =>
			new WebSocket(url, {
				handshakeTimeout: 6000,
				maxPayload: 65536,
				perMessageDeflate: false,
			}),
	) {}

	subscribe(
		exchange: Exchange,
		symbol: string,
		period: string,
		listener: Listener,
	) {
		const env = exchange.toUpperCase();
		const key = [
			exchange,
			process.env[env + "_USE_TESTNET"],
			symbol,
			period,
		].join("/");
		let feed = this.feeds.get(key);
		if (!feed) {
			if (this.feeds.size >= 12) throw new Error("图表订阅已满");
			feed = this.start(exchange, symbol, period);
			this.feeds.set(key, feed);
		}
		if (feed.listeners.size >= 64) throw new Error("图表连接已满");
		feed.listeners.add(listener);
		return () => {
			if (!feed.listeners.delete(listener) || feed.listeners.size) return;
			feed.stop();
			this.feeds.delete(key);
		};
	}

	private start(exchange: Exchange, symbol: string, period: string) {
		const listeners = new Set<Listener>();
		const pending = new Map<number, ChartBar>();
		let socket: WebSocket | undefined;
		let stopped = false,
			reading = false,
			lastLive = 0,
			lastRead = 0,
			lastConnect = 0,
			lastSend = 0;
		const opened = Date.now();
		let mode: Frame["mode"] = "delayed";
		const duration =
			parseInt(period) *
			(period.endsWith("m") ? 60 : period.endsWith("h") ? 3600 : 86400);
		const current = (bar: ChartBar) =>
			bar.time + duration >= Date.now() / 1000 - 3;
		const connect = () => {
			const wire = candleWire(exchange, symbol, period);
			if (exchange === "binance" && process.env.BINANCE_WS_URL) {
				const expected =
					process.env.BINANCE_USE_TESTNET === "true"
						? "wss://stream.binancefuture.com"
						: "wss://fstream.binance.com";
				if (new URL(wire.url).origin !== expected) return;
			}
			const ws = (socket = this.connect(wire.url));
			ws.on("open", () => ws.send(JSON.stringify(wire.message)));
			ws.on("error", () => ws.terminate());
			ws.on("close", () => {
				if (ws === socket) {
					socket = undefined;
					mode = "delayed";
				}
			});
			ws.on("message", (bytes) => {
				if (stopped || socket !== ws) return;
				try {
					const msg = JSON.parse(bytes.toString());
					for (const row of wire.rows(msg)) {
						const bar = parseBar(row);
						if (
							!bar ||
							bar.time + duration * 2 < Date.now() / 1000 ||
							(!pending.has(bar.time) && pending.size >= 8)
						)
							continue;
						pending.set(bar.time, bar);
						if (current(bar)) {
							lastLive = Date.now();
							mode = "live";
						}
					}
				} catch {
					/* Ignore heartbeat and malformed market frames. */
				}
			});
		};
		const tick = () => {
			const now = Date.now();
			const allowWs =
				process.env[exchange.toUpperCase() + "_USE_WEBSOCKET"] !== "false";
			if (allowWs && !socket && now - lastConnect >= 60000) {
				lastConnect = now;
				try {
					connect();
				} catch {
					mode = "delayed";
				}
			}
			if (socket && now - Math.max(lastLive, lastConnect) >= 18000)
				socket.terminate();
			if (now - lastLive >= 10000) {
				if (mode === "live") mode = "delayed";
				if (
					(!allowWs || now - opened >= 10000) &&
					!reading &&
					this.reads < 2 &&
					now - lastRead >= 15000
				) {
					reading = true;
					this.reads++;
					lastRead = now;
					this.readTail(symbol, period)
						.then((rows) => {
							if (stopped || lastLive >= now) return;
							for (const r of rows) {
								const bar = parseBar([
									r.time,
									r.open,
									r.high,
									r.low,
									r.close,
									r.volume,
								]);
								if (bar) pending.set(bar.time, bar);
							}
							mode =
								rows.length && current(rows[rows.length - 1])
									? "snapshot"
									: "delayed";
						})
						.catch(() => {
							if (!stopped && lastLive < now) mode = "delayed";
						})
						.finally(() => {
							reading = false;
							this.reads--;
						});
				}
			}
			if (pending.size || now - lastSend >= 5000) {
				const frame = {
					mode,
					bars: Array.from(pending.values()).sort((a, b) => a.time - b.time),
				};
				pending.clear();
				lastSend = now;
				for (const fn of listeners) fn(frame);
			}
		};
		const timer = setInterval(tick, 1000);
		timer.unref();
		logger.debug("图表行情订阅", { exchange, symbol, period });
		return {
			listeners,
			stop() {
				stopped = true;
				clearInterval(timer);
				socket?.terminate();
				pending.clear();
			},
		};
	}
}
