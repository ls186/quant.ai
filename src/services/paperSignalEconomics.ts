/** Audit only. These estimates never grant admission, resize positions or trigger exits. */
export function describePaperSignalEconomics(input: {
  side: 'long' | 'short'; margin: number; leverage: number; feeRate: number;
  takeProfitRoi: number; stopLossRoi: number; observedAt: string;
  accountLeverage?: number; accountPositionSizePct?: number;
}) {
  const {margin,leverage,feeRate,takeProfitRoi,stopLossRoi}=input;
  if (![margin,leverage,takeProfitRoi,stopLossRoi].every(v=>Number.isFinite(v)&&v>0) ||
      !Number.isFinite(feeRate)||feeRate<0||!['long','short'].includes(input.side)) return null;
  const sign=input.side==='long'?1:-1;
  const target=takeProfitRoi/leverage,stop=stopLossRoi/leverage;
  if (target>=1||stop>=1) return null;
  const targetFees=feeRate*(2+sign*target),stopFees=feeRate*(2-sign*stop);
  const netTarget=target-targetFees,netStop=stop+stopFees;
  return {protocol:1,scope:'paper_audit_only',observedAt:input.observedAt,
    marginUsdt:margin,leverage,notionalUsdt:margin*leverage,
    accountLeverageReference:input.accountLeverage??null,
    accountPositionSizePctReference:input.accountPositionSizePct??null,
    takeProfitMarginRoi:takeProfitRoi,stopLossMarginRoi:stopLossRoi,
    targetPriceBps:target*10000,stopPriceBps:stop*10000,
    feeBpsPerSide:feeRate*10000,roundTripFeeAtEntryBps:feeRate*20000,
    targetFeeBps:targetFees*10000,netTargetPriceBps:netTarget*10000,
    netStopPriceBps:netStop*10000,netRewardRisk:netTarget/netStop,
    targetFeeShare:targetFees/target,
    breakEvenWinRate:netTarget>0?netStop/(netTarget+netStop):null,
    targetCoversFees:netTarget>0,
    excluded:['spread','slippage','funding','operating_costs'],
    interpretation:'threshold geometry, not expected return or calibrated win probability'};
}
