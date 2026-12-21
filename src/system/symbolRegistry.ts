import { scannerEventBus } from "../scanner/utils/eventBus";
import {
	getTradableBaseSymbols,
	shouldIncludeInScannerUniverse,
} from "./tradableUniverse";
import { temporaryRestrictions } from "./instrumentAvailability";
import {
	appendLegacyDeny,
	readPolicy,
	policyBlock,
	policySymbol,
} from "./instrumentPolicy";

const discoveredSymbols = new Set<string>();
export async function getAllowedSymbols(mode?: "paper") {
	return allowedByPolicy(await readPolicy("crypto_perp", mode));
}
export async function allowedByPolicy(p: Awaited<ReturnType<typeof readPolicy>>) {
	if (p.entryMode === "manage_only") return [];
	const directory = new Set(await getTradableBaseSymbols());
	const unavailable = new Set(temporaryRestrictions().map((row) => row.symbol));
	const symbols =
		p.rangeMode === "whitelist" ? p.allowedSymbols : [...directory].sort();
	return symbols.filter(
		(s) =>
			directory.has(s) &&
			shouldIncludeInScannerUniverse(s) &&
			!policyBlock(p, s) &&
			!unavailable.has(s),
	);
}
export async function isSymbolAllowed(s: string) {
	return (await getAllowedSymbols()).includes(policySymbol(s));
}
export function registerDiscoveredSymbol(s: string) {
	discoveredSymbols.add(policySymbol(s));
}
export async function getSymbolFilterMode() {
	return (await readPolicy("crypto_perp")).rangeMode;
}
export async function getWhitelist() {
	return (await readPolicy("crypto_perp")).allowedSymbols;
}
export async function getCoreSymbols() {
	const p = await readPolicy("crypto_perp");
	return p.rangeMode === "blacklist" ? p.anchorSymbols : p.allowedSymbols;
}
export async function getBlacklist() {
	return (await readPolicy("crypto_perp")).deniedSymbols;
}
export function getDiscoveredSymbols() {
	return [...discoveredSymbols].sort();
}
export async function refreshAllowedSymbols() {
	scannerEventBus.emit("config:scanner_updated");
	return getAllowedSymbols();
}

export async function addToBlacklist(symbol: string) {
	await appendLegacyDeny(symbol);
	scannerEventBus.emit("config:scanner_updated");
}

// Keep old imports callable but never grant permissions outside preview/apply.
async function previewRequired(_value: unknown): Promise<never> {
	throw Error("请通过标的准入预览修改名单");
}
export const addToWhitelist = previewRequired;
export const setWhitelist = previewRequired;
export const setBlacklist = previewRequired;
export const setSymbolFilterMode = previewRequired;
