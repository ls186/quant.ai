import { getRuntimeNumber,getRuntimeString } from "../utils/runtimeConfig";
/** Existing live confirmation semantics; caller owns market source and caches. */
export async function confirmDynamicLoss(getCandles:(contract:string,period:string,limit:number)=>Promise<any[]>,
 contract:string,side:"long"|"short",pnlPct:number,priceChangePct:number) {
 const parameters:Record<string,number|string>={};
 const readNumber=async(key:string,fallback:number)=>parameters[key]=await getRuntimeNumber(key,fallback) as number;
 const readString=async(key:string,fallback:string)=>parameters[key]=await getRuntimeString(key,fallback) as string;
 const evaluate=async()=>{
	const minLossPnlPct = Math.abs(await readNumber("DYNREDUCE_LOSS_MIN_PNL_PCT", 1.2));
	if (pnlPct > -minLossPnlPct) {
		return { ok: false, reason: `杠杆后亏损 ${pnlPct.toFixed(2)}% 未达到亏损减仓阈值 -${minLossPnlPct.toFixed(2)}%` };
	}

	const minPriceMovePct = Math.abs(await readNumber("DYNREDUCE_LOSS_MIN_PRICE_MOVE_PCT", 0.12));
	if (Math.abs(priceChangePct) < minPriceMovePct) {
		return { ok: false, reason: `价格逆向波动 ${Math.abs(priceChangePct).toFixed(3)}% 小于阈值 ${minPriceMovePct.toFixed(3)}%` };
	}

	const period = await readString("DYNREDUCE_LOSS_CONFIRM_PERIOD", process.env.DYNREDUCE_LOSS_CONFIRM_PERIOD || "5m");
	const window = Math.max(2, Math.floor(await readNumber("DYNREDUCE_LOSS_CONFIRM_WINDOW", 3)));
	const minAdverseCloses = Math.max(1, Math.floor(await readNumber("DYNREDUCE_LOSS_MIN_ADVERSE_CLOSES", 2)));
	const candles = await getCandles(contract, period, Math.max(20, window + 4));
	if (!Array.isArray(candles) || candles.length < window + 1) {
		return { ok: false, reason: `短周期确认数据不足(${period})` };
	}

	// 中文注释：排除最后一根可能未收盘 K 线，避免盘中插针直接触发亏损减仓。
	const closedCandles = candles.length > window + 1 ? candles.slice(-(window + 1), -1) : candles.slice(-window);
	const parsed = closedCandles
		.map((c: any) => ({
			open: Number.parseFloat(String(c.o ?? c.open ?? "0")),
			high: Number.parseFloat(String(c.h ?? c.high ?? "0")),
			low: Number.parseFloat(String(c.l ?? c.low ?? "0")),
			close: Number.parseFloat(String(c.c ?? c.close ?? "0")),
		}))
		.filter((c) => [c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v) && v > 0));
	if (parsed.length < window) {
		return { ok: false, reason: `短周期确认K线无效(${period})` };
	}

	const adverseCloses = parsed.filter((c) => (side === "long" ? c.close < c.open : c.close > c.open)).length;
	const firstClose = parsed[0].close;
	const lastClose = parsed[parsed.length - 1].close;
	const closeDirectionOk = side === "long" ? lastClose < firstClose : lastClose > firstClose;
	const totalRange = parsed.reduce((sum, c) => sum + Math.max(0, c.high - c.low), 0);
	const totalBody = parsed.reduce((sum, c) => sum + Math.abs(c.close - c.open), 0);
	const bodyRatio = totalRange > 0 ? totalBody / totalRange : 0;
	const minBodyRatio = await readNumber("DYNREDUCE_LOSS_MIN_BODY_RATIO", 0.28);

	if (adverseCloses < minAdverseCloses || !closeDirectionOk) {
		return {
			ok: false,
			reason: `短周期收盘未确认逆向，${period} 最近${window}根逆向收盘${adverseCloses}根，方向确认=${closeDirectionOk}`,
		};
	}
	if (bodyRatio < minBodyRatio) {
		return { ok: false, reason: `短周期K线以影线为主，实体/振幅=${bodyRatio.toFixed(2)} < ${minBodyRatio.toFixed(2)}` };
	}

	return { ok: true, reason: "亏损减仓短周期确认通过" };

 };
 return {...await evaluate(),parameters};
}
