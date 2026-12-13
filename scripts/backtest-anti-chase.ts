import fs from "fs";
import path from "path";
import { SignalScorer } from "../src/scanner/signals/signalScorer";
import { SignalDeduplicator } from "../src/scanner/signals/signalDeduplicator";
import { SignalAggregator } from "../src/scanner/signals/signalAggregator";
import type { SignalCandidate, FilterResult } from "../src/scanner/types";

type Row = { id: string; symbol: string; timestamp: number; score: number; grade: string; filters: string[]; metadata: any };

function parseCsv(file: string): Row[] {
  const raw = fs.readFileSync(file, "utf8");
  const lines = raw.trim().split(/\r?\n/);
  const out: Row[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    const id = cols[0];
    const symbol = cols[1];
    const timestamp = Number(cols[2]);
    const score = Number(cols[3]);
    const grade = String(cols[4] || "");
    const filters = (cols[5] || "").replace(/^[\[]|[\]]$/g, "").split(/\s*;?\s*"?\s*/).filter(Boolean);
    const metaStr = cols[6] || "{}";
    const metadata = (() => { try { return JSON.parse(metaStr); } catch { return {}; } })();
    out.push({ id, symbol, timestamp, score, grade, filters, metadata });
  }
  return out;
}

function toCandidate(r: Row): SignalCandidate {
  const fr: FilterResult[] = [];
  for (const fid of r.filters) {
    const meta = r.metadata ? r.metadata[fid] : null;
    const score = meta?.score ?? 80;
    fr.push({ filterId: fid, score, filterWeight: 1, occurredAt: r.timestamp, metadata: meta, reason: meta?.reason ?? "" } as any);
  }
  const md: any = { symbol: r.symbol, price: r.metadata?.price ?? 0, timestamp: r.timestamp };
  return { symbol: r.symbol, timestamp: r.timestamp, marketData: md, filterResults: fr };
}

(async () => {
  const file = path.resolve("data_log", "market_signals.csv");
  const rows = parseCsv(file);
  const scorer = new SignalScorer();
  const dedup = new SignalDeduplicator({ cooldownMs: 0, minScoreDelta: 0, gradeUpgradeBypass: true, fingerprintByFilters: false });
  const aggr = new SignalAggregator(scorer, dedup, { minGrade: "B" });

  let total = 0, degraded = 0, blocked = 0;
  for (const r of rows) {
    const cand = toCandidate(r);
    const score = scorer.calculateFinalScore(cand);
    const gradeBefore = scorer.gradeSignal(score);
    const { finalGrade } = (aggr as any).applySVetoRules(cand, gradeBefore);
    const anti = await (aggr as any).applyAntiChaseRules(cand, finalGrade);
    total++;
    if (anti.blocked) blocked++;
    else if (anti.finalGrade !== finalGrade) degraded++;
  }
  console.log(`总信号: ${total}, 防追涨杀跌降级: ${degraded}, 阻断: ${blocked}`);
})();
