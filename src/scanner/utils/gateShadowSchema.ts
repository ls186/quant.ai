export const GATE_SHADOW_SCHEMA = `
CREATE TABLE IF NOT EXISTS scanner_gate_shadow_outcomes (
 id INTEGER PRIMARY KEY AUTOINCREMENT, gate_event_id INTEGER NOT NULL,
 signal_id TEXT, symbol TEXT NOT NULL, side TEXT NOT NULL, score REAL, grade TEXT,
 gate_id TEXT NOT NULL, reason_code TEXT NOT NULL, shadow_rules_json TEXT NOT NULL,
 reference_price REAL, reference_at INTEGER NOT NULL, horizon_ms INTEGER NOT NULL DEFAULT 1800000,
 protocol_json TEXT, outcome_status TEXT NOT NULL DEFAULT 'pending',
 outcome_return_pct REAL, outcome_mfe_pct REAL, outcome_mae_pct REAL,
 outcome_evidence TEXT, checked_at INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL, resolved_at TEXT,
 UNIQUE(gate_event_id, side)
);
CREATE INDEX IF NOT EXISTS idx_gate_shadow_due ON scanner_gate_shadow_outcomes(outcome_status, checked_at, reference_at);
CREATE INDEX IF NOT EXISTS idx_gate_shadow_sample ON scanner_gate_shadow_outcomes(symbol, gate_id, side, reference_at);
`;
