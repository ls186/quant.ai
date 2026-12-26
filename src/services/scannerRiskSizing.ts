import type { Client } from "@libsql/client";
import { inspectEntryAccount, withEntryAccount } from "./accountSafety";
import type { createExchangeClient } from "./exchangeClient";
import { cycleInitialExit } from "../scanner/utils/positionCycleOpenPlan";
import { POSITION_PROFILES, type PositionRiskProfile } from "../utils/positionProfiles";
import { calculateEntrySizing, type EntrySizingConfig } from "./entryRiskSizing";
import { getTakerFeeRate } from "../utils/feeUtils";

/** Uses the same closed-candle structure that will be frozen into the actual order. */
export async function planScannerRiskSizing(db: Client, client: ReturnType<typeof createExchangeClient>, input: {
  symbol: string; side: "long" | "short"; leverage: number; riskProfile: PositionRiskProfile;
  advisoryMargin: number; config: EntrySizingConfig;
}) {
  const contract = `${input.symbol.replace(/_USDT$/i, "")}_USDT`;
  const [{ account, equity, available, halt }, [ticker, raw15m, raw1h, fee]] = await withEntryAccount(
    inspectEntryAccount(db, () => client.getFuturesAccount()),
    () => Promise.all([
      client.getFuturesTicker(contract), client.getFuturesCandles(contract, "15m", 80),
      client.getFuturesCandles(contract, "1h", 80), getTakerFeeRate(client, contract),
    ]),
  );
  if (halt) throw new Error("账户已熔断: " + halt.reason);
  const entryPrice = Number(ticker.last);
  const exits = cycleInitialExit({side: input.side, price: entryPrice, raw15m, raw1h, now: Date.now()});
  const short = ["scalp", "short_term"].includes(input.riskProfile);
  const sizing = calculateEntrySizing({equity, riskPercent: input.config.riskPercent, entryPrice, stopPrice: exits.stopPrice,
    side: input.side, leverage: input.leverage, costBps: Math.max(input.config.costBps, fee * 20000),
    marginCaps: [
      {reason: "扫描保证金比例上限", value: equity * input.config.scannerMarginCapPercent / 100},
      {reason: "持仓周期保证金上限", value: equity * POSITION_PROFILES[input.riskProfile].maxSingleMarginPercent},
      // Direct short/scalp plans carry grade, tier, bootstrap and signal quality caps; never bypass them.
      ...(short ? [{reason: "短线信号额度上限", value: input.advisoryMargin}] : []),
      {reason: "账户可用保证金", value: available},
    ]});
  return {sizing, exits, account};
}
