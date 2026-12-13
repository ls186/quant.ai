/** Raw executions remain unique; this table contains accounting allocations, not new fills. */
export const POOL_ALLOCATION_SQL = [
	`CREATE TABLE IF NOT EXISTS quant_pool_fill_allocations (
    environment TEXT NOT NULL, contract TEXT NOT NULL, fill_id TEXT NOT NULL, position_uid TEXT NOT NULL,
    risk_profile TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity>0), fee REAL NOT NULL,
    gross_pnl REAL NOT NULL, pnl REAL NOT NULL,
    PRIMARY KEY(environment,contract,fill_id,position_uid))`,
	`CREATE TRIGGER IF NOT EXISTS quant_pool_allocations_no_update BEFORE UPDATE ON quant_pool_fill_allocations
    BEGIN SELECT RAISE(ABORT,'Pool allocations are immutable'); END`,
	`CREATE TRIGGER IF NOT EXISTS quant_pool_allocations_no_delete BEFORE DELETE ON quant_pool_fill_allocations
    BEGIN SELECT RAISE(ABORT,'Pool allocations must be retained'); END`,
	`CREATE TRIGGER IF NOT EXISTS quant_pool_allocations_no_replace BEFORE INSERT ON quant_pool_fill_allocations
    WHEN EXISTS (SELECT 1 FROM quant_pool_fill_allocations WHERE (environment=NEW.environment AND contract=NEW.contract
      AND fill_id=NEW.fill_id AND position_uid=NEW.position_uid) OR rowid=NEW.rowid)
    BEGIN SELECT RAISE(ABORT,'Pool allocations are immutable'); END`,
	`CREATE VIEW IF NOT EXISTS quant_owned_fills AS
    SELECT f.*,NULL AS allocation_method FROM quant_exchange_fills f
      WHERE NOT EXISTS (SELECT 1 FROM quant_pool_fill_allocations a WHERE a.environment=f.environment AND a.contract=f.contract AND a.fill_id=f.fill_id)
    UNION ALL
    SELECT f.environment,f.contract,f.fill_id,a.position_uid,f.order_id,
      json_set(f.payload,'$.quantity',a.quantity,'$.fee',a.fee,'$.realizedPnl',a.gross_pnl,
        '$.allocation',json_object('method','full_pool_quantity','originalQuantity',json_extract(f.payload,'$.quantity'),
          'originalFee',json_extract(f.payload,'$.fee'),'originalRealizedPnl',json_extract(f.payload,'$.realizedPnl'))) AS payload,
      f.timestamp,a.risk_profile,f.type,a.pnl,'full_pool_quantity' AS allocation_method
    FROM quant_pool_fill_allocations a JOIN quant_exchange_fills f
      ON f.environment=a.environment AND f.contract=a.contract AND f.fill_id=a.fill_id`,
];
