// Legacy settings are read only outside the policy service, including reset/import.
const keys = new Set([
	"SYMBOL_BLACKLIST",
	"TRADING_SYMBOLS",
	"SYMBOL_FILTER_MODE",
	"TOKENIZED_STOCK_CONTRACT_WATCHLIST",
]);
export const isPolicyKey = (key: string) => keys.has(key.trim().toUpperCase());
export function assertNoPolicyKeys(values: Record<string, unknown>) {
	if (Object.keys(values).some(isPolicyKey))
		throw Error("请通过标的准入预览修改名单");
}
