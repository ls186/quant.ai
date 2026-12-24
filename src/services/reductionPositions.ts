import type { IExchangeClient } from "./exchangeClient";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "reduction-positions", level: "info" });

/** Only constructed after every row has passed validation. This is never a complete account snapshot. */
export class UnsupportedBinanceExposure extends Error {
  constructor(readonly usdtPositions: any[], readonly unsupportedSymbols: string[]) {
    super(`Binance 持仓快照包含非 USDT 非零仓位：${unsupportedSymbols.join(", ")}，禁止新增风险`);
    this.name = "UnsupportedBinanceExposure";
  }
}

/** For stops and reductions only. Never use for entries, reconciliation or proof of a flat account. */
export async function readReductionPositions(client: Pick<IExchangeClient, "getPositions">, forceRefresh = true) {
  try {
    const positions = forceRefresh ? await client.getPositions(2, { forceRefresh: true }) : await client.getPositions();
    return { positions, complete: true };
  } catch (error) {
    if (!(error instanceof UnsupportedBinanceExposure)) throw error;
    logger.warn({ unsupportedSymbols: error.unsupportedSymbols }, "存在未支持的非零仓位，仅对已核验 USDT 仓位执行降险");
    return { positions: error.usdtPositions, complete: false };
  }
}

/** Only a named USDT leg can be checked against a reduction or its confirmed fills. */
export async function readExitContractPositions(client: Pick<IExchangeClient, "getPositions">, contract: string) {
  const { positions, complete } = await readReductionPositions(client);
  if (complete) return positions;
  if (!contract.endsWith("_USDT")) throw new Error("仅支持核验 USDT 合约减仓");
  return positions.filter(row => row.contract === contract);
}
