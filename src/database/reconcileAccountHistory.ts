import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, type Client, type Row } from "@libsql/client";
import { bindExecutionOwner, checkExecutionOwner, executionIdentity } from "../quant/environment";
import { resolveFileDatabasePath } from "./fileDatabase";
import { unresolvedHistory } from "./accountHistorySeed";

type Db = Pick<Client, "execute">;
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const rowHash = (row: Row) => digest(JSON.stringify(Object.keys(row).sort().map(key => [key, row[key]])));

export async function previewHistory(db: Db) {
  const owner = executionIdentity().id;
  await checkExecutionOwner(db, owner);
  const ledger = (await db.execute("SELECT value FROM system_config WHERE key='account_history:ledger_id'")).rows[0]?.value;
  if (typeof ledger !== "string" || !/^[a-f0-9]{32}$/.test(ledger)) throw new Error("Run db:init on this ledger first");
  const unresolved = (await db.execute(`SELECT * FROM account_history WHERE ${unresolvedHistory} ORDER BY id`)).rows;
  return { version: 1, ledger, owner, rows: unresolved.map(r => ({
    id: Number(r.id), timestamp: r.timestamp, total: r.total_value, digest: rowHash(r),
  })) };
}

// The independent reconciliation authority signs the exact UTF-8 manifest after
// checking the original exchange statement. Neither the signer nor its trust
// anchor may be supplied by the manifest. No private keys are used here.
export async function applyHistoryEvidence(db: Client, manifest: Buffer, signature: Buffer, statement: Buffer) {
  const key = createPublicKey({key: Buffer.from(process.env.ACCOUNT_HISTORY_AUTHORITY_SPKI ?? "", "base64"),
    type: "spki", format: "der"});
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, manifest, key, signature))
    throw new Error("Untrusted reconciliation signature");
  const proof = JSON.parse(manifest.toString("utf8"));
  if (proof.version !== 1 || !statement.length || proof.statementSha256 !== digest(statement) ||
      !/^(gate|okx|binance):(live|testnet):[a-f0-9]{24}$/.test(proof.source) ||
      typeof proof.auditor !== "string" || !proof.auditor.trim() ||
      typeof proof.statementId !== "string" || !proof.statementId.trim() ||
      !Array.isArray(proof.rows) || !proof.rows.length) throw new Error("Invalid statement evidence");
  const tx = await db.transaction("write");
  try {
    const { ledger, owner, rows } = await previewHistory(tx);
    if (proof.ledger !== ledger || proof.owner !== owner) throw new Error("Wrong ledger or execution owner");
    await bindExecutionOwner(tx, owner);
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const item of proof.rows) {
      const row = byId.get(item.id);
      if (!row || row.digest !== item.digest || item.total !== row.total || item.timestamp !== row.timestamp)
        throw new Error("Stale or duplicate history row");
      byId.delete(item.id);
      const result = await tx.execute({ sql: `UPDATE account_history SET environment=? WHERE id=? AND ${unresolvedHistory}`,
        args: [proof.source, item.id] });
      if (result.rowsAffected !== 1) throw new Error("History reconciliation conflict");
    }
    const fingerprint = digest(key.export({format: "der", type: "spki"}));
    const audit = { fingerprint, manifest: manifest.toString("base64"), signature: signature.toString("base64") };
    await tx.execute({sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: ["account_history:audit:" + digest(manifest), JSON.stringify(audit), new Date().toISOString()]});
    await checkExecutionOwner(tx, owner);
    await tx.commit();
    return { ledger, owner, source: proof.source, applied: proof.rows.length, remaining: byId.size };
  } catch (error) {
    if (!tx.closed) await tx.rollback();
    throw error;
  } finally { tx.close(); }
}

async function main() {
  const [mode, manifest, signature, statement] = process.argv.slice(2);
  const url = process.env.DATABASE_URL ?? "";
  const path = resolveFileDatabasePath(url);
  if (!path || !statSync(path).isFile()) throw new Error("Existing local DATABASE_URL required");
  const db = createClient({url});
  try {
    if (mode === "preview") console.log(JSON.stringify(await previewHistory(db), null, 2));
    else if (mode === "apply" && manifest && signature && statement)
      console.log(JSON.stringify(await applyHistoryEvidence(db, readFileSync(manifest), readFileSync(signature), readFileSync(statement))));
    else throw new Error("Expected preview or apply <manifest.json> <signature.bin> <statement>");
  } finally { db.close(); }
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
