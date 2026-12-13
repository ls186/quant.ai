/** Positions remain visible even when removed from the entry discovery pool. */
type TickerPosition = { contract?: unknown; symbol?: unknown; size?: unknown; quantity?: unknown };
export function trackedTickerSymbols(positions: TickerPosition[], watched: string[]): string[] {
  const normalize = (value: unknown) => String(value || "").trim().toUpperCase().replace(/[-_]USDT[-_]SWAP$/, "").replace(/[-_]?USDT$/, "");
  const held = positions.filter(p => {
    const size = Number(p.size ?? p.quantity);
    return Number.isFinite(size) && size !== 0;
  }).map(p => normalize(p.contract || p.symbol));
  return [...new Set([...held.sort(), ...watched.map(normalize).sort()])].filter(s => /^[A-Z0-9]+$/.test(s));
}

export function trackedTickerRoles(positions: TickerPosition[], watched: string[], mode: "whitelist" | "blacklist") {
  const held = new Set(trackedTickerSymbols(positions, []));
  return Object.fromEntries(trackedTickerSymbols(positions, watched).map(symbol => [symbol,
    held.has(symbol) ? "position" : mode === "blacklist" ? "candidate" : "whitelist"]));
}
