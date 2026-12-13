const DEFAULT_TAKER_FEE_RATE = 0.0005;

export function calculateRoundTripFee(params: {
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  quantoMultiplier: number;
  takerRate?: number;
}): number {
  const takerRate = Number.isFinite(params.takerRate) && params.takerRate !== undefined
    ? params.takerRate
    : DEFAULT_TAKER_FEE_RATE;
  const openFee = Math.abs(params.entryPrice * params.quantity * params.quantoMultiplier * takerRate);
  const closeFee = Math.abs(params.exitPrice * params.quantity * params.quantoMultiplier * takerRate);
  return openFee + closeFee;
}

export async function getTakerFeeRate(exchangeClient: any, contract: string): Promise<number> {
  try {
    const feeRates = await exchangeClient.getFeeRates(contract);
    const taker = Number.parseFloat(String(feeRates?.taker ?? DEFAULT_TAKER_FEE_RATE));
    return Number.isFinite(taker) && taker >= 0 ? taker : DEFAULT_TAKER_FEE_RATE;
  } catch {
    return DEFAULT_TAKER_FEE_RATE;
  }
}
