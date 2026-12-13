import { closedRegimeCandles } from "../../utils/closedRegimeCandles";
import { sizingFillRisk, type EntrySizing } from "../../services/entryRiskSizing";
import {validateStructureExitPlan,type StructureExitPlan} from '../../quant/structureExitPlan';
import type { PositionRiskProfile } from "../../utils/positionProfiles";
import { validatePositionCycleTransitionPlan, type PositionCycleTransitionPlan } from "../../utils/positionCycleRelations";
import { validatePositionPoolSnapshot, type PositionPoolSnapshot } from "../../quant/positionPoolProof";
import { validateCycleExitRisk, type PositionCycleExitRisk } from "./positionCycleExitRisk";

export interface PositionCycleOpenPlan {
  riskSizing?: EntrySizing;
  sizingAuditId?: string;
	version: 1 | 2;
	/** Required for new entries; legacy v1 plans retain their original evidence. */
	exitRisk?: PositionCycleExitRisk;
	/** Optional explicit structure protocol; legacy free text is never converted. */
	structureExit?: StructureExitPlan;
	riskProfile: PositionRiskProfile;
	source: string;
	openedStrategy: string | null;
	intentNote: string | null;
	referencePrice: number;
	stopPrice: number;
	targetPrice: number;
	multiplier: number;
	maxMargin: number;
	rollbackPercent: number;
	/** An existing same-profile position requires a separate, verified multi-entry recovery. */
	baselinePositionUid: string | null;
	/** null means explicitly independent; undefined is a legacy entry without frozen relation evidence. */
	transition?: PositionCycleTransitionPlan | null;
	positionPool?: PositionPoolSnapshot | null;
}

/** Freeze the initial channel/ATR exit geometry before submitting, using only closed contiguous bars. */
export function cycleInitialExit(input: { side: "long" | "short"; price: number; raw15m: any[]; raw1h: any[]; now: number; stopLoss?: number; takeProfit?: number }) {
	const fast = closedRegimeCandles(input.raw15m, 900000, input.now, 15).slice(-15);
	const slow = closedRegimeCandles(input.raw1h, 3600000, input.now, 20).slice(-80);
	const p = input.price;
	if (!Number.isFinite(p) || p <= 0) throw new Error("候选退出计划缺少有效参考价");
	const atr = fast.slice(1).reduce((sum, row, i) => sum + Math.max(Number(row.h)-Number(row.l), Math.abs(Number(row.h)-Number(fast[i].c)), Math.abs(Number(row.l)-Number(fast[i].c))), 0)/14;
	const n = slow.length, sx = n*(n-1)/2, sxx = n*(n-1)*(2*n-1)/6;
	const sy = slow.reduce((sum, row) => sum+Number(row.c), 0), sxy = slow.reduce((sum, row, i) => sum+i*Number(row.c), 0);
	const slope = (n*sxy-sx*sy)/(n*sxx-sx*sx), intercept = (sy-slope*sx)/n;
	const mid = slope*(n-1)+intercept;
	const support = mid+Math.min(...slow.map((row, i) => Number(row.l)-(slope*i+intercept)));
	const resistance = mid+Math.max(...slow.map((row, i) => Number(row.h)-(slope*i+intercept)));
	const recent = input.side === "long" ? Math.min(...slow.slice(-10).map(row => Number(row.l))) : Math.max(...slow.slice(-10).map(row => Number(row.h)));
	const distance = Math.max(0.6*atr, Math.min(Math.abs(p-(input.side === "long" ? support : resistance)), Math.abs(p-recent)));
	const sign = input.side === "long" ? 1 : -1;
	let stopPrice = p-sign*distance, targetPrice = p+sign*distance*1.5;
	if (input.stopLoss !== undefined) {
		if (!Number.isFinite(input.stopLoss) || input.stopLoss <= 0 || (p-input.stopLoss)*sign <= 0) throw new Error("候选止损价方向无效");
		stopPrice = sign > 0 ? Math.max(stopPrice, input.stopLoss) : Math.min(stopPrice, input.stopLoss);
	}
	if (input.takeProfit !== undefined) targetPrice = input.takeProfit;
	if (![stopPrice, targetPrice].every(value => Number.isFinite(value) && value > 0) || (p-stopPrice)*sign <= 0 || (targetPrice-p)*sign <= 0)
		throw new Error("候选初始退出计划无效");
	return { stopPrice, targetPrice };
}

export function validateCycleOpenPlan(plan: PositionCycleOpenPlan, side: "long" | "short", profile: string) {
	const sign = side === "long" ? 1 : -1;
	if (![1, 2].includes(plan.version) || plan.riskProfile !== profile || !["medium_term", "long_term"].includes(profile) ||
		![plan.referencePrice, plan.stopPrice, plan.targetPrice, plan.multiplier, plan.maxMargin].every(v => Number.isFinite(v) && v > 0) ||
		!Number.isFinite(plan.rollbackPercent) || plan.rollbackPercent < 0 ||
		(plan.referencePrice-plan.stopPrice)*sign <= 0 || (plan.targetPrice-plan.referencePrice)*sign <= 0)
		throw new Error("候选冻结入场及退出计划无效");
	if (plan.version === 2 || plan.exitRisk !== undefined) validateCycleExitRisk(plan.exitRisk!, profile);
  if(plan.riskSizing && (plan.riskSizing.side!==side || plan.riskSizing.stopPrice!==plan.stopPrice ||
    sizingFillRisk(plan.riskSizing,1e-12,plan.referencePrice))) throw new Error("冻结风险预算无效或与止损计划不一致");
	if (plan.structureExit !== undefined) validateStructureExitPlan(plan.structureExit,side);
	if (plan.transition) validatePositionCycleTransitionPlan(plan.transition, plan.transition.symbol, side, profile);
	if (plan.positionPool) {
		validatePositionPoolSnapshot(plan.positionPool);
		if (plan.baselinePositionUid || plan.positionPool.side !== side || plan.positionPool.multiplier !== plan.multiplier)
			throw new Error("候选合并仓入场计划不一致");
	}
}

export function cycleFillRisk(plan: PositionCycleOpenPlan, side: "long" | "short", quantity: number, price: number, leverage: number): string {
  if (plan.riskSizing) {
    const risk=sizingFillRisk(plan.riskSizing,quantity*plan.multiplier,price);
    if(risk) return risk;
  }
	if (quantity*plan.multiplier*price/leverage > plan.maxMargin+1e-8) return "候选成交超过冻结保证金预算";
	const sign = side === "long" ? 1 : -1;
	if ((price-plan.stopPrice)*sign <= 0 || (plan.targetPrice-price)*sign <= 0) return "候选成交已越过冻结止损或止盈边界";
	if (plan.rollbackPercent > 0 && Math.abs(price-plan.referencePrice)/plan.referencePrice*100 > plan.rollbackPercent) return "候选成交偏离冻结滑点上限";
	return "";
}
