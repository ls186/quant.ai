import type { Client, Row } from "@libsql/client";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip, gunzipSync } from "node:zlib";
import { setImmediate } from "node:timers/promises";
import type { PortfolioSnapshot } from "../portfolio/snapshot";

const compress = promisify(gzip);
const maxBytes = 2 * 1024 * 1024;
const hash = (value:Buffer) => createHash("sha256").update(value).digest("hex");
const format = "gzip-v1";
export const archiveSchema = `
  CREATE TABLE IF NOT EXISTS ai_portfolio_snapshot_archive (
    cycle_id TEXT PRIMARY KEY, environment TEXT NOT NULL, archived_at INTEGER NOT NULL,
    raw_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, payload BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS portfolio_archive_age ON ai_portfolio_cycles(as_of,id);
  CREATE INDEX IF NOT EXISTS portfolio_archive_reservation ON account_risk_reservations(cycle_id);
  CREATE INDEX IF NOT EXISTS portfolio_archive_thesis ON ai_position_theses(cycle_id);
`;

// Only terminal observations. Preserve the exact online snapshot for any order,
// position change, reservation, interrupted review or ambiguous action.
const eligible = `
  c.status IN ('reviewed','shadow','expired','rejected')
  AND c.as_of>0 AND c.as_of < ? AND c.updated>0 AND c.updated < ? AND c.expires < ?
  AND NOT EXISTS (SELECT 1 FROM account_risk_reservations r WHERE r.cycle_id=c.id)
  AND NOT EXISTS (SELECT 1 FROM ai_position_theses h WHERE h.cycle_id=c.id)
  AND NOT EXISTS (SELECT 1 FROM ai_portfolio_actions a WHERE a.cycle_id=c.id
    AND (a.intent_id IS NOT NULL OR a.receipt IS NOT NULL OR
      (a.status NOT IN ('shadow','validated') AND
       NOT (a.action='select' AND a.status IN ('rejected','expired') AND c.status IN ('rejected','expired')) AND
       NOT (a.status='reviewed' AND a.action IN ('hold','keep','wait','reject')))))
`;

function decode(row:Row, id:string, environment:string, checksum:string) {
    const payload=row.payload instanceof ArrayBuffer ? new Uint8Array(row.payload) : row.payload;
    if (row.cycle_id!==id || row.environment!==environment || row.sha256!==checksum ||
        !(payload instanceof Uint8Array) || Number(row.raw_bytes)>maxBytes) throw Error("portfolio_archive_identity");
    const bytes=gunzipSync(payload,{maxOutputLength:maxBytes});
    if (bytes.length!==Number(row.raw_bytes) || hash(bytes)!==checksum) throw Error("portfolio_archive_integrity");
    return bytes;
}

// A page of historical decisions requires at most one additional archive read.
export async function readSnapshots(db:Pick<Client,"execute">,rows:Row[]):Promise<PortfolioSnapshot[]> {
    const parsed=rows.map(r=>JSON.parse(String(r.snapshot)));
    const ids=rows.filter((_,i)=>parsed[i]?.archive).map(r=>r.id);
    if (!ids.length) return parsed;
    const found=await db.execute({sql:`SELECT * FROM ai_portfolio_snapshot_archive
        WHERE cycle_id IN (SELECT value FROM json_each(?))`,args:[JSON.stringify(ids)]});
    const archives=new Map(found.rows.map(r=>[r.cycle_id,r]));
    for (let i=0;i<rows.length;i++) {
        const row=rows[i], marker=parsed[i]?.archive;
        if (!marker) continue;
        const archived=archives.get(row.id);
        if (!archived || marker.format!==format) throw Error("portfolio_archive_missing");
        const bytes=decode(archived,String(row.id),String(row.environment),marker.sha256);
        parsed[i]=JSON.parse(bytes.toString("utf8"));
        if (parsed[i].snapshotId!==row.id || parsed[i].environment!==row.environment)
            throw Error("portfolio_archive_mismatch");
    }
    return parsed;
}

function summary(raw:Buffer,row:Row) {
    const s:PortfolioSnapshot=JSON.parse(raw.toString("utf8"));
    const {snapshotId,...original}=s;
    if (s.version!==1 || snapshotId!==row.id || s.environment!==row.environment ||
        s.cycle!==row.cycle || s.asOf!==row.as_of || hash(Buffer.from(JSON.stringify(original)))!==snapshotId)
        throw Error("portfolio_snapshot_mismatch");
    const sha256=hash(raw);
    const text=JSON.stringify({
        archive:{format,sha256},snapshotId,environment:s.environment,cycle:s.cycle,asOf:s.asOf,
        allowed:s.allowed,account:{equity:s.account.equity,held:s.account.held,reserved:s.account.reserved},
        signalBatch:s.signalBatch && {signals:s.signalBatch.signals.map(({symbol,signalId})=>({symbol,signalId}))},
        candidates:s.candidates.map(({id,quote})=>({id,quote:{symbol:quote.symbol,side:quote.side}})),
    });
    return {text,sha256};
}

type ArchiveDb=Pick<Client,"execute"> & Partial<Pick<Client,"transaction">>;
const cursors=new WeakMap<object,{time:number;id:string;days:number}>();
export async function archiveSnapshots(db:ArchiveDb,options:{
    days:number; now:number; limit:number; dry?:boolean; signal?:AbortSignal;
}) {
    const result={archived:0,matched:0,savedBytes:0,skipped:0,failed:0};
    const {days,now,limit,signal}=options;
    if (!Number.isSafeInteger(days)||days<0||days>3650||!Number.isSafeInteger(now)||now<=0||
        !Number.isSafeInteger(limit)||limit<1||limit>5000) throw Error("invalid_archive_settings");
    if (!days || signal?.aborted) return result;
    const tables=new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>r.name));
    if (!tables.has("ai_portfolio_cycles")) return result;
    for (const t of ["ai_portfolio_actions","account_risk_reservations","ai_position_theses"])
        if (!tables.has(t)) throw Error("portfolio_archive_incomplete_schema");
    const cutoff=now-days*86400000;
    const dry=options.dry!==false;
    const hasArchive=tables.has("ai_portfolio_snapshot_archive");
    const unarchived=hasArchive ? "AND NOT EXISTS (SELECT 1 FROM ai_portfolio_snapshot_archive x WHERE x.cycle_id=c.id)" : "";
    if (dry) {
        result.matched=Number((await db.execute({sql:`SELECT count(*) n FROM ai_portfolio_cycles c
            WHERE ${eligible} ${unarchived}`,args:[cutoff,cutoff,now]})).rows[0].n);
        return result;
    }
    if (!db.transaction || !hasArchive) throw Error("portfolio_archive_not_prepared");
    const previous=cursors.get(db);
    const cursor=previous?.days===days ? previous : undefined;
    const rows=(await db.execute({sql:`SELECT c.id,c.as_of FROM ai_portfolio_cycles c
        WHERE ${eligible} ${unarchived} AND (c.as_of,c.id)>(?,?) ORDER BY c.as_of,c.id LIMIT ?`,
        args:[cutoff,cutoff,now,cursor?.time??0,cursor?.id??"",limit]})).rows;
    result.matched=rows.length;
    for (const key of rows) {
        if (signal?.aborted) break;
        try {
            const row=(await db.execute({sql:`SELECT id,environment,cycle,as_of,snapshot FROM ai_portfolio_cycles
                WHERE id=? AND length(CAST(snapshot AS BLOB))<=?`,args:[key.id,maxBytes]})).rows[0];
            if (!row) {result.skipped++;continue;}
            const raw=Buffer.from(String(row.snapshot));
            const {text,sha256}=summary(raw,row);
            const payload=await compress(raw);
            const saved=raw.length-payload.length-Buffer.byteLength(text)-256;
            if (saved<=0) {result.skipped++;continue;}
            if (signal?.aborted) break;
            const tx=await db.transaction("write");
            try {
                await tx.execute({sql:`INSERT INTO ai_portfolio_snapshot_archive
                    (cycle_id,environment,archived_at,raw_bytes,sha256,payload) VALUES(?,?,?,?,?,?)`,
                    args:[row.id,row.environment,now,raw.length,sha256,payload]});
                const stored=(await tx.execute({sql:"SELECT * FROM ai_portfolio_snapshot_archive WHERE cycle_id=?",args:[row.id]})).rows[0];
                if (!stored || !decode(stored,String(row.id),String(row.environment),sha256).equals(raw))
                    throw Error("portfolio_archive_readback");
                const changed=await tx.execute({sql:`UPDATE ai_portfolio_cycles AS c SET snapshot=?
                    WHERE c.id=? AND c.environment=? AND c.snapshot=? AND ${eligible}`,
                    args:[text,row.id,row.environment,row.snapshot,cutoff,cutoff,now]});
                if (changed.rowsAffected!==1 || signal?.aborted) throw Error("portfolio_archive_changed");
                if (tables.has("ai_portfolio_execution_steps"))
                    await tx.execute({sql:"DELETE FROM ai_portfolio_execution_steps WHERE cycle_id=?",args:[row.id]});
                await tx.commit();
                result.archived++;
                result.savedBytes+=saved;
            } catch (error) {
                await tx.rollback();
                throw error;
            } finally {tx.close();}
        } catch {result.failed++;}
        finally {cursors.set(db,{days,time:Number(key.as_of),id:String(key.id)});}
        await setImmediate();
    }
    if (rows.length<limit) cursors.delete(db);
    return result;
}
