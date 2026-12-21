// Prepare pre-migration DB states only in isolated offline tests.
import { quantDb } from "../../../src/quant/storage";
async function seed(key: string, value: string) {
	await quantDb.execute({
		sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
		args: ["runtime:" + key, value, new Date().toISOString()],
	});
}
export const setBlacklist = (symbols: string[]) =>
	seed("SYMBOL_BLACKLIST", symbols.join(","));
export const setWhitelist = (symbols: string[]) =>
	seed("TRADING_SYMBOLS", symbols.join(","));
export const setSymbolFilterMode = (mode: string) =>
	seed("SYMBOL_FILTER_MODE", mode);
