import { scannerUsesMainnet } from "../services/scannerMarketSource";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { getSymbolTier, type SymbolTier } from "../scanner/utils/symbolTier";

export type MarketGateProfileMode = "auto" | "off";

export type MarketGateProfile = {
	symbol: string;
	tier: SymbolTier;
	exchange: "gate" | "okx" | "binance";
	isTestnet: boolean;
	mode: MarketGateProfileMode;
	testnetRelaxed: boolean;
};

export type ScannerCandidateGate = MarketGateProfile & {
	minVolume24h: number;
	maxSpreadPct: number;
};

export type DirectOpenLimitProfile = MarketGateProfile & {
	maxLeverage: number;
	maxPositionPercent: number;
};

const DEFAULT_MIN_VOLUME_BY_TIER: Record<SymbolTier, number> = {
	major: 10_000_000,
	medium: 5_000_000,
	small: 1_000_000,
};

const DEFAULT_MAX_SPREAD_BY_TIER: Record<SymbolTier, number> = {
	major: 0.003,
	medium: 0.006,
	small: 0.01,
};

function normalizeSymbol(input: string): string {
	return String(input || "")
		.trim()
		.toUpperCase()
		.replace(/[_-]?USDT$/i, "")
		.replace(/[-_]?PERP$/i, "")
		.replace(/[^A-Z0-9]/g, "");
}

export function getConfiguredExchangeType(): "gate" | "okx" | "binance" {
	const exchange = String(process.env.EXCHANGE || "gate").toLowerCase();
	if (exchange === "okx") return "okx";
	if (exchange === "binance") return "binance";
	return "gate";
}

export function isConfiguredExchangeTestnet(exchange = getConfiguredExchangeType()): boolean {
	if (exchange === "binance") return process.env.BINANCE_USE_TESTNET === "true";
	if (exchange === "okx") return process.env.OKX_USE_TESTNET === "true";
	return process.env.GATE_USE_TESTNET === "true";
}

function parseBool(value: string, fallback: boolean): boolean {
	if (!value) return fallback;
	const text = value.trim().toLowerCase();
	if (["false", "0", "off", "no"].includes(text)) return false;
	if (["true", "1", "on", "yes"].includes(text)) return true;
	return fallback;
}

function parseMode(value: string): MarketGateProfileMode {
	return value.trim().toLowerCase() === "off" ? "off" : "auto";
}

function parseTierNumberMap(
	value: string,
	defaults: Record<SymbolTier, number>,
): Record<SymbolTier, number> {
	if (!value.trim()) return defaults;
	try {
		const parsed = JSON.parse(value);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
		return {
			major: Number.isFinite(Number(parsed.major)) ? Number(parsed.major) : defaults.major,
			medium: Number.isFinite(Number(parsed.medium)) ? Number(parsed.medium) : defaults.medium,
			small: Number.isFinite(Number(parsed.small)) ? Number(parsed.small) : defaults.small,
		};
	} catch {
		return defaults;
	}
}

export async function getMarketGateProfile(symbol: string): Promise<MarketGateProfile> {
	const normalized = normalizeSymbol(symbol);
	const exchange = getConfiguredExchangeType();
	const mode = parseMode(await getRuntimeString("MARKET_GATE_PROFILE_MODE", "auto"));
	const testnetRelaxed = parseBool(
		await getRuntimeString("TESTNET_GATE_RELAXED", "true"),
		true,
	);
	return {
		symbol: normalized,
		tier: getSymbolTier(normalized),
		exchange,
		isTestnet: isConfiguredExchangeTestnet(exchange),
		mode,
		testnetRelaxed,
	};
}

export async function resolveScannerCandidateGate(params: {
	symbol: string;
	fallbackMinVolume24h: number;
	fallbackMaxSpreadPct: number;
}): Promise<ScannerCandidateGate> {
	const profile = await getMarketGateProfile(params.symbol);
	if (profile.mode === "off") {
		return {
			...profile,
			minVolume24h: params.fallbackMinVolume24h,
			maxSpreadPct: params.fallbackMaxSpreadPct,
		};
	}

	const minVolumeByTier = parseTierNumberMap(
		await getRuntimeString(
			"SCANNER_TIERED_MIN_VOLUME_BY_TIER",
			JSON.stringify(DEFAULT_MIN_VOLUME_BY_TIER),
		),
		DEFAULT_MIN_VOLUME_BY_TIER,
	);
	const maxSpreadByTier = parseTierNumberMap(
		await getRuntimeString(
			"SCANNER_TIERED_MAX_SPREAD_BY_TIER",
			JSON.stringify(DEFAULT_MAX_SPREAD_BY_TIER),
		),
		DEFAULT_MAX_SPREAD_BY_TIER,
	);

	let minVolume24h = minVolumeByTier[profile.tier];
	let maxSpreadPct = maxSpreadByTier[profile.tier];
	if (profile.isTestnet && profile.testnetRelaxed && !scannerUsesMainnet()) {
		const testnetMinVolume = await getRuntimeNumber("SCANNER_TESTNET_TIERED_MIN_VOLUME", 0);
		const testnetMaxSpread = await getRuntimeNumber("SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT", 0.02);
		minVolume24h = Math.min(minVolume24h, Math.max(0, testnetMinVolume));
		maxSpreadPct = Math.max(maxSpreadPct, testnetMaxSpread);
	}

	return {
		...profile,
		minVolume24h,
		maxSpreadPct,
	};
}

export async function resolveDepthMultiplier(configuredMultiplier: number): Promise<number> {
	const profile = await getMarketGateProfile("");
	if (profile.mode !== "off" && profile.isTestnet && profile.testnetRelaxed) {
		const cap = await getRuntimeNumber("TESTNET_DEPTH_MULTIPLIER_CAP", 1);
		return Math.min(configuredMultiplier, Math.max(1, cap));
	}
	return configuredMultiplier;
}

export async function resolveRealtimeVolumeRatioThreshold(
	configuredMinVolumeRatio: number,
  source: "execution" | "scanner" = "execution",
): Promise<number> {
  if (source === "scanner" && scannerUsesMainnet()) return configuredMinVolumeRatio;
	const profile = await getMarketGateProfile("");
	if (profile.mode !== "off" && profile.isTestnet && profile.testnetRelaxed) {
		const cap = await getRuntimeNumber("TESTNET_REALTIME_VOLUME_RATIO_CAP", 0.2);
		return Math.min(configuredMinVolumeRatio, Math.max(0, cap));
	}
	return configuredMinVolumeRatio;
}

export async function resolveDirectOpenLimits(params: {
	symbol: string;
	configuredMaxLeverage: number;
	configuredMaxPositionPercent: number;
}): Promise<DirectOpenLimitProfile> {
	const profile = await getMarketGateProfile(params.symbol);
	let maxLeverage = params.configuredMaxLeverage;
	let maxPositionPercent = params.configuredMaxPositionPercent;
	if (profile.mode !== "off") {
		if (profile.tier === "small") {
			maxLeverage = Math.min(
				maxLeverage,
				await getRuntimeNumber("SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE", 5),
			);
			maxPositionPercent = Math.min(
				maxPositionPercent,
				await getRuntimeNumber("SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT", 0.04),
			);
		} else if (profile.tier === "medium") {
			maxLeverage = Math.min(
				maxLeverage,
				await getRuntimeNumber("MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE", 8),
			);
			maxPositionPercent = Math.min(
				maxPositionPercent,
				await getRuntimeNumber("MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT", 0.08),
			);
		}
	}
	return {
		...profile,
		maxLeverage: Math.max(1, maxLeverage),
		maxPositionPercent: Math.max(0.01, maxPositionPercent),
	};
}
