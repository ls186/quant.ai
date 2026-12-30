import { reportGates } from "./reportGates";
import { captureForwardCostModel, simulateForwardCosts } from "./forwardCostModel";
import type { Transaction } from "@libsql/client";

// Use retained gate observations and the existing 30m sampler. Never feed
// rejected signals back into the execution or strict calibration streams.
export async function readForwardResearch(tx: Pick<Transaction,"execute">, from: number, to: number) {
  const tables = await tx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('scanner_gate_events','scanner_gate_shadow_outcomes')");
  if (tables.rows.length !== 2) return null;
  const gates = await reportGates(tx);
  const combined = await tx.execute({
    sql: `WITH scanned AS (
      SELECT
        CASE WHEN gate_id='aggregation_terminal' THEN 'terminal' ELSE 'event' END AS kind,
        CASE
          WHEN gate_id='aggregation_terminal' THEN
            CASE WHEN reason_code='aggregation_emitted' THEN 'signal_emitted'
              WHEN instr(metadata_json,'aggregationEvidence')>0 AND json_valid(metadata_json) THEN coalesce((SELECT json_extract(value,'$.reason')
                FROM json_each(metadata_json,'$.aggregationEvidence.stages')
                WHERE json_extract(value,'$.status')='reject' LIMIT 1),'other') ELSE 'other' END
          ELSE reason_code
        END AS reason_code,
        CASE WHEN coalesce(gate_id,'')<>'aggregation_terminal' AND instr(metadata_json,'scoreReachability')>0 AND json_valid(metadata_json) THEN
          coalesce(json_extract(metadata_json,'$.scoreReachability'),json_extract(metadata_json,'$.gateShadow.scoreReachability'))
        END AS score_info
      FROM ${gates}
      WHERE stage='aggregator'
        AND julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?)
        AND (gate_id='aggregation_terminal' OR (action IN ('block','pass','dedup') AND reason_code NOT LIKE 'aggregation_%'))
    )
    SELECT kind, reason_code, count(*) AS n,
      sum(CASE WHEN kind='event' AND json_extract(score_info,'$.reachable')=0 THEN 1 ELSE 0 END) AS unreachable,
      sum(CASE WHEN kind='event' AND json_extract(score_info,'$.reachable')=1 THEN 1 ELSE 0 END) AS reachable,
      min(CASE WHEN kind='event' THEN json_extract(score_info,'$.ceiling') END) AS low,
      max(CASE WHEN kind='event' THEN json_extract(score_info,'$.ceiling') END) AS high,
      min(CASE WHEN kind='event' THEN json_extract(score_info,'$.threshold') END) AS minimum,
      max(CASE WHEN kind='event' THEN json_extract(score_info,'$.threshold') END) AS maximum
    FROM scanned GROUP BY kind, reason_code ORDER BY n DESC`,
    args: [new Date(from).toISOString(), new Date(to).toISOString()],
  });
  const eventsRows = combined.rows
    .filter((r) => r.kind === 'event')
    .map(({ kind: _kind, ...rest }) => rest);
  const terminalRows = combined.rows
    .filter((r) => r.kind === 'terminal')
    .map((r) => ({ reason_code: r.reason_code, n: r.n }));
  const samples = await tx.execute({
    sql: `WITH research AS (
      SELECT s.*, CASE WHEN g.reason_code IN ('opposing_direction_evidence','insufficient_direction_evidence')
        OR coalesce(g.side,'') NOT IN ('long','short') THEN 0 ELSE 1 END AS directional
      FROM scanner_gate_shadow_outcomes s CROSS JOIN scanner_gate_events g ON g.id=s.gate_event_id
      WHERE coalesce(s.gate_id,'')<>'g2_rsi_conflict_v1' AND g.stage='aggregator' AND g.action='block' AND g.reason_code<>'aggregation_reject'
      AND s.reference_at>=? AND s.reference_at<? AND s.horizon_ms=1800000
    ) SELECT count(*) AS total, count(CASE WHEN outcome_status='resolved' THEN 1 END) AS settled,
      count(CASE WHEN outcome_status='pending' THEN 1 END) AS pending,
      count(CASE WHEN directional=0 THEN 1 END) AS ambiguous,
      count(CASE WHEN directional=1 AND outcome_status='resolved' THEN outcome_return_pct END) AS measured,
      avg(CASE WHEN directional=1 AND outcome_status='resolved' THEN outcome_return_pct END) AS meanReturn
      FROM research`,
    args:[from,to],
  });
  const comparison = await compareWindows(tx, from, to);
  return { events: eventsRows, terminal: terminalRows, samples: samples.rows[0], ...comparison };
}

// Each arm selects its first observation before looking at its outcome.
// Pending and missing observations reserve their entire window too.
async function compareWindows(tx: Pick<Transaction,"execute">, from:number, to:number) {
  const capture = captureForwardCostModel(process.env.SCANNER_FORWARD_COST_MODEL_JSON, Date.now());
  const scenario = capture.status === "configured" ? capture.model : null;
  const groups = ["emitted","B","C","unscaled","v2","structure_unconfirmed"].map(key => ({
    key, until:new Map<string,number>(), windows:0, excluded:0, settled:0, hits:0, gross:0, net:0, netSamples:0,
  }));
  const data = await tx.execute({
    sql: `SELECT s.symbol,s.side,s.grade,s.score,s.reference_at,s.reference_price,s.outcome_status,s.outcome_return_pct,
      g.reason_code,g.side AS original_side,
      json_extract(s.protocol_json,'$.targetAt') AS target,
      json_extract(s.protocol_json,'$.source') AS source,
      CASE WHEN json_valid(s.outcome_evidence) THEN json_extract(s.outcome_evidence,'$.outcomePrice') END AS exit,
      CASE WHEN json_valid(s.shadow_rules_json) THEN json_extract(s.shadow_rules_json,'$.directionV2') END AS v2,
      CASE WHEN json_valid(g.metadata_json) THEN coalesce(json_extract(g.metadata_json,'$.scoreReachability'),
        json_extract(g.metadata_json,'$.gateShadow.scoreReachability')) END AS reach
      FROM scanner_gate_shadow_outcomes s CROSS JOIN scanner_gate_events g ON g.id=s.gate_event_id
      WHERE coalesce(s.gate_id,'')<>'g2_rsi_conflict_v1' AND g.stage='aggregator' AND s.horizon_ms=1800000 AND s.reference_at>=? AND s.reference_at<?
      AND json_valid(s.protocol_json) AND g.reason_code IN ('signal_emitted','below_aggregator_min_grade',
        'opposing_direction_evidence','insufficient_direction_evidence','structure_unconfirmed')
      ORDER BY s.reference_at,s.id`,
    args:[from,to],
  });
  for (const r of data.rows) {
    const direction = r.side;
    if ((direction !== "long" && direction !== "short") || !r.symbol || !r.source || !(Number(r.target)>Number(r.reference_at))) continue;
    const arms:string[] = [];
    if (r.reason_code === "below_aggregator_min_grade" && direction === r.original_side) {
      arms.push(String(r.grade));
      const info = JSON.parse(String(r.reach || "null"));
      if (info?.mode === "layered" && info.marketCapFactor > 0 && info.marketCapFactor < 1
        && Number(r.score) < info.threshold && Number(r.score)/info.marketCapFactor >= info.threshold) arms.push("unscaled");
    } else if (r.reason_code === "signal_emitted" && direction === r.original_side) arms.push("emitted");
    else if (r.reason_code === "structure_unconfirmed" && direction === r.original_side) arms.push("structure_unconfirmed");
    else if (r.reason_code === "opposing_direction_evidence" || r.reason_code === "insufficient_direction_evidence") {
      const rule = JSON.parse(String(r.v2 || "null"));
      if (rule?.eligible === true && rule.direction === direction) arms.push("v2");
    }
    for (const group of groups) {
      if (!arms.includes(group.key)) continue;
      const key = JSON.stringify([r.source,r.symbol]);
      if ((group.until.get(key) ?? 0) > Number(r.reference_at)) { group.excluded++; continue; }
      group.until.set(key,Number(r.target));
      group.windows++;
      if (r.outcome_status !== "resolved" || typeof r.outcome_return_pct !== "number" || !Number.isFinite(r.outcome_return_pct)) continue;
      group.settled++;
      group.gross += r.outcome_return_pct;
      if (r.outcome_return_pct > 0) group.hits++;
      if (!scenario) continue;
      const cost = simulateForwardCosts({direction,entryPrice:Number(r.reference_price)},Number(r.exit),scenario);
      if (cost.netReturnPct !== null) { group.net += cost.netReturnPct; group.netSamples++; }
    }
  }
  return {scenario, comparison:groups.map(g=>({
    key:g.key, windows:g.windows, excluded:g.excluded, settled:g.settled,
    hitRate:g.settled ? g.hits/g.settled : null, gross:g.settled ? g.gross/g.settled : null,
    netSamples:g.netSamples, net:g.netSamples ? g.net/g.netSamples : null,
  }))};
}
