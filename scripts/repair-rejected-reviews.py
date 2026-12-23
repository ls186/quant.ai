"""Repair explicitly selected, pre-submit rejected reductions on Binance demo only.

Default is read-only. Supply --apply only after a backup and independent
exchange fill reconciliation. Preserve original timestamps and action receipts.
"""
import argparse
import json
import pathlib
import re
import sqlite3


def repair(db, environment, uid, cycles, apply=False):
    if not re.fullmatch(r"binance:testnet:[a-f0-9]{24}", environment):
        raise ValueError("Expected Binance testnet account")
    if not cycles or len(set(cycles)) != len(cycles):
        raise ValueError("Expected distinct cycle IDs")
    symbol = uid.split("-")[0]
    if not re.fullmatch(r"[A-Z0-9]+", symbol):
        raise ValueError("Invalid symbol")
    db.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
    changes = []
    try:
        fills = db.execute("""SELECT type,quantity,status,order_id FROM trades
            WHERE position_uid=? AND symbol=?""", (uid, symbol)).fetchall()
        if (not fills or any(t not in ("open","close") or qty <= 0 or status != "filled" or not oid
                            for t, qty, status, oid in fills)
                or abs(sum(qty if t == "open" else -qty for t, qty, _, _ in fills)) > 1e-8
                or db.execute("SELECT 1 FROM positions WHERE position_uid=? AND abs(quantity)>0", (uid,)).fetchone()):
            raise ValueError("Position not fully accounted for")
        for cid in cycles:
            row = db.execute("""SELECT c.as_of,c.updated,a.updated,a.receipt,a.decision
                FROM ai_portfolio_cycles c JOIN ai_portfolio_actions a ON c.id=a.cycle_id
                WHERE c.id=? AND c.environment=? AND c.mode='execute' AND c.status='check_required'
                  AND c.reason IS NULL AND a.target=? AND a.action='reduce' AND a.status='rejected'
                  AND a.intent_id IS NULL AND a.updated BETWEEN c.as_of AND c.updated
                  AND NOT EXISTS (SELECT 1 FROM account_risk_reservations WHERE cycle_id=c.id)
                  AND NOT EXISTS (SELECT 1 FROM ai_portfolio_actions x WHERE x.cycle_id=c.id AND x.target<>a.target
                    AND (x.action<>'hold' OR x.status<>'validated' OR x.intent_id IS NOT NULL OR x.receipt IS NOT NULL))""",
                (cid, environment, "position:"+uid)).fetchone()
            if not row:
                raise ValueError("Ineligible cycle "+cid)
            start, end, _, receipt, decision = row
            try:
                parsed_decision = json.loads(decision) if decision else None
                parsed_receipt = json.loads(receipt) if receipt else None
                proposal = parsed_decision.get("proposal") if isinstance(parsed_decision, dict) else None
            except (TypeError, ValueError):
                raise ValueError("Malformed decision or receipt")
            if (parsed_receipt != {"reasonCode":"review_position_changed"} or
                    not isinstance(proposal, dict) or
                    proposal.get("positionUid") != uid or proposal.get("action") != "reduce"):
                raise ValueError("Unexpected decision or receipt")
            for table, column in [("trades","timestamp"), ("quant_order_intents","created_at"),
                                  ("position_action_intents","created_at")]:
                if db.execute("""SELECT 1 FROM {} WHERE symbol=? AND
                    (julianday({}) IS NULL OR julianday({}) BETWEEN
                     julianday(?/1000.0,'unixepoch') AND julianday(?/1000.0,'unixepoch')) LIMIT 1"""
                    .format(table,column,column),(symbol,start-120000,end+120000)).fetchone():
                    raise ValueError("Nearby trade or intent "+cid)
            if apply:
                changed = db.execute("""UPDATE ai_portfolio_cycles SET status='failed'
                    WHERE id=? AND environment=? AND status='check_required' AND updated=?""",
                    (cid, environment, end))
                if changed.rowcount != 1:
                    raise RuntimeError("Cycle changed")
            changes.append(dict(id=cid, previous="check_required", status="failed", updated=end))
        if apply:
            db.commit()
        else:
            db.rollback()
        return changes
    except Exception:
        db.rollback()
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("db", type=pathlib.Path)
    parser.add_argument("environment")
    parser.add_argument("uid")
    parser.add_argument("cycles", nargs="+")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    mode = "rw" if args.apply else "ro"
    connection = sqlite3.connect(args.db.resolve().as_uri()+"?mode="+mode, uri=True, timeout=3, isolation_level=None)
    try:
        print(json.dumps(dict(applied=args.apply, cycles=repair(
            connection, args.environment, args.uid, args.cycles, args.apply))))
    finally:
        connection.close()
