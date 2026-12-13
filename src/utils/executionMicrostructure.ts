/** A missing book must not contribute a successful spread confirmation. */
export function validateExecutionMicrostructure(data: any): {spread: number; imbalance: number} {
  const bid = Number(data?.bids?.[0]?.price), ask = Number(data?.asks?.[0]?.price);
  const spread = data?.spread, imbalance = data?.imbalance;
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= bid ||
      !Number.isFinite(spread) || spread < 0 || !Number.isFinite(imbalance) || imbalance < 0 || imbalance > 1 ||
      Math.abs(spread - (ask - bid)) > Math.max(1e-10, Math.abs(ask - bid) * 1e-6))
    throw new Error("Missing or invalid execution order book");
  return {spread, imbalance};
}
