export type SymbolTier = "major" | "medium" | "small";

const MAJOR_COINS = new Set([
	"BTC",
	"ETH",
	"BNB",
	"SOL",
	"XRP",
	"DOGE",
	"ADA",
	"AVAX",
	"TRX",
	"LINK",
	"DOT",
	"MATIC",
	"POL",
	"LTC",
	"BCH",
	"SHIB",
	"ATOM",
	"UNI",
	"XLM",
	"ETC",
	"TON",
	"NEAR",
	"APT",
	"INJ",
	"FIL",
	"ARB",
	"OP",
	"RENDER",
	"TIA",
	"PYTH",
	"SUI",
	"SEI",
	"WLD",
]);

const MEDIUM_COINS = new Set([
	"PEPE",
	"1000PEPE",
	"HYPE",
	"ZEC",
	"ASTER",
	"FLOKI",
	"WIF",
	"BONK",
	"BLUR",
	"MEME",
	"1000SATS",
	"JUP",
	"STX",
	"IMX",
	"MANA",
	"SAND",
	"AXS",
	"GMT",
	"APE",
	"GALA",
	"ENS",
	"AAVE",
	"MKR",
	"CRV",
	"LDO",
	"SNX",
	"COMP",
	"SUSHI",
	"CAKE",
	"RUNE",
	"KAS",
	"FET",
	"AGIX",
	"OCEAN",
	"TAO",
	"STRK",
	"ENA",
	"XMR",
	"HBAR",
	"ICP",
	"ONDO",
	"PENDLE",
	"ORDI",
	"DYDX",
	"GRT",
	"VET",
	"ALGO",
]);

export function normalizeSymbolBase(symbol: string): string {
	return String(symbol || "")
		.toUpperCase()
		.replace(/[_-]?USDT$/i, "")
		.replace(/[-_]?PERP$/i, "");
}

export function getSymbolTier(symbol: string): SymbolTier {
	const normalized = normalizeSymbolBase(symbol);
	if (MAJOR_COINS.has(normalized)) return "major";
	if (MEDIUM_COINS.has(normalized)) return "medium";
	if (/^1000[A-Z]{2,}$/.test(normalized)) {
		const stripped = normalized.slice(4);
		if (MAJOR_COINS.has(stripped)) return "major";
		if (MEDIUM_COINS.has(stripped)) return "medium";
	}
	return "small";
}

export function getMarketCapFactor(symbol: string): number {
	const tier = getSymbolTier(symbol);
	if (tier === "major") return 1;
	if (tier === "medium") return 0.9;
	return 0.75;
}

export function getCoreSignalProfile(symbol: string): {
	tier: SymbolTier;
	priceThresholdFactor: number;
	volumeThresholdFactor: number;
	minPriceThresholdPct: number;
	minVolumeMultiplier: number;
} {
	const tier = getSymbolTier(symbol);
	if (tier === "major") {
		return {
			tier,
			priceThresholdFactor: 0.6,
			volumeThresholdFactor: 0.8,
			minPriceThresholdPct: 0.15,
			minVolumeMultiplier: 1.2,
		};
	}
	if (tier === "medium") {
		return {
			tier,
			priceThresholdFactor: 0.85,
			volumeThresholdFactor: 0.9,
			minPriceThresholdPct: 0.25,
			minVolumeMultiplier: 1.35,
		};
	}
	return {
		tier,
		priceThresholdFactor: 1,
		volumeThresholdFactor: 1,
		minPriceThresholdPct: 0,
		minVolumeMultiplier: 1,
	};
}
