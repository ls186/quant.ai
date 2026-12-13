import { settleDynamicReduce } from "./dynamicReduceEvent";
import { calculateCloseSizePlan } from "../utils/closeSizePlan";
import { assertOrderQuantity, subtractOrderQuantity, formatOrderDecimal, type readContractQuantityRules } from "../utils/orderUtils";
import { settleExitEvent, type advanceExitEvent, type ExitEvent } from "./exitEventState";
export type PaperExitQuote = {exit:number;feeBps:number;rules?:ReturnType<typeof readContractQuantityRules>;
  /** Deterministic terminal fill substitute for replay; zero means no fill. Omitted means full planned fill. */
  filledQuantity?:number};

function contractsFromQuantity(quantity:number, multiplier:number, step:number) {
  const raw=quantity/multiplier, steps=raw/step, nearest=Math.round(steps);
  // Correct only binary representation noise from the stored base-quantity conversion.
  if(Number.isSafeInteger(nearest)&&Math.abs(steps-nearest)<=Number.EPSILON*Math.abs(steps)*4) {
    const text=formatOrderDecimal(step),scale=text.split(".")[1]?.length??0;
    return Number(`${BigInt(text.replace(".",""))*BigInt(nearest)}e-${scale}`);
  }
  return raw;
}


export function simulateExitFill(result:ReturnType<typeof advanceExitEvent>,event:ExitEvent,quote:PaperExitQuote) {
  if(!Number.isFinite(quote.exit)||quote.exit<=0||!Number.isFinite(quote.feeBps)||quote.feeBps<0)throw new Error("退出成交输入无效");
    let state=result.state;
    let settlement: {quantity:number;fee:number;pnl:number;remaining:number;grossPnl:number;entryFee:number;exitFee:number}|undefined;
    if(result.selected) {
      const requested=result.selected;
      if(requested.percentage===100) {
        state.pendingFullExitReason=requested.reason;
        if(requested.reason==="dynamic_reduce"&&state.dynamic&&state.dynamic.pendingFullExitLoss===undefined)
          state.dynamic.pendingFullExitLoss=result.roi<0;
      }
      const rules=quote.rules;
      if(requested.percentage!==100 && !rules)throw new Error("纸面分批合约数量约束缺失");
      let planned=event.quantity;
      if(rules) {
        if(!Number.isFinite(rules.multiplier)||rules.multiplier<=0)throw new Error("纸面合约乘数无效");
        const plan=calculateCloseSizePlan({quantity:contractsFromQuantity(event.quantity,rules.multiplier,rules.step),percentage:requested.percentage,
          lotSize:rules.step,minSize:rules.min,maxSize:rules.max});
        assertOrderQuantity(plan.closeSize,rules);
        planned=plan.isFullClose?event.quantity:Math.min(event.quantity,plan.closeSize*rules.multiplier);
      } else result.coverage.limitations.push("legacy_close_quantity_rules_missing");
      const quantity=quote.filledQuantity??planned;
      if(!Number.isFinite(quantity)||quantity<0||quantity>planned)throw new Error("纸面实际成交数量超出计划");
      if(quantity>0) {
        if(rules)assertOrderQuantity(contractsFromQuantity(quantity,rules.multiplier,rules.step),{...rules,min:Math.min(rules.min,rules.step)});
        const remaining=subtractOrderQuantity(event.quantity,quantity);
        const entryFee=event.entry*quantity*quote.feeBps/10000,exitFee=quote.exit*quantity*quote.feeBps/10000,fee=entryFee+exitFee;
        const grossPnl=(event.side==="long"?quote.exit-event.entry:event.entry-quote.exit)*quantity,pnl=grossPnl-fee;
        if(![fee,pnl,remaining].every(Number.isFinite))throw new Error("纸面退出结算溢出");
        settlement={quantity,fee,pnl,remaining,grossPnl,entryFee,exitFee};
        state=settleExitEvent(state,requested.reason,event.quantity,quantity,event.observedAt);
        if(requested.reason==="dynamic_reduce") {
          if(!state.dynamic)throw new Error("动态减仓成交缺少观察状态");
          state.dynamic=settleDynamicReduce(state.dynamic,event.quantity,quantity,pnl,event.observedAt,state.dynamic.pendingFullExitLoss??result.roi<0);
          if(remaining===0)delete state.dynamic.pendingFullExitLoss;
        } else if(requested.reason==="loss_reduce_recovery_exit") {
          if(!state.dynamic?.lossRecoveryPending)throw new Error("回本退出成交不在待恢复阶段");
          state.dynamic.lossRealizedPnl+=pnl;
          state.dynamic.lossRecoveryPending=remaining>0;
        }
      }
    }
    return {state,settlement};
}
