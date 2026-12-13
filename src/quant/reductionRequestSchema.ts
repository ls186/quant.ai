export const REDUCTION_REQUEST_SQL=[
  `CREATE TABLE IF NOT EXISTS quant_reduction_requests (
    action_key TEXT PRIMARY KEY,position_uid TEXT NOT NULL,environment TEXT NOT NULL,symbol TEXT NOT NULL,
    side TEXT NOT NULL,entry_order_id TEXT NOT NULL,quantity REAL NOT NULL CHECK(quantity>0),
    target_remaining REAL NOT NULL CHECK(target_remaining>0 AND target_remaining<quantity),
    context_json TEXT NOT NULL,created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS quant_reductions_position ON quant_reduction_requests(position_uid)`,
  `CREATE TRIGGER IF NOT EXISTS quant_reduction_no_replace BEFORE INSERT ON quant_reduction_requests
    WHEN EXISTS(SELECT 1 FROM quant_reduction_requests WHERE action_key=NEW.action_key OR rowid=NEW.rowid)
    BEGIN SELECT RAISE(ABORT,'Reduction authorization is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_reduction_no_update BEFORE UPDATE ON quant_reduction_requests
    BEGIN SELECT RAISE(ABORT,'Reduction authorization is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_reduction_no_delete BEFORE DELETE ON quant_reduction_requests
    BEGIN SELECT RAISE(ABORT,'Reduction authorization must be retained'); END`,
  `CREATE TABLE IF NOT EXISTS quant_reduction_completions(action_key TEXT PRIMARY KEY,remaining REAL NOT NULL,completed_at TEXT NOT NULL)`,
  `CREATE TRIGGER IF NOT EXISTS quant_reduction_completion_no_replace BEFORE INSERT ON quant_reduction_completions
    WHEN EXISTS(SELECT 1 FROM quant_reduction_completions WHERE action_key=NEW.action_key OR rowid=NEW.rowid)
    BEGIN SELECT RAISE(ABORT,'Reduction completion is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_reduction_completion_no_update BEFORE UPDATE ON quant_reduction_completions
    BEGIN SELECT RAISE(ABORT,'Reduction completion is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_reduction_completion_no_delete BEFORE DELETE ON quant_reduction_completions
    BEGIN SELECT RAISE(ABORT,'Reduction completion must be retained'); END`,
];
