import type { Client, InValue } from "@libsql/client";
import { initQuantStorage, loadQuantConfig } from "../quant/storage";
import { quantSimulationSource } from "../quant/simulationExecution";
import { readPaperAccountConfig } from "../quant/paperAccountMonitor";
import { paperAccountHash } from "../quant/paperAccountValuation";
import type { PaperAccountRecord } from "../quant/paperAccountStore";
import type { PaperState } from "./paperTradingService";

export type PaperViewFilter = { engine?: string; strategy?: string; symbol?: string; page?: number; pageSize?: number; includeTrades?: boolean };
export const paperViewEngine = (value?: string) => value === "quant" || value === "scanner" ? value : "all";

// A read projection only. Execution, resets and risk checks must continue using their own ledgers.
const tradeView = `WITH quantities AS (
  SELECT p.*,COALESCE(f.original_quantity,p.quantity) AS original_quantity FROM quant_paper_positions p
  LEFT JOIN (SELECT position_id,MAX(original_quantity) original_quantity FROM quant_paper_exit_fills GROUP BY position_id) f ON f.position_id=p.id
), trades AS (
  SELECT 'scanner:'||id AS id,timestamp,symbol,strategy,side,type,price,amount_usdt AS amount,pnl,fee,
    COALESCE(pnl,-fee,0) AS cash_change,source,'scanner' AS engine,metadata_json,price_source,route FROM paper_trades
  UNION ALL
  SELECT 'quant:open:'||p.id,strftime('%Y-%m-%dT%H:%M:%fZ',p.opened_at/1000.0,'unixepoch'),p.symbol,p.strategy,p.side,'open',p.entry,
    p.entry*p.original_quantity,NULL,p.entry*p.original_quantity*p.fee_bps/10000,-p.entry*p.original_quantity*p.fee_bps/10000,
    COALESCE(json_extract(e.payload,'$.simulation.source'),'未知来源'),'quant','{}','模拟成交','quant'
    FROM quantities p LEFT JOIN quant_events e ON e.id=p.id
  UNION ALL
  SELECT 'quant:close:'||p.id||':'||f.revision,strftime('%Y-%m-%dT%H:%M:%fZ',f.observed_at/1000.0,'unixepoch'),p.symbol,p.strategy,p.side,'close',
    p.entry+(CASE p.side WHEN 'long' THEN 1 ELSE -1 END)*f.gross_pnl/f.quantity,
    (p.entry+(CASE p.side WHEN 'long' THEN 1 ELSE -1 END)*f.gross_pnl/f.quantity)*f.quantity,
    f.gross_pnl-f.entry_fee-f.exit_fee,f.entry_fee+f.exit_fee,f.gross_pnl-f.exit_fee,
    COALESCE(json_extract(e.payload,'$.simulation.source'),'未知来源'),'quant',json_object('reason',f.reason),'模拟成交','quant'
    FROM quant_paper_exit_fills f JOIN quantities p ON p.id=f.position_id LEFT JOIN quant_events e ON e.id=p.id
  UNION ALL
  SELECT 'quant:legacy-close:'||p.id,strftime('%Y-%m-%dT%H:%M:%fZ',p.closed_at/1000.0,'unixepoch'),p.symbol,p.strategy,p.side,'close',
    json_extract(x.payload,'$.exit'),json_extract(x.payload,'$.exit')*p.quantity,p.pnl,json_extract(x.payload,'$.fee'),
    p.pnl+p.entry*p.quantity*p.fee_bps/10000,COALESCE(json_extract(e.payload,'$.simulation.source'),'未知来源'),'quant','{}','模拟成交','quant'
    FROM quantities p LEFT JOIN quant_events e ON e.id=p.id LEFT JOIN quant_events x ON x.id='exit:'||p.id
    WHERE p.status='closed' AND NOT EXISTS(SELECT 1 FROM quant_paper_exit_fills f WHERE f.position_id=p.id)
  UNION ALL
  SELECT 'quant:funding:'||p.id||':'||f.timestamp||':'||f.rate_type,strftime('%Y-%m-%dT%H:%M:%fZ',f.timestamp/1000.0,'unixepoch'),
    p.symbol,p.strategy,p.side,'funding',NULL,NULL,f.amount,NULL,f.amount,
    COALESCE(json_extract(e.payload,'$.simulation.source'),'未知来源'),'quant','{}','资金费结算','quant'
    FROM quant_paper_funding_cash f JOIN quantities p ON p.id=f.position_id LEFT JOIN quant_events e ON e.id=p.id
)`;

export async function getUnifiedPaperTrades(db: Client, options: PaperViewFilter = {}) {
  await initQuantStorage(db);
  const page = Math.max(1, Math.floor(Number(options.page) || 1));
  const pageSize = Math.max(1, Math.min(100, Math.floor(Number(options.pageSize) || 20)));
  const engine = paperViewEngine(options.engine), clauses: string[] = [], args: InValue[] = [];
  if (engine !== "all") { clauses.push("engine=?"); args.push(engine); }
  if (options.strategy) { clauses.push("strategy=?"); args.push(options.strategy); }
  if (options.symbol) { clauses.push("UPPER(REPLACE(REPLACE(symbol,'_USDT',''),'USDT',''))=?"); args.push(options.symbol.toUpperCase().replace(/_?USDT$/, "")); }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const tx = await db.transaction("read");
  try {
    const total = Number((await tx.execute({sql:`${tradeView} SELECT COUNT(*) AS n FROM trades ${where}`,args})).rows[0].n);
    const rows = options.includeTrades === false ? [] : (await tx.execute({sql:`${tradeView} SELECT * FROM trades ${where} ORDER BY julianday(timestamp) DESC,id DESC LIMIT ? OFFSET ?`,args:[...args,pageSize,(page-1)*pageSize]})).rows;
    const trades = rows.map(r => {
      const parsed = JSON.parse(String(r.metadata_json || "{}"));
      const metadata = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      const legacyClose = r.engine === "scanner" && r.type === "close";
      const feeComplete = !String(r.id).startsWith("quant:legacy-close:") && (!legacyClose || (metadata.openFee != null && Number.isFinite(Number(metadata.openFee))));
      const cost = (key:string) => Number.isFinite(Number(metadata[key])) ? Number(metadata[key]) : 0;
      const pnl = r.pnl == null ? undefined : Number(r.pnl)-(legacyClose ? cost("openFee")+cost("fundingFee") : 0);
      return {id:String(r.id),timestamp:String(r.timestamp),symbol:String(r.symbol),strategy:String(r.strategy),
      side:String(r.side),type:String(r.type),price:r.price == null ? null : Number(r.price),amountUsdt:r.amount == null ? null : Number(r.amount),
      ...(pnl === undefined ? {} : {pnl}),...(r.fee == null ? {} : {fee:Number(r.fee)}),cashChange:Number(r.cash_change),feeComplete,
      source:String(r.source),engine:String(r.engine),route:String(r.route || ""),priceSource:String(r.price_source || ""),metadata};
    });
    return {trades,total,page,pageSize};
  } finally { await tx.rollback(); tx.close(); }
}

export async function buildUnifiedPaperState(db: Client, scanner: PaperState, engineInput?: string, now = Date.now()) {
  await initQuantStorage(db);
  const engine = paperViewEngine(engineInput), includeScanner = engine !== "quant";
  const tx = await db.transaction("read");
  try {
    const accounts: any[] = includeScanner ? scanner.strategies.map(s => ({...s,engine:"scanner",label:`扫描器 / ${s.name}`})) : [];
    const positions: any[] = includeScanner ? scanner.positions.map(p => ({...p,engine:"scanner"})) : [];
    let quantNet = 0, quantClose = 0, quantIncomplete = 0;
    if (engine !== "scanner") {
      const config = await loadQuantConfig(tx), accountConfig = await readPaperAccountConfig(tx);
      const rows = (await tx.execute(`SELECT p.*,e.payload,
        (SELECT COALESCE(SUM(amount),0) FROM quant_paper_funding_cash f WHERE f.position_id=p.id) AS funding,
        (SELECT COUNT(*) FROM quant_paper_exit_fills f WHERE f.position_id=p.id) AS fills
        FROM quant_paper_positions p LEFT JOIN quant_events e ON e.id=p.id ORDER BY p.id LIMIT 10001`)).rows;
      if (rows.length > 10000) throw new Error("影子历史超出总览读取上限，请归档后重试");
      const groups = new Map<string, typeof rows>();
      for (const row of rows) {
        const source = String(JSON.parse(String(row.payload || "{}")).simulation?.source || "未知来源");
        if (!groups.has(source)) groups.set(source,[]);
        groups.get(source)!.push(row);
      }
      // Seek each distinct source and its latest revision in the primary key.
      // GROUP BY still traverses every historical revision on a cold connection.
      const savedAccounts = (await tx.execute(`WITH RECURSIVE sources(source) AS (
        SELECT MIN(source) FROM quant_paper_account_observations
        UNION ALL
        SELECT (SELECT MIN(source) FROM quant_paper_account_observations WHERE source > sources.source)
        FROM sources WHERE source IS NOT NULL
      ) SELECT a.* FROM sources s JOIN quant_paper_account_observations a
        ON a.source=s.source AND a.revision=(SELECT MAX(revision) FROM quant_paper_account_observations WHERE source=s.source)
        WHERE s.source IS NOT NULL`)).rows;
      const records = new Map<string, PaperAccountRecord>();
      for (const row of savedAccounts) {
        const record: PaperAccountRecord = JSON.parse(String(row.payload)), {digest,...body} = record;
        const {digest: valuationDigest,...valuation} = record.valuation;
        if (paperAccountHash(body)!==digest || paperAccountHash(valuation)!==valuationDigest || record.source!==row.source || record.revision!==Number(row.revision) ||
          record.observedAt!==Number(row.observed_at) || valuation.source!==record.source || valuation.initialEquity!==record.initialEquity || valuation.observedAt!==record.observedAt)
          throw new Error("量化账户估值证据损坏");
        records.set(record.source,record);
        if (!groups.has(record.source)) groups.set(record.source,[]);
      }
      if (config.mode === "multi" && !groups.has(quantSimulationSource())) groups.set(quantSimulationSource(),[]);
      for (const [source, members] of groups) {
        const record = records.get(source), initial = record?.initialEquity ?? (source===quantSimulationSource() ? accountConfig.initialEquity : null);
        let realized = 0, funding = 0, remainingFee = 0, margin = 0, unrealized = 0, marksValid = true;
        for (const p of members) {
          realized += Number(p.pnl || 0); funding += Number(p.funding); quantClose += Number(p.fills) || (p.status === "closed" ? 1 : 0);
          if (p.status === "closed" && Number(p.fills)===0) quantIncomplete++;
          if (p.status !== "open") continue;
          remainingFee += Number(p.entry)*Number(p.quantity)*Number(p.fee_bps)/10000; margin += Number(p.margin);
          const marked = record?.valuation.positions.find(v => v.id===p.id && v.status==="open" && v.remaining===Number(p.quantity) && v.realizedPnl===Number(p.pnl || 0));
          const fresh = !!marked?.mark && now>=record!.observedAt && now-record!.observedAt<=120000 && record!.observedAt>=Number(p.opened_at);
          const gross = fresh ? Number(marked!.unrealizedGross) : null;
          if (gross === null) marksValid = false; else unrealized += gross;
          positions.push({id:`quant:${p.id}`,engine:"quant",symbol:String(p.symbol),strategy:String(p.strategy),side:String(p.side),
            entryPrice:Number(p.entry),currentPrice:fresh ? marked!.mark!.price : null,marginUsed:Number(p.margin),
            quantity:Number(p.quantity),leverage:Number(p.entry)*Number(p.quantity)/Number(p.margin),
            unrealizedPnl:gross,unrealizedPnlPct:gross===null ? null : gross/Number(p.margin),source,route:"quant",
            openedAt:new Date(Number(p.opened_at)).toISOString(),valuationMissing:!fresh});
        }
        const balance = initial === null ? null : initial+realized+funding-remainingFee;
        quantNet += realized+funding;
        accounts.push({name:`quant:${source}`,label:`多策略 / ${source}`,engine:"quant",initialBalance:initial,balance,
          equity:balance===null || !marksValid ? null : balance+unrealized,availableBalance:balance===null ? null : balance-margin,
          // Account rows use balance change (including outstanding entry fees), as scanner accounts do.
          unrealizedPnl:marksValid ? unrealized : null,realizedPnl:realized+funding-remainingFee,marginUsed:margin,
          valuationMissing:!marksValid || initial===null,opened:members.length,
          trades:members.length+members.reduce((n,p)=>n+(Number(p.fills) || (p.status==="closed" ? 1 : 0)),0)});
      }
    }
    const sum = (key:string) => accounts.some(a=>a[key]==null) ? null : accounts.reduce((n,a)=>n+Number(a[key]),0);
    const balance = sum("balance"), initialBalance = sum("initialBalance"), equity = sum("equity");
    const closeTrades = (includeScanner ? scanner.performance.closeTrades : 0)+quantClose;
    const complete = (includeScanner ? scanner.performance.completeFeeTrades : 0)+quantClose-quantIncomplete;
    const netPnl = (includeScanner ? scanner.performance.netPnl : 0)+quantNet;
    return {enabled:scanner.enabled,engine,balance,initialBalance,equity,availableBalance:sum("availableBalance"),marginUsed:sum("marginUsed"),
      unrealizedPnl:sum("unrealizedPnl"),strategies:accounts,positions:positions.sort((a,b)=>b.openedAt.localeCompare(a.openedAt)),
      scannerInitialBalance:scanner.strategies[0]?.initialBalance ?? 1000,valuationMissing:equity===null,
      performance:{netPnl,closeTrades,feeCompletenessRate:closeTrades ? complete/closeTrades : 1,reconciliation:{
        available:balance!==null && initialBalance!==null && positions.length===0 && complete===closeTrades,
        difference:balance===null || initialBalance===null ? null : balance-initialBalance-netPnl}},
      sourceBreakdownItems:[...(includeScanner ? scanner.sourceBreakdownItems || [] : []),
        ...accounts.filter(a=>a.engine==="quant").map(a=>({key:a.name,label:a.label,count:a.opened}))],
      closedLoopScope:"扫描器 + 多策略最终候选",updatedAt:new Date(now).toISOString()};
  } finally { await tx.rollback(); tx.close(); }
}
