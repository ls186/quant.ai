import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList } from "node:net";

const blocked = new BlockList();
for (const [address, bits] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
	["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
	["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const) blocked.addSubnet(address, bits);

const maxResponseBytes = 512 * 1024;

async function resolvePublicAddress(hostname: string, signal?: AbortSignal | null) {
	signal?.throwIfAborted();
	const pending = lookup(hostname, { family: 4, all: true });
	const addresses = signal ? await new Promise<Awaited<typeof pending>>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	}) : await pending;
	if (!addresses.length || addresses.some(({ address }) => blocked.check(address))) {
		throw new Error("LLM 服务地址未解析到允许的公网 IPv4 地址");
	}
	return addresses[0].address;
}

/** Connect to the validated IP while retaining TLS hostname verification. */
export function createLlmTestFetch(baseUrl: string): typeof fetch {
	const base = new URL(baseUrl);
	const expectedPath = base.pathname.replace(/\/$/, "") + "/chat/completions";
	return async (input, init) => {
		const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
		if (url.origin !== base.origin || url.pathname !== expectedPath || url.username || url.password ||
			url.search || url.hash || init?.method !== "POST" || typeof init.body !== "string") {
			throw new Error("LLM 连接测试请求与批准的服务地址不匹配");
		}
		const address = await resolvePublicAddress(url.hostname, init.signal);
		init.signal?.throwIfAborted();
		const body = init.body;
		const headers = Object.fromEntries(new Headers(init.headers));
		return new Promise<Response>((resolve, reject) => {
			const req = request(url, {
				method: "POST",
				headers: { ...headers, "content-length": Buffer.byteLength(body) },
				signal: init.signal ?? undefined,
				family: 4,
				agent: false,
				lookup: (_host, _options, callback) => callback(null, address, 4),
			}, (response) => {
				const status = response.statusCode ?? 502;
				if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
					response.destroy();
					reject(new Error("LLM 连接测试拒绝重定向或无效的 HTTP 响应"));
					return;
				}
				let bytes = 0;
				const chunks: Buffer[] = [];
				response.on("error", reject);
				response.on("data", (chunk: Buffer) => {
					bytes += chunk.length;
					if (bytes > maxResponseBytes) response.destroy(new Error("LLM 响应超过大小限制"));
					else chunks.push(chunk);
				});
				response.on("end", () => {
					try {
						const content = status === 204 || status === 205 ? null : Buffer.concat(chunks).toString("utf8");
						resolve(new Response(content, {
							status,
							headers: { "content-type": response.headers["content-type"] ?? "application/json" },
						}));
					} catch (error) {
						reject(error);
					}
				});
			});
			req.on("error", reject);
			req.end(body);
		});
	};
}
