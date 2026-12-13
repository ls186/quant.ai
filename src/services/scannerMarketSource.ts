/** Restart-scoped configuration; never changes order/account routing. */
export function scannerUsesMainnet(env: Record<string, string | undefined> = process.env): boolean {
  const source = (env.SCANNER_MARKET_DATA_SOURCE || "execution").trim().toLowerCase();
  if (!["execution", "binance_mainnet"].includes(source)) throw new Error("Invalid SCANNER_MARKET_DATA_SOURCE");
  if (source === "binance_mainnet" && (env.EXCHANGE || "gate").toLowerCase() !== "binance") throw new Error("binance_mainnet requires EXCHANGE=binance");
  return source === "binance_mainnet";
}
export function scannerMarketSource() { return scannerUsesMainnet() ? "binance_mainnet" : "execution"; }
