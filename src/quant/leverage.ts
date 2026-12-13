import { RISK_PARAMS } from "../config/riskParams";

export const QUANT_MAX_LEVERAGE = 125;

export function quantLeverageLimit() {
	const limit = RISK_PARAMS.MAX_LEVERAGE;
	if (!Number.isInteger(limit) || limit < 1) throw new Error("账户 MAX_LEVERAGE 配置无效");
	return Math.min(QUANT_MAX_LEVERAGE, limit);
}

export function assertQuantLeverage(leverage: number, contractInfo?: any) {
	const limit = quantLeverageLimit();
	if (!Number.isInteger(leverage) || leverage < 1 || leverage > limit) throw new Error(`量化杠杆必须为 1–${limit} 的整数，账户上限由 MAX_LEVERAGE 控制`);
	const raw = contractInfo?.maxLeverage ?? contractInfo?.leverageMax ?? contractInfo?.leverage_max;
	if (raw !== undefined && raw !== null && raw !== "") {
		const contractLimit = Number(raw);
		if (!Number.isFinite(contractLimit) || contractLimit < 1) throw new Error("交易所合约杠杆上限无效");
		if (leverage > contractLimit) throw new Error(`所选 ${leverage}x 超过该合约 ${contractLimit}x 杠杆上限`);
	}
}

/** A swallowed exchange error or optimistic echo must never authorize a new leveraged order. */
export function assertQuantLeverageConfirmation(result: any, leverage: number, notional: number) {
	const actual = Number(result?.leverage ?? result?.lever);
	if (!Number.isFinite(actual) || actual !== leverage) throw new Error(`交易所未确认所选 ${leverage}x 杠杆，禁止下单`);
	if (!Number.isFinite(notional) || notional <= 0) throw new Error("量化订单名义金额无效");
	if (result?.maxNotionalValue !== undefined) {
		const maximum = Number(result.maxNotionalValue);
		if (!Number.isFinite(maximum) || maximum <= 0 || notional > maximum) throw new Error("量化订单超过交易所当前杠杆的名义金额上限或上限无效");
	}
}
