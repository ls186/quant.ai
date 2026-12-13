export function isTokenizedStockModuleEnabled(): boolean {
	return process.env.TOKENIZED_STOCK_MODULE_ENABLED?.trim().toLowerCase() === "true";
}
