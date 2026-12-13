/** Public diagnostics cannot redirect signed requests or mix execution networks. */
export function binancePrivateRestBaseUrl(testnet: boolean): string {
  return testnet ? "https://demo-fapi.binance.com" : "https://fapi.binance.com";
}

export function binancePublicRestBaseUrls(testnet: boolean, env: Record<string,string|undefined> = process.env): string[] {
  const base = binancePrivateRestBaseUrl(testnet);
  const allowed = testnet ? ["testnet.binancefuture.com", "demo-fapi.binance.com"] : ["fapi.binance.com"];
  const validate = (raw: string, name: string) => {
    let url: URL;
    try { url = new URL(raw); } catch { throw new Error(`${name} 不是有效的 Binance REST 地址`); }
    if (url.protocol !== "https:" || !allowed.includes(url.hostname) || url.username || url.password || url.port ||
        url.pathname !== "/" || url.search || url.hash) throw new Error(`${name} 必须使用当前${testnet ? "测试网" : "正式网"}的官方 HTTPS REST 根地址，禁止跨环境或未知代理`);
    return url.origin;
  };
  return [...new Set([
    validate(env.BINANCE_FAPI_BASE_URL?.trim() || base, "BINANCE_FAPI_BASE_URL"),
    ...(env.BINANCE_FAPI_BASE_URL_ALT?.trim() ? [validate(env.BINANCE_FAPI_BASE_URL_ALT.trim(), "BINANCE_FAPI_BASE_URL_ALT")] : []),
  ])];
}
