import { exchangeDecimal } from "../utils/exchangeDecimal";
import { tradingErrorMessage } from "../utils/tradingErrorMessage";
import { fundingHash } from "./fundingEvidence";
import { matchBinancePositionFunding, matchOkxPositionFunding } from "./positionFundingMatch";

type EvidenceRow = Record<string, unknown>;

/** Inspect one already-captured snapshot; report generation must not mix later database reads into it. */
export function inspectPositionFundingEvidence(input: {
  environment: string; positionUid: string; observedAt: number;
  checkpoint?: EvidenceRow; proof?: EvidenceRow; fills: EvidenceRow[]; positions: EvidenceRow[];
}) {
  const issues: string[] = [], missing: string[] = [];
  let result: ReturnType<typeof matchBinancePositionFunding | typeof matchOkxPositionFunding> | null = null;
  const checkpoint = input.checkpoint, row = input.proof;
  const binance = input.environment.startsWith("binance:");
  if (!binance && !input.environment.startsWith("okx:")) missing.push("当前交易所尚未支持仓位资金费归属核验");
  else if (!checkpoint) missing.push("缺少仓位资金费归属核验凭据");
  else {
    try {
      if (checkpoint.environment !== input.environment || checkpoint.position_uid !== input.positionUid ||
          !Number.isSafeInteger(checkpoint.checked_at) || Number(checkpoint.checked_at) <= 0 || Number(checkpoint.checked_at) > input.observedAt)
        throw new Error("仓位资金费检查账户、身份或时间不一致");
      if (checkpoint.last_error) missing.push(`最近一次仓位资金费归属核验未完成：${tradingErrorMessage(checkpoint.last_error)}`);
      else if (!row || !checkpoint.proof_id) missing.push("仓位资金费归属凭据缺失，需重新核验");
      else {
        const proof = JSON.parse(String(row.payload));
        if (proof.protocol !== (binance ? 2 : 1) || fundingHash(proof) !== row.id || checkpoint.proof_id !== row.id ||
            proof.environment !== input.environment || row.environment !== input.environment ||
            proof.positionUid !== input.positionUid || row.position_uid !== input.positionUid ||
            !Number.isSafeInteger(proof.observedAt) || proof.observedAt <= 0 || proof.observedAt > input.observedAt ||
            proof.observedAt !== row.observed_at || proof.observedAt !== checkpoint.checked_at)
          throw new Error("仓位资金费凭据身份或内容不一致");
        if (fundingHash(input.fills) !== proof.localHash) throw new Error("仓位资金费凭据与当前成交账本不一致");
        if (input.positions.some(p => exchangeDecimal(p.quantity, "本地仓位数量") !== 0))
          throw new Error("仓位资金费凭据对应的本地仓位不是已完全退出状态");
        if (binance && proof.window?.observedAt !== proof.observedAt) throw new Error("资金费窗口与凭据时间不一致");
        const checked = binance ? matchBinancePositionFunding(input.environment, input.positionUid, proof.window, proof.accountFills, input.fills) :
          matchOkxPositionFunding(input.environment, input.positionUid, proof.statement, proof.accountFills, input.fills);
        if (fundingHash(checked) !== fundingHash(proof.result)) throw new Error("仓位资金费核验结果与凭据不一致");
        result = checked;
      }
    } catch (error) { issues.push(tradingErrorMessage(error)); }
  }
  return { verified: !!result && !issues.length && !missing.length, proofId: row?.id ?? null,
    checkedAt: checkpoint?.checked_at ?? null, result, issues, missing };
}
