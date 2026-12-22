"""One read-only snapshot for scanner-g1-audit.ts. Use a trusted terminal pipe, not a public log."""
import argparse
import base64
import gzip
import json
import sqlite3
import time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("database", type=Path)
parser.add_argument("start", type=int, help="G1 rollout time in Unix milliseconds")
args = parser.parse_args()
db = sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True)
db.row_factory = sqlite3.Row
db.execute("PRAGMA query_only=ON")
db.execute("BEGIN")
now = int(time.time() * 1000)
start = args.start
since = max(start, now - 86400000)
rows = []
# Keep the production 24h + 1441m overlap lookback, including pending samples.
for row in db.execute("""
    SELECT id,timestamp,symbol,score,grade,decision,evaluation,candidate,forward_protocol,
           outcome_evidence,outcome_status,outcome_price,outcome_mfe_pct,outcome_mae_pct,
           outcome_success,outcome_return_pct
    FROM scanner_forward_evaluations WHERE forward_dedupe_key GLOB 'capture5|*'
    AND timestamp >= ? AND timestamp < ? ORDER BY timestamp,id
""", (now - 2881 * 60000, now)):
    item = dict(row)
    candidate = json.loads(item["candidate"])
    market = candidate["marketData"]
    item["candidate"] = {k: candidate[k] for k in ("timestamp", "symbol", "filterResults")}
    item["candidate"]["marketData"] = {k: market.get(k) for k in (
        "priceSource", "price", "symbol", "indicatorShadow")}
    item["evaluation"] = {k: v for k, v in json.loads(item["evaluation"]).items() if k in (
        "entryCost", "atrReturnMultiple", "expectedReturnPct", "structureEntry", "regime", "horizonMinutes", "direction", "atrInput", "scannerEntry", "executionPolicy",
        "simulatedCostModel", "thresholds", "originalDecision", "winProbability")}
    rows.append(item)


def records(sql):
    return [dict(row) for row in db.execute(sql, (since, now))]


gates = records("""
    SELECT reason_code, symbol, count(*) events,
           count(distinct strftime('%Y%m%d%H%M',created_at)) symbolMinutes,
           sum(CASE WHEN reason_code='opposing_direction_evidence' AND json_valid(metadata_json)
               THEN json_extract(metadata_json,'$.long')='["rsi_extreme"]'
                 OR json_extract(metadata_json,'$.short')='["rsi_extreme"]' ELSE 0 END) soleRsiOpposition
    FROM scanner_gate_events
    WHERE julianday(created_at)>=julianday(?/1000.0,'unixepoch')
      AND julianday(created_at)<julianday(?/1000.0,'unixepoch')
    GROUP BY reason_code,symbol
""")
attempts = records("""
    SELECT status,count(*) n FROM scanner_forward_capture_attempts
    WHERE timestamp>=? AND timestamp<? GROUP BY status
""")
bridge = records("""
    SELECT route,reason_code,count(*) n FROM scanner_bridge_terminals
    WHERE observed_at>=? AND observed_at<? GROUP BY route,reason_code
""")
db.close()
snapshot = dict(now=now, start=start, rows=rows, gates=gates, attempts=attempts, bridge=bridge)
print(base64.b64encode(gzip.compress(json.dumps(snapshot).encode())).decode())
