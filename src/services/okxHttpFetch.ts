import * as dns from "node:dns";
import type { IncomingHttpHeaders } from "node:http";
import * as https from "node:https";

type EnvLike = Record<string, string | undefined>;

type MinimalFetchResponse = Pick<Response, "ok" | "status" | "statusText" | "headers" | "json" | "text" | "url">;

function errorText(error: unknown): string {
	const anyError = error as any;
	return `${anyError?.message || ""} ${anyError?.cause?.code || ""} ${anyError?.cause?.message || ""}`;
}

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
	if (!headers) return {};
	if (headers instanceof Headers) {
		return Object.fromEntries(headers.entries());
	}
	if (Array.isArray(headers)) {
		return Object.fromEntries(headers.map(([key, value]) => [key, value]));
	}
	return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, String(value)]));
}

function createHeaders(rawHeaders: IncomingHttpHeaders): Headers {
	const headers = new Headers();
	for (const [key, value] of Object.entries(rawHeaders)) {
		if (Array.isArray(value)) {
			for (const item of value) headers.append(key, item);
		} else if (value !== undefined) {
			headers.set(key, String(value));
		}
	}
	return headers;
}

export function getOkxDnsFallbackHost(env: EnvLike = process.env): string {
	const host = String(env.OKX_DNS_FALLBACK_HOST || "okx.com").trim();
	return host || "okx.com";
}

export function shouldUseOkxDnsFallback(url: string, error: unknown, env: EnvLike = process.env): boolean {
	if (env.OKX_DNS_FALLBACK_ENABLED === "false") return false;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:" || parsed.hostname !== "www.okx.com") return false;
	const text = errorText(error);
	return text.includes("ENOTFOUND") || text.includes("getaddrinfo");
}

async function fetchWithOkxDnsFallback(url: string, init: RequestInit | undefined, env: EnvLike): Promise<Response> {
	init?.signal?.throwIfAborted();
	const parsed = new URL(url);
	const fallbackHost = getOkxDnsFallbackHost(env);
	const headers = normalizeHeaders(init?.headers);
	const body = init?.body;

	return new Promise<Response>((resolve, reject) => {
		const cleanup = () => init?.signal?.removeEventListener("abort", onAbort);
		const fail = (error: Error) => { cleanup(); reject(error); };
		const onAbort = () => req.destroy(new DOMException("The operation was aborted.", "AbortError"));
		const req = https.request({
			protocol: parsed.protocol,
			hostname: parsed.hostname,
			port: parsed.port || 443,
			path: `${parsed.pathname}${parsed.search}`,
			method: init?.method || "GET",
			headers,
			lookup(hostname, options, callback) {
				if (hostname === "www.okx.com") {
					dns.lookup(fallbackHost, options, callback);
					return;
				}
				dns.lookup(hostname, options, callback);
			},
		}, (res) => {
			const chunks: Buffer[] = [];
			res.on("error", fail);
			res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
			res.on("end", () => {
				cleanup();
				const responseText = Buffer.concat(chunks).toString("utf8");
				const responseHeaders = createHeaders(res.headers);
				const response: MinimalFetchResponse = {
					ok: Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300),
					status: res.statusCode || 0,
					statusText: res.statusMessage || "",
					url,
					headers: responseHeaders,
					text: async () => responseText,
					json: async () => JSON.parse(responseText),
				};
				resolve(response as Response);
			});
		});

		req.on("error", fail);
		init?.signal?.addEventListener("abort", onAbort, { once: true });

		if (typeof body === "string" || body instanceof Buffer || body instanceof Uint8Array) {
			req.write(body);
		} else if (body !== undefined && body !== null) {
			req.destroy(new Error("OKX DNS fallback only supports string or buffer request bodies"));
			return;
		}
		req.end();
	});
}

export async function okxFetch(url: string, init?: RequestInit, env: EnvLike = process.env): Promise<Response> {
	const safeInit: RequestInit = { ...init, redirect: "error" };
	try {
		return await fetch(url, safeInit);
	} catch (error) {
		if (!shouldUseOkxDnsFallback(url, error, env)) {
			throw error;
		}
		return fetchWithOkxDnsFallback(url, safeInit, env);
	}
}
