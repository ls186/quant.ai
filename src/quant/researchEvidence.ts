import type { Transaction } from "@libsql/client";
import type { ResearchDataset } from "./researchReplay";

export type ResearchDataUse = { independent: boolean; overlappingTrials: number; priorResearchIds: string[] };
export const CREATE_RESEARCH_WINDOWS_SQL = `CREATE TABLE IF NOT EXISTS quant_research_windows (
  research_id TEXT PRIMARY KEY, symbol TEXT NOT NULL, source_from INTEGER NOT NULL,
  source_through INTEGER NOT NULL, validation_from INTEGER NOT NULL)`;

function window(data: ResearchDataset) {
  const from = data?.candles?.[0]?.timestamp;
  const through = Number(data?.candles?.at(-1)?.timestamp) + Number(data?.duration);
  const validationFrom = data?.candles?.[data.splitIndex]?.timestamp;
  if (![from, through, validationFrom].every(n => Number.isSafeInteger(n) && n > 0) ||
      !(from < validationFrom && validationFrom < through)) throw new Error("历史研究缺少可核验的数据使用窗口，不能认定新留出集独立");
  return { from, through, validationFrom };
}

/** Called in the same transaction that creates a trial, before any AI invocation or validation. */
export async function reserveResearchDataUse(tx: Transaction, id: string, symbol: string, data: ResearchDataset): Promise<ResearchDataUse> {
  // Backfill old trials too: protocol upgrades, failed jobs and changed CSV hashes cannot erase exposure.
  const legacy = await tx.execute(`SELECT r.id,r.symbol,r.snapshot_json FROM quant_rule_research r
    LEFT JOIN quant_research_windows w ON w.research_id=r.id WHERE w.research_id IS NULL`);
  for (const row of legacy.rows) {
    const captured = window(JSON.parse(String(row.snapshot_json)).data);
    await tx.execute({ sql: "INSERT INTO quant_research_windows(research_id,symbol,source_from,source_through,validation_from) VALUES(?,?,?,?,?)",
      args: [row.id, row.symbol, captured.from, captured.through, captured.validationFrom] });
  }
  const current = window(data);
  // Compare against all previously supplied source data (including training), across timeframes.
  const overlap = await tx.execute({ sql: `SELECT research_id,COUNT(*) OVER () AS total FROM quant_research_windows
    WHERE symbol=? AND source_from<? AND source_through>? ORDER BY source_from,research_id LIMIT 100`,
    args: [symbol, current.through, current.validationFrom] });
  await tx.execute({ sql: "INSERT INTO quant_research_windows(research_id,symbol,source_from,source_through,validation_from) VALUES(?,?,?,?,?)",
    args: [id, symbol, current.from, current.through, current.validationFrom] });
  return { independent: overlap.rows.length === 0, overlappingTrials: Number(overlap.rows[0]?.total || 0),
    priorResearchIds: overlap.rows.map(r => String(r.research_id)) };
}
