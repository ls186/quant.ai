import { z } from "zod";

export const rubikRatioPeriodSchema = z.enum(["5m", "15m", "1H", "1D"]).default("5m")
  .describe("多空比周期：5m/1H/1D；兼容输入15m，但回退查询5m，结果period为实际周期，不聚合比值");

type RatioPeriod = z.infer<typeof rubikRatioPeriodSchema>;
type FetchRatio = (symbol: string, period: string, begin?: number, end?: number, limit?: number) => Promise<unknown[]>;

/** Keep the actual data period visible to both the agent and dashboard. */
export async function queryRubikRatio(
  fetchRatio: FetchRatio,
  input: { symbol: string; period: RatioPeriod; begin?: number; end?: number; limit?: number },
) {
  const { symbol, period: requestedPeriod, begin, end, limit } = input;
  const period = requestedPeriod === "15m" ? "5m" : requestedPeriod;
  const points = await fetchRatio(symbol, period, begin, end, limit);
  return {
    symbol,
    period,
    requestedPeriod,
    ...(requestedPeriod !== period ? {
      periodNotice: "请求15m多空比已回退为5m原始样本；未聚合，不能作为15m多空比解读。",
    } : {}),
    points,
    timestamp: new Date().toISOString(),
  };
}
