import {lookup} from "node:dns/promises";
import {request} from "node:https";
import {BlockList} from "node:net";
import {SYSTEM_STABLE_NEWS_FEED_URLS} from "../config/systemDefaultParams";

const defaultHosts = new Set(SYSTEM_STABLE_NEWS_FEED_URLS.split("\n").map(url => new URL(url).hostname));
defaultHosts.add("blockworks.com");
defaultHosts.add("www.bls.gov");

const nonPublic = new BlockList();
for (const [address, bits] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
	["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
	["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const) nonPublic.addSubnet(address, bits);

const MAX_FEED_BYTES = 2 * 1024 * 1024;

export function checkNewsFeedDestination(raw: string, allowedHosts?: ReadonlySet<string>): URL {
	const url = new URL(raw);
	if (!allowedHosts && url.hostname === "blockworks.co" && url.pathname === "/feed/") {
		url.hostname = "blockworks.com";
	}
	const extraHosts = (process.env.NEWS_INSIGHT_ALLOWED_HOSTS || "").toLowerCase().split(/[\s,]+/);
	// 指定 allowedHosts 时只允许该集合（例如宏观日历源），不复用新闻源白名单。
	const permitted = allowedHosts
		? allowedHosts.has(url.hostname)
		: defaultHosts.has(url.hostname) || extraHosts.includes(url.hostname);
	if (url.protocol !== "https:" || url.port || url.username || url.password || !permitted) {
		throw new Error(allowedHosts ? "日历源需使用已允许域名的 HTTPS 地址" : "新闻源需使用已允许域名的 HTTPS 地址");
	}
	return url;
}

function resolveAddresses(hostname: string, signal?: AbortSignal | null) {
	signal?.throwIfAborted();
	const pending = lookup(hostname, {family: 4, all: true});
	if (!signal) return pending;
	return new Promise<Awaited<typeof pending>>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, {once: true});
		void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

/** Resolve once and pin the connection to a validated public IPv4 address. */
export async function fetchTrustedNewsFeed(raw: string, init: RequestInit = {}, allowedHosts?: ReadonlySet<string>) {
	const url = checkNewsFeedDestination(raw, allowedHosts);
	const addresses = await resolveAddresses(url.hostname, init.signal);
	if (addresses.length === 0 || addresses.some(({address}) => nonPublic.check(address))) {
		throw new Error("新闻源无法解析为允许的公网地址");
	}
	init.signal?.throwIfAborted();
	return new Promise<{ok: boolean; status: number; headers: Headers; text: () => Promise<string>}>((resolve, reject) => {
		const req = request(url, {
			headers: Object.fromEntries(new Headers(init.headers)),
			signal: init.signal || undefined,
			family: 4,
			agent: false,
			lookup: (_host, _options, callback) => callback(null, addresses[0].address, 4),
		}, response => {
			const status = response.statusCode ?? 0;
			const headers = new Headers();
			for (const [name, value] of Object.entries(response.headers)) {
				if (typeof value === "string") headers.set(name, value);
			}
			const ok = status >= 200 && status < 300;
			if (!ok) {
				response.destroy();
				resolve({ok, status, headers, text: async () => ""});
				return;
			}
			const chunks: Buffer[] = [];
			let bytes = 0;
			response.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > MAX_FEED_BYTES) response.destroy(new Error("新闻源响应超过 2 MiB"));
				else chunks.push(chunk);
			});
			response.on("error", reject);
			response.on("end", () => resolve({
				ok, status, headers, text: async () => Buffer.concat(chunks).toString("utf8"),
			}));
		});
		req.on("error", reject);
		req.end();
	});
}
