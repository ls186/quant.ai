const DEFAULT_OKX_REST_BASE_URL = "https://www.okx.com";
const DEFAULT_OKX_REST_FALLBACK_URL = "https://okx.com";

type EnvLike = Record<string, string | undefined>;

function uniqueUrls(urls: string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const url of urls) {
		if (!url || seen.has(url)) continue;
		seen.add(url);
		result.push(url);
	}
	return result;
}

function splitFallbackUrls(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(/[,\s]+/)
		.map((item) => normalizeOkxBaseUrl(item, ""))
		.filter(Boolean);
}

export function normalizeOkxBaseUrl(value: string | undefined, fallback = DEFAULT_OKX_REST_BASE_URL): string {
	const raw = String(value || "").trim();
	if (!raw) return fallback;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return fallback;
		return parsed.origin.replace(/\/+$/, "");
	} catch {
		return fallback;
	}
}

const ALLOWED_OKX_PRIVATE_HOSTS = new Set(["www.okx.com", "okx.com", "aws.okx.com", "my.okx.com", "app.okx.com"]);

export function getOkxPrivateRestBaseUrl(env: EnvLike = process.env): string {
	const raw = String(env.OKX_BASE_URL || "").trim();
	if (!raw) return DEFAULT_OKX_REST_BASE_URL;
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid OKX private REST base URL: ${raw}`);
	}
	if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
		throw new Error(`Unsafe OKX private REST base URL: ${raw}`);
	}
	if (!ALLOWED_OKX_PRIVATE_HOSTS.has(parsed.hostname.toLowerCase())) {
		throw new Error(`Untrusted OKX private REST host: ${parsed.hostname}`);
	}
	return parsed.origin;
}

export function getOkxRestBaseUrl(env: EnvLike = process.env): string {
	return normalizeOkxBaseUrl(env.OKX_BASE_URL, DEFAULT_OKX_REST_BASE_URL);
}

export function getOkxRestFallbackBaseUrls(env: EnvLike = process.env): string[] {
	const primary = getOkxRestBaseUrl(env);
	const explicitFallbacks = splitFallbackUrls(env.OKX_BASE_URL_FALLBACKS);
	const legacyAlt = normalizeOkxBaseUrl(env.OKX_BASE_URL_ALT, "");
	const urls = uniqueUrls([
		...explicitFallbacks,
		legacyAlt,
		DEFAULT_OKX_REST_FALLBACK_URL,
	]);
	return urls.filter((url) => url && url !== primary);
}

export function getOkxRestBaseUrls(env: EnvLike = process.env): string[] {
	return uniqueUrls([getOkxRestBaseUrl(env), ...getOkxRestFallbackBaseUrls(env)]);
}
