import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, type Client, type Row } from "@libsql/client";
import { EXECUTION_OWNER_KEY, checkExecutionOwner, executionIdentity, executionInventoryQueries } from "../quant/environment";
import { resolveFileDatabasePath } from "./fileDatabase";
import { HISTORY_ORIGIN_KEY, unresolvedHistory } from "./accountHistorySeed";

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

// This inventory works before db:init as well. A ledger ID is required for
// signing, and is never created by preflight or preview.
export async function executionSnapshot(db: Db) {
  const env = executionIdentity();
  const queries = await executionInventoryQueries(db);
  const configured = queries.some(q => q.name === "system_config");
  const bound = configured && await checkExecutionOwner(db, env.id);
  const ledger = configured ? (await db.execute("SELECT value FROM system_config WHERE key='account_history:ledger_id'")).rows[0]?.value ?? null : null;
  const inventory: Record<string, string[]> = {};
  if (bound) {
    const bindings = await db.execute("SELECT * FROM system_config WHERE key IN ('safety:execution_environment','quant:execution_environment')");
    inventory.bindings = bindings.rows.map(rowHash).sort();
  }
  let halt: Row | undefined;
  for (const {name, sql} of queries) {
    const rows = (await db.execute(sql)).rows;
    if (!rows.length) continue;
    inventory[name] = rows.map(rowHash).sort();
    for (const row of rows) {
      if (name === "system_config" && row.key === "safety:account_halt") halt = row;
      if (name === "quant_exit_requests" && (row.environment !== env.id || row.execution !== env.network))
        throw new Error("Foreign execution state: " + name);
      const metadata = row.metadata_json ? JSON.parse(String(row.metadata_json)) : {};
      const context = row.execution_environment ? JSON.parse(String(row.execution_environment)) : {};
      const reduction = name === "system_config" && row.key !== HISTORY_ORIGIN_KEY ? JSON.parse(String(row.value)) : {};
      for (const id of [row.environment, row.environment_id, metadata.executionEnvironment, context.id, reduction.environment]) {
        if (id && id !== env.id) throw new Error("Foreign execution state: " + name);
      }
      const network = row.execution ?? row.execution_mode ?? metadata.executionMode ?? context.network;
      if ((row.exchange && row.exchange !== env.exchange) ||
          (context.exchange && context.exchange !== env.exchange) ||
          (context.account && context.account !== env.account) ||
          (network && network !== "dry_run" && network !== env.network))
        throw new Error("Foreign exchange or network: " + name);
    }
  }
  const state = {ledger, owner:env.id, bound, inventory, haltDigest:halt ? rowHash(halt) : null};
  return { ...state, stateDigest:digest(JSON.stringify(state)) };
}

async function previewApproval(db: Db, action: "owner" | "halt") {
  const state = await executionSnapshot(db);
  if (typeof state.ledger !== "string" || !/^[a-f0-9]{32}$/.test(state.ledger)) throw new Error("Run db:init first");
  if (action === "owner" && state.bound) throw new Error("Ledger already bound");
  if (action === "halt" && (!state.bound || !state.haltDigest)) throw new Error("Bound ledger and legacy halt required");
  return { version:2, action, ...state, observedAt:Date.now() };
}

async function applyApproval(tx: Db, proof: any, manifestHash: string) {
  if (proof.action !== "owner" && proof.action !== "halt") throw new Error("Invalid approval action");
  const current = await previewApproval(tx, proof.action);
  const age = Date.now() - proof.observedAt;
  if (!Number.isSafeInteger(proof.observedAt) || age < 0 || age > 900_000 ||
      proof.source !== current.owner || proof.owner !== current.owner || proof.ledger !== current.ledger ||
      proof.stateDigest !== current.stateDigest || proof.haltDigest !== current.haltDigest ||
      proof.bound !== current.bound || JSON.stringify(proof.inventory) !== JSON.stringify(current.inventory))
    throw new Error("Wrong owner, ledger or stale execution snapshot");
  const now = new Date().toISOString();
  if (proof.action === "owner") {
    // Approving execution custody does not approve a configured equity baseline.
    await tx.execute({sql:`INSERT INTO system_config(key,value,updated_at) VALUES(?,'existing',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,args:[HISTORY_ORIGIN_KEY,now]});
    await tx.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args:[EXECUTION_OWNER_KEY, JSON.stringify(executionIdentity()), now]});
  } else {
    const row = (await tx.execute("SELECT * FROM system_config WHERE key='safety:account_halt'")).rows[0];
    const prior = JSON.parse(String(row.value));
    if (prior.environment || typeof prior.reason !== "string" || typeof prior.closeRequired !== "boolean" ||
        !Number.isFinite(Date.parse(prior.triggeredAt)) || rowHash(row) !== proof.haltDigest)
      throw new Error("Invalid or already attributed halt");
    const pause = {environment:current.owner, reason:"legacy_halt_manual_review", triggeredAt:now,
      initialTriggeredAt:prior.initialTriggeredAt ?? prior.triggeredAt, closeRequired:false,
      autoRecoveryBlocked:true, previousHalt:prior, approval:manifestHash};
    const updated = await tx.execute({sql:"UPDATE system_config SET value=?,updated_at=? WHERE key='safety:account_halt' AND value=?",
      args:[JSON.stringify(pause),now,row.value]});
    if (updated.rowsAffected !== 1) throw new Error("Halt changed");
    return row;
  }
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
  if (![1,2].includes(proof.version) || !statement.length || proof.statementSha256 !== digest(statement) ||
      !/^(gate|okx|binance):(live|testnet):[a-f0-9]{24}$/.test(proof.source) ||
      typeof proof.auditor !== "string" || !proof.auditor.trim() ||
      typeof proof.statementId !== "string" || !proof.statementId.trim() ||
      (proof.version === 1 && (!Array.isArray(proof.rows) || !proof.rows.length))) throw new Error("Invalid statement evidence");
  const tx = await db.transaction("write");
  try {
    const manifestHash = digest(manifest);
    const priorHalt = proof.version === 2 ? await applyApproval(tx, proof, manifestHash) : undefined;
    // Execution approvals never depend on the presence or readability of equity history.
    const { ledger, owner, rows } = proof.version === 1 ? await previewHistory(tx)
      : { ledger: proof.ledger as string, owner: proof.owner as string, rows: [] };
    if (proof.ledger !== ledger || proof.owner !== owner) throw new Error("Wrong ledger or execution owner");
    const selected = proof.version === 1 ? proof.rows : [];
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const item of selected) {
      const row = byId.get(item.id);
      if (!row || row.digest !== item.digest || item.total !== row.total || item.timestamp !== row.timestamp)
        throw new Error("Stale or duplicate history row");
      byId.delete(item.id);
      const result = await tx.execute({ sql: `UPDATE account_history SET environment=? WHERE id=? AND ${unresolvedHistory}`,
        args: [proof.source, item.id] });
      if (result.rowsAffected !== 1) throw new Error("History reconciliation conflict");
    }
    const fingerprint = digest(key.export({format: "der", type: "spki"}));
    const audit = { priorHalt, fingerprint, manifest: manifest.toString("base64"), signature: signature.toString("base64") };
    await tx.execute({sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: ["account_history:audit:" + manifestHash, JSON.stringify(audit), new Date().toISOString()]});
    if (!await checkExecutionOwner(tx, owner) && proof.version === 2) throw new Error("Execution owner missing");
    await tx.commit();
    return { ledger, owner, source: proof.source, action: proof.version === 2 ? proof.action : "history", applied: selected.length, remaining: proof.version === 1 ? byId.size : null };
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
    if (["preview","preflight","preview-owner","preview-halt"].includes(mode)) {
      const tx = await db.transaction("read");
      try {
        const view = mode === "preview" ? await previewHistory(tx) : mode === "preflight"
          ? await executionSnapshot(tx) : await previewApproval(tx, mode === "preview-owner" ? "owner" : "halt");
        console.log(JSON.stringify(view, null, 2));
      } finally { tx.close(); }
    }
    else if (mode === "apply" && manifest && signature && statement)
      console.log(JSON.stringify(await applyHistoryEvidence(db, readFileSync(manifest), readFileSync(signature), readFileSync(statement))));
    else throw new Error("Expected preflight, preview, preview-owner, preview-halt or apply <manifest.json> <signature.bin> <statement>");
  } finally { db.close(); }
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
