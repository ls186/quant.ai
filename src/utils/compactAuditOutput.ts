/** Keep oversized audit results parseable; never turn missing data into an empty portfolio. */
export function compactAuditOutput(value: unknown, maxLength: number): unknown {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text || text.length <= maxLength) {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value); } catch { return value; }
  }
  let parsed: any = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); } catch { /* Preserve as preview below. */ }
  }
  if (parsed && !Array.isArray(parsed.positions) && (typeof parsed.allowed === "boolean" || typeof parsed.success === "boolean")) {
    const summary: Record<string,unknown> = {auditTruncated:true};
    for (const key of ["allowed","action","success","reasonCode","message","error","orderId","symbol","side","closedSize","positionUid","state","status","preflightId"]) {
      const v = parsed[key];
      if (typeof v === "string") summary[key] = v.slice(0,300);
      else if (typeof v === "boolean" || Number.isFinite(v)) summary[key] = v;
    }
    if (parsed.adjusted) summary.adjusted = {amountUsdt:parsed.adjusted.amountUsdt,leverage:parsed.adjusted.leverage};
    return summary;
  }
  if (parsed && Array.isArray(parsed.positions)) {
    return {
      auditTruncated: true,
      count: parsed.count ?? parsed.positions.length,
      positions: parsed.positions.slice(0, 3).map((position: any) => ({
        contract: String(position.contract || position.symbol || "").slice(0, 80),
        side: String(position.side || "").slice(0, 16),
        size: Number(position.size ?? position.quantity),
        unrealisedPnl: Number(position.unrealisedPnl ?? position.unrealized_pnl ?? position.pnl),
      })),
    };
  }
  return { auditTruncated: true, preview: text.slice(0, maxLength) };
}
