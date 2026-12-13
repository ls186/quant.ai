import { createTool } from "@voltagent/core";
import { z } from "zod";
import {
  cancelLlmRestingLimitOrder,
  placeLlmRestingLimitOrder,
} from "../../services/restingLimitOrderService";

/**
 * 中长线被动限价挂单工具（Post-Only GTX，后台追踪成交并自动安装原生硬止损，超时/失效/踏空自动撤单）
 */
export const placeRestingLimitOrderTool = createTool({
  name: "placeRestingLimitOrder",
  description:
    "仅限中长线（medium_term / long_term）回调入场：在交易所挂出 Post-Only(GTX) 被动限价单（吃 Maker 2bps 费率、默认等待 15–60 分钟），后台每 5 秒自动追踪成交并在成交后立即记账与安装原生硬止损；若超时、价格击穿 invalidationPrice 或踏空偏离过远会自动撤单。",
  parameters: z.object({
    symbol: z.string().min(2).max(20).describe("基础币种符号，例如 BTC、ETH、SOL、ZEC"),
    side: z.enum(["long", "short"]).describe("持仓方向：long 做多 / short 做空"),
    limitPrice: z.number().positive().describe("被动限价价格（做多必须低于当前卖一价且建议锚定 15m/1h EMA20 支撑；做空必须高于当前买一价）"),
    stopLoss: z.number().positive().describe("结构硬止损价（做多严格低于 limitPrice，做空严格高于 limitPrice；按此计算预估亏损不得超过权益 1.5%）"),
    takeProfit: z.number().positive().optional().describe("可选参考止盈目标价"),
    leverage: z.number().int().min(1).max(10).describe("杠杆倍数（默认 1–3x，不得突破档案上限）"),
    amountUsdt: z.number().positive().describe("保证金金额（USDT），名义敞口约为 amountUsdt × leverage"),
    riskProfile: z.enum(["medium_term", "long_term"]).describe("风险档案，必须与 timeHorizon 一致"),
    timeHorizon: z.enum(["medium_term", "long_term"]).describe("持仓周期，必须与 riskProfile 一致"),
    ttlMinutes: z.number().int().min(5).max(240).optional().describe("挂单有效分钟数，建议 15–60 分钟（默认 30，受系统上限约束）"),
    invalidationPrice: z.number().positive().optional().describe("挂单期间的结构失效价（默认等于 stopLoss；未成交前价格击穿该位将自动撤单）"),
    positionCycleCandidateId: z.string().optional().describe("扫描器中长周期候选 ID（如 cycle_sig_...），成交后自动绑定归属"),
    intentNote: z.string().min(4).max(300).describe("简述挂单依据（如锚定 15m EMA20 回调位置、结构失效条件）"),
  }),
  execute: async (args) => {
    return placeLlmRestingLimitOrder(args);
  },
});

/**
 * 取消本系统挂出的中长线被动限价单
 */
export const cancelRestingLimitOrderTool = createTool({
  name: "cancelRestingLimitOrder",
  description: "取消指定 orderId 或 symbol 的活动中的中长线被动限价挂单（当结构变化或不再需要等待入场时调用）。",
  parameters: z.object({
    orderId: z.string().optional().describe("交易所订单 ID 或客户端订单 ID"),
    symbol: z.string().optional().describe("币种符号，例如 ZEC、BTC"),
    reason: z.string().max(120).optional().describe("撤单原因"),
  }),
  execute: async (args) => {
    return cancelLlmRestingLimitOrder(args);
  },
});
