type Book = {bid: number; ask: number; at: number; source: string; contract: string};
export type ForwardBookRow = {
  id: string; contract: string; side: 'long' | 'short'; openedAt: number;
  entry?: Book; exit?: Book; feeBpsPerSide: number | null; fundingUsdt: number | null; modelUsdt: number | null;
};
const horizonMs = 30 * 60_000;
const maxCaptureDelayMs = 5_000;
type BookOutcome = {id: string; status: 'missing_book' | 'missing_cost' | 'modeled'; netUsdt: number | null};

/** Offline comparison at observed bid/ask. Mid prices and observed spread never enter the fee calculation. */
export function auditForwardBooks(rows: ForwardBookRow[], source: string, notionalUsdt: number) {
  if (!/^(okx|gate|binance):(testnet|live)$/.test(source) || !Number.isFinite(notionalUsdt) || notionalUsdt <= 0)
    throw new Error('Invalid execution market or fixed notional');
  const through = new Map<string, number>();
  const ids = new Set<string>();
  let overlap = 0;
  const items = [...rows].sort((a, b) => a.openedAt - b.openedAt || a.id.localeCompare(b.id)).flatMap<BookOutcome>(row => {
    if (!row.id || ids.has(row.id) || !/^[A-Z0-9]+_USDT$/.test(row.contract) ||
      !Number.isSafeInteger(row.openedAt) || row.openedAt <= 0 || !['long', 'short'].includes(row.side))
      throw new Error('Invalid or duplicate forward observation');
    ids.add(row.id);
    const target = row.openedAt + horizonMs;
    if (row.openedAt < (through.get(row.contract) ?? 0)) {
      overlap++;
      return [];
    }
    through.set(row.contract, target + maxCaptureDelayMs);
    const observed = (book: Book | undefined, at: number): book is Book => !!book &&
      book.source === source && book.contract === row.contract && Number.isSafeInteger(book.at) &&
      book.at >= at && book.at <= at + maxCaptureDelayMs && Number.isFinite(book.ask) &&
      Number.isFinite(book.bid) && book.ask >= book.bid && book.bid > 0;
    if (!observed(row.entry, row.openedAt) || !observed(row.exit, target))
      return [{id: row.id, status: 'missing_book', netUsdt: null}];
    const {feeBpsPerSide, fundingUsdt, modelUsdt} = row;
    if (feeBpsPerSide === null || fundingUsdt === null || modelUsdt === null ||
      ![feeBpsPerSide, fundingUsdt, modelUsdt].every(Number.isFinite) || feeBpsPerSide < 0 || feeBpsPerSide >= 10_000 || modelUsdt < 0)
      return [{id: row.id, status: 'missing_cost', netUsdt: null}];
    const long = row.side === 'long';
    const entryPrice = long ? row.entry.ask : row.entry.bid;
    const exitPrice = long ? row.exit.bid : row.exit.ask;
    const quantity = notionalUsdt / entryPrice;
    const grossUsdt = (long ? 1 : -1) * quantity * (exitPrice - entryPrice);
    const feeUsdt = quantity * (entryPrice + exitPrice) * feeBpsPerSide / 10_000;
    const netUsdt = grossUsdt - feeUsdt + fundingUsdt - modelUsdt;
    if (!Number.isFinite(netUsdt)) throw new Error('Nonfinite forward result');
    return [{id: row.id, status: 'modeled', netUsdt}];
  });
  return {source, notionalUsdt, horizonMs, overlap, basis: 'top_of_book_hypothetical', items};
}
