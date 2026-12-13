import type { Client } from "@libsql/client";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";

export const BINANCE_USDT_RISK_PRINCIPAL = 200;
const stateKey = "safety:binance_usdt_risk_v1";
const day = 86400_000;
const externalFlows = new Set(["TRANSFER", "INTERNAL_TRANSFER", "CROSS_COLLATERAL_TRANSFER", "COIN_SWAP_DEPOSIT", "COIN_SWAP_WITHDRAW"]);
const tradingFlows = new Set(["REALIZED_PNL", "FUNDING_FEE", "COMMISSION", "INSURANCE_CLEAR", "COMMISSION_REBATE", "REFERRAL_KICKBACK"]);

/** Binance can return numeric transaction IDs above JavaScript's safe integer range. */
export { parseBinanceIncome } from "./fundingPayments";

export type BinanceUsdtRiskAccount = {
  scope: string;
  observedAt: number;
  wallet: number;
  pnl: number;
  flat?: boolean;
  readIncome: (from: number, through: number) => Promise<unknown>;
};

type RiskState = {
  scope: string;
  anchor: number;
  through: number;
  income: number;
  transfers: number;
  peak: number;
  observedAt: number;
};

export function binanceUsdtRiskEnabled(): boolean {
  return process.env.EXCHANGE?.trim().toLowerCase() === "binance" && process.env.BINANCE_USDT_RISK_BASELINE_AT !== undefined;
}

/** The anchor is the time of the verified initial 200 USDT transfer, inclusive. */
function configuredAnchor(): number {
  const value = process.env.BINANCE_USDT_RISK_BASELINE_AT ?? "";
  const time = Date.parse(value);
  if (!/(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isSafeInteger(time) || time <= 0)
    throw new Error("USDT 风控初始划转时间无效");
  return time;
}

/** Reuse account V2's native asset fields, including native floating P&L. */
export function readBinanceNativeUsdt(assets: unknown): { wallet: number; pnl: number } {
  if (!Array.isArray(assets)) throw new Error("USDT 风控缺少币种余额");
  const rows = assets.map(({ asset, walletBalance, unrealizedProfit }) => ({ asset,
    wallet: exchangeDecimal(walletBalance, "walletBalance"), pnl: exchangeDecimal(unrealizedProfit, "unrealizedProfit") }));
  const native = rows.filter(row => row.asset === "USDT");
  if (native.length !== 1 || rows.some(row => row.asset !== "USDT" && (row.wallet !== 0 || row.pnl !== 0)))
    throw new Error("USDT 风控仅支持单一 USDT 抵押资产");
  return { wallet: native[0].wallet, pnl: native[0].pnl };
}

async function incomes(account: BinanceUsdtRiskAccount, start: number) {
  const rows = new Map<string, { at: number; amount: number; external: boolean }>();
  let requests = 0;
  const read = async (from: number, through: number): Promise<void> => {
    if (++requests > 64) throw new Error("USDT 流水超出可核验范围");
    const result = await account.readIncome(from, through);
    if (!Array.isArray(result)) throw new Error("USDT 流水响应无效");
    if (result.length >= 1000) {
      if (from === through) throw new Error("USDT 流水同毫秒超出接口上限");
      const split = Math.floor((from + through) / 2);
      await read(from, split);
      await read(split + 1, through);
      return;
    }
    for (const item of result) {
      const at = exchangeDecimal(item.time, "income time");
      if (item.asset !== "USDT" || !Number.isSafeInteger(at) || at < from || at > through)
        throw new Error("USDT 流水币种或时间不符");
      const external = externalFlows.has(item.incomeType);
      if (!external && !tradingFlows.has(item.incomeType)) throw new Error("USDT 流水类型待核验");
      const id = `${item.incomeType}:${exchangeIdentifier(item.tranId)}`;
      const row = { at, amount: exchangeDecimal(item.income, "income"), external };
      const earlier = rows.get(id);
      if (earlier && (earlier.at !== at || earlier.amount !== row.amount)) throw new Error("USDT 流水编号冲突");
      rows.set(id, row);
    }
  };
  for (let from = start; from <= account.observedAt; from += 7 * day)
    await read(from, Math.min(from + 7 * day - 1, account.observedAt));
  return [...rows.values()];
}

export async function readBinanceUsdtRisk(db: Client, account?: BinanceUsdtRiskAccount) {
  const anchor = configuredAnchor();
  const now = Date.now();
  if (!account?.scope || !Number.isSafeInteger(account.observedAt) || account.observedAt <= anchor ||
      account.observedAt > now || now - account.observedAt > 30_000 || !Number.isFinite(account.wallet) || !Number.isFinite(account.pnl))
    throw new Error("USDT 风控账户快照缺失或过期");
  for (let attempt = 0; attempt < 3; attempt++) {
    const saved = (await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [stateKey] })).rows[0];
    const prior: RiskState = saved ? JSON.parse(String(saved.value)) : {
      scope: account.scope, anchor, through: anchor, income: 0, transfers: 0,
      peak: BINANCE_USDT_RISK_PRINCIPAL, observedAt: anchor,
    };
    if (prior.scope !== account.scope || prior.anchor !== anchor) throw new Error("USDT 风控账户或初始基准已变化");
    if (!Number.isSafeInteger(prior.through) || !Number.isSafeInteger(prior.observedAt) || prior.through < anchor ||
        prior.through > prior.observedAt || prior.observedAt > account.observedAt || prior.through < now - 80 * day ||
        ![prior.income, prior.transfers, prior.peak].every(Number.isFinite) || prior.peak < BINANCE_USDT_RISK_PRINCIPAL)
      throw new Error("USDT 风控流水检查点无效、过期或账户快照已被更新");

    const rows = await incomes(account, saved ? prior.through + 1 : anchor);
    if (!saved) {
      const initial = rows.filter(row => row.at === anchor);
      if (account.flat !== true || initial.length !== 1 || !initial[0].external ||
          initial[0].amount !== BINANCE_USDT_RISK_PRINCIPAL || rows.some(row => row.at > anchor && !row.external && row.amount !== 0))
        throw new Error("USDT 风控启用前须核验 200 USDT 初始入金及空仓交易历史");
    }
    const through = Math.max(prior.through, account.observedAt - day);
    let income = prior.income, transfers = prior.transfers, net = prior.transfers, wallet = BINANCE_USDT_RISK_PRINCIPAL + prior.income;
    for (const row of rows) {
      if (row.at === anchor) continue;
      wallet += row.amount;
      if (row.external) net += row.amount;
      if (row.at <= through) {
        income += row.amount;
        if (row.external) transfers += row.amount;
      }
    }
    if (!Number.isFinite(wallet) || Math.abs(wallet - account.wallet) > 0.00000005)
      throw new Error("USDT 钱包与已核验流水对不上");
    const smallestUnits = Math.round((account.wallet + account.pnl - net) * 100_000_000);
    if (!Number.isSafeInteger(smallestUnits)) throw new Error("USDT 原币净值超出核验精度");
    const equity = smallestUnits / 100_000_000;
    const peak = Math.max(prior.peak, equity);
    const next = JSON.stringify({ ...prior, through, income, transfers, peak, observedAt: account.observedAt });
    const changed = saved
      ? await db.execute({ sql: "UPDATE system_config SET value=?,updated_at=? WHERE key=? AND value=?",
        args: [next, new Date().toISOString(), stateKey, saved.value] })
      : await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING",
        args: [stateKey, next, new Date().toISOString()] });
    if (changed.rowsAffected) return { equity, peak, baseline: BINANCE_USDT_RISK_PRINCIPAL };
  }
  throw new Error("USDT 风控状态在并发核验期间发生变化");
}
