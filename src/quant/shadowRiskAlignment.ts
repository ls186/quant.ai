import type {QuantConfig, QuantSignal} from './strategies';

/** Only populated by this scan's primary execution, never reconstructed from an old paper fill. */
export type PrimaryRiskReceipt = {signal:QuantSignal;environment:string;result:any};

export function alignShadowRisk(signal:QuantSignal, config:QuantConfig, receipt:PrimaryRiskReceipt|undefined, environment:string) {
  const independent=(reason:string)=>({config,marginCap:config.marginUsdt,evidence:{version:1,status:'independent' as const,matchedFills:false,reason}});
  if(!receipt)return independent('本批主执行没有已确认成交');
  if(receipt.environment!==environment || JSON.stringify(receipt.signal)!==JSON.stringify(signal))
    return independent('候选或交易环境不匹配');
  const result=receipt.result, fill=result?.fillBudget;
  const leverage=result?.leverage, margin=fill?.actualMarginUsdt;
  if(result?.success!==true || !result.orderId || fill?.status!=='recorded' || fill.allowed!==true ||
    !Number.isFinite(leverage) || leverage<1 || !Number.isFinite(margin) || margin<=0 ||
    fill.budget?.leverage!==leverage || !Number.isFinite(fill.fill?.quantity) || fill.fill.quantity<=0 ||
    !Number.isFinite(fill.fill?.price) || fill.fill.price<=0)
    return independent('主执行成交风险凭据不可核验');
  // Keep the configured allocation base. The primary fill is already scaled and rounded.
  return {config:{...config,leverage:Math.min(config.leverage,leverage)},marginCap:Math.min(config.marginUsdt,margin),
    evidence:{version:1,status:'primary_risk_capped' as const,matchedFills:false,reason:'仅对齐已成交杠杆与保证金上限；影子行情和撮合独立',
      primaryOrderId:String(result.orderId),primaryLeverage:leverage,primaryMarginUsdt:margin}};
}
