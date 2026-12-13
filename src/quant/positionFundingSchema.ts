export const POSITION_FUNDING_SQL = [
  `CREATE TABLE IF NOT EXISTS quant_position_funding_proofs (
    id TEXT PRIMARY KEY, environment TEXT NOT NULL, position_uid TEXT NOT NULL,
    observed_at INTEGER NOT NULL, payload TEXT NOT NULL)`,
  `CREATE TRIGGER IF NOT EXISTS quant_position_funding_no_replace BEFORE INSERT ON quant_position_funding_proofs
    WHEN EXISTS (SELECT 1 FROM quant_position_funding_proofs WHERE id=NEW.id OR rowid=NEW.rowid)
    BEGIN SELECT RAISE(ABORT,'Position funding proofs are immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_position_funding_no_update BEFORE UPDATE ON quant_position_funding_proofs
    BEGIN SELECT RAISE(ABORT,'Position funding proofs are immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_position_funding_no_delete BEFORE DELETE ON quant_position_funding_proofs
    BEGIN SELECT RAISE(ABORT,'Position funding proofs must be retained'); END`,
  `CREATE TABLE IF NOT EXISTS quant_position_funding_checks (
    environment TEXT NOT NULL, position_uid TEXT NOT NULL, checked_at INTEGER NOT NULL,
    proof_id TEXT, last_error TEXT, PRIMARY KEY(environment,position_uid))`,
];
