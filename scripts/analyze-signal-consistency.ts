import fs from "fs";
import path from "path";

// 中文注释：分析 data_log/market_signals.csv 的一致性与质量指标
// 输出：
// 1) S/A/B/C 等级分布
// 2) S级否决原因计数（方向矛盾、时序超限、价差过大、极值RSI）
// 3) 订单簿与形态/背离/突破方向一致性通过率
// 4) 子信号时间戳窗口命中率（≤3s、≤10s、≤30s）

type Row = {
  id: string;
  symbol: string;
  timestamp: string;
  score: number;
  grade: string;
  filters: string[];
  metadata: string; // JSON
};

function parseCsv(file: string): Row[] {
  const raw = fs.readFileSync(file, "utf8");
  const lines = raw.trim().split(/\r?\n/);
  const out: Row[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/); // 中文注释：兼容含逗号的JSON
    const id = cols[0];
    const symbol = cols[1];
    const timestamp = cols[2];
    const score = Number.parseFloat(cols[3]);
    const grade = cols[4];
    const filters = (cols[5] || "").replace(/^[\[]|[\]]$/g, "").split(/\s*;?\s*"?\s*/).filter(Boolean);
    const metadata = cols[6] || "{}";
    out.push({ id, symbol, timestamp, score, grade, filters, metadata });
  }
  return out;
}

function safeJson(s: string): any {
  try { return JSON.parse(s); } catch { return {}; }
}

(async () => {
  const file = path.resolve("data_log", "market_signals.csv");
  if (!fs.existsSync(file)) {
    console.error(`文件不存在: ${file}`);
    process.exit(1);
  }
  const rows = parseCsv(file);
  const gradeDist: Record<string, number> = { S: 0, A: 0, B: 0, C: 0 } as any;
  const vetoCounts: Record<string, number> = {
    direction_conflict: 0,
    temporal_mismatch: 0,
    spread_too_wide: 0,
    rsi_extreme: 0,
  };
  let consistencyPass = 0;
  let consistencyFail = 0;
  let temporal3s = 0, temporal10s = 0, temporal30s = 0, temporalFail = 0;

  for (const r of rows) {
    const meta = safeJson(r.metadata);
    const gradeBefore = meta?._grading?.gradeBeforeVeto;
    const rawFinal = (meta?._grading?.finalGrade ?? r.grade ?? "").toString();
    const finalGrade = rawFinal.replace(/"/g, "").trim().toUpperCase();
    const sVetoReasons = Array.isArray(meta?._grading?.sVetoReasons) ? meta._grading.sVetoReasons : [];
    if (finalGrade === "S") gradeDist.S++; else if (finalGrade === "A") gradeDist.A++; else if (finalGrade === "B") gradeDist.B++; else gradeDist.C++;
    // 中文注释：统计否决原因
    for (const reason of sVetoReasons) {
      const t = String(reason || "");
      if (t.includes("方向矛盾")) vetoCounts.direction_conflict++;
      else if (t.includes("时间戳差")) {
        vetoCounts.temporal_mismatch++;
        const ms = Number((t.match(/(\d+)ms/) || [])[1] || 0);
        if (ms <= 3000) temporal3s++; else if (ms <= 10000) temporal10s++; else if (ms <= 30000) temporal30s++; else temporalFail++;
      } else if (t.includes("价差")) vetoCounts.spread_too_wide++;
      else if (t.includes("RSI")) vetoCounts.rsi_extreme++;
    }
    // 中文注释：方向一致性检查（订单簿 vs 形态/背离/突破）
    try {
      const ob = meta?.orderbook_imbalance?.direction;
      const cp = meta?.candle_pattern?.dir;
      const div = meta?.divergence?.kind;
      const br = meta?.breakout?.direction;
      const toDir = (x: any) => {
        const s = String(x || "").toLowerCase();
        if (s === "bullish") return "long";
        if (s === "bearish") return "short";
        if (s.includes("上")) return "long";
        if (s.includes("下")) return "short";
        return s;
      };
      const obDir = toDir(ob);
      const cpDir = toDir(cp);
      const divDir = div === "bullish" ? "long" : div === "bearish" ? "short" : "";
      const brDir = toDir(br);
      const dirs = [cpDir, divDir, brDir].filter(Boolean);
      if (!obDir || dirs.length === 0) { /* 跳过 */ } else {
        const ok = dirs.every(d => d === obDir);
        if (ok) consistencyPass++; else consistencyFail++;
      }
    } catch {}
  }

  console.log("信号等级分布:", gradeDist);
  console.log("S级否决原因:", vetoCounts);
  console.log(`方向一致性通过率: ${(consistencyPass + consistencyFail > 0 ? (consistencyPass/(consistencyPass+consistencyFail)*100).toFixed(1) : '0.0')}%`);
  console.log(`子信号时序窗口命中率: ≤3s=${temporal3s}, ≤10s=${temporal10s}, ≤30s=${temporal30s}, >30s=${temporalFail}`);
})();
