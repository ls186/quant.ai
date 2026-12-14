// Isolated, testnet-only observer. No trading credentials, live ledger writes or dispatch loop.
import {DatabaseSync} from 'node:sqlite';
import {resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';

const [input,output,mode='--report']=process.argv.slice(2);
assert(input && output && resolve(input)!==resolve(output) && ['--report','--once','--observe'].includes(mode));
const live=new DatabaseSync(input,{readOnly:true,timeout:3000});
const log=new DatabaseSync(output,{readOnly:mode==='--report',timeout:3000});
if(mode!=='--report') log.exec(`
CREATE TABLE IF NOT EXISTS sample(id INTEGER PRIMARY KEY,at INTEGER,symbol TEXT,grade TEXT,data TEXT,cost REAL);
CREATE TABLE IF NOT EXISTS outcome(id INTEGER,horizon INTEGER,gross REAL,net REAL,adverse REAL,favorable REAL,PRIMARY KEY(id,horizon));
CREATE TABLE IF NOT EXISTS run(start INTEGER PRIMARY KEY,end INTEGER,epoch TEXT,equity REAL,lastCall INTEGER,heartbeat INTEGER);
CREATE TABLE IF NOT EXISTS batch(at INTEGER PRIMARY KEY,ids TEXT,status TEXT,report TEXT);
CREATE TABLE IF NOT EXISTS reviewed(id INTEGER PRIMARY KEY,batch INTEGER);
`);
function report(){
    const run=log.prepare('SELECT start,end,heartbeat FROM run ORDER BY start DESC LIMIT 1').get();
    const baseline=run ? live.prepare(`SELECT count(*) cycles,count(model) calls,
        coalesce(sum(status='settled'),0) entries FROM ai_portfolio_cycles WHERE as_of BETWEEN ? AND ?
        AND epoch=? AND mode='execute' AND json_type(snapshot,'$.signalBatch')='object'`)
        .get(run.start,run.end,log.prepare('SELECT epoch FROM run WHERE start=?').get(run.start).epoch):null;
    const period="CASE WHEN sample.at < ? THEN 'warmup' ELSE 'study' END";
    const cutoff=run?.start ?? Number.MAX_SAFE_INTEGER;
    const outcomes=log.prepare(`SELECT ${period} period,grade,horizon,count(*) n,round(avg(net),4) meanNetPct,
        round(avg(net>0)*100,1) positivePct,round(min(adverse),4) worstAdversePct
        FROM outcome JOIN sample USING(id) GROUP BY period,grade,horizon ORDER BY period,grade,horizon`).all(cutoff);
    const batches=log.prepare('SELECT status,count(*) n FROM batch GROUP BY status').all();
    const choices=log.prepare(`SELECT json_extract(c.value,'$.action') action,count(*) n FROM batch b,
        json_each(b.report,'$.choices') c GROUP BY 1`).all();
    const samples=log.prepare(`SELECT ${period} period,grade,count(*) n FROM sample GROUP BY period,grade`).all(cutoff);
    const reasons=log.prepare(`SELECT ${period} period,json_extract(data,'$.reason') reason,
        count(*) n FROM sample GROUP BY period,reason`).all(cutoff);
    console.log(JSON.stringify({run,baseline,samples,reasons,batches,choices,outcomes}));
}
if(mode==='--report'){report();process.exit(0)}
const get=k=>live.prepare("SELECT value FROM system_config WHERE key=?").get(k)?.value;
const profile=()=>JSON.parse(get("runtime:AI_PORTFOLIO"));
const config=profile();
assert(config.environment.startsWith('binance:testnet:') && config.policy.mode==='execute');
const initial=live.prepare(`SELECT json_extract(snapshot,'$.account.equity') equity,
    json_extract(snapshot,'$.allowed') allowed FROM ai_portfolio_cycles
    WHERE environment=? AND epoch=? AND mode='execute' ORDER BY as_of DESC LIMIT 1`).get(config.environment,config.epoch);
assert(initial?.equity>0);
const allowed=JSON.parse(initial.allowed);
assert(allowed.length>0 && allowed.length<=100 && allowed.every(x=>/^[A-Z0-9]+$/.test(x)));
const start=Date.now(),day=86400000;
if(mode==='--observe'){
    assert(process.env.AI_MODEL_NAME==='deepseek-flash' && process.env.OPENAI_API_KEY &&
        new URL(process.env.OPENAI_BASE_URL).origin==='https://api.deepseek.com');
    log.prepare('INSERT INTO run SELECT ?,?,?,?,0,? WHERE NOT EXISTS(SELECT 1 FROM run)')
        .run(start,start+day,config.epoch,initial.equity,start);
}
const run=log.prepare('SELECT * FROM run LIMIT 1').get();
assert(!run||run.epoch===config.epoch);
for(const k of Object.keys(process.env)) if(/^(BINANCE_|TRADING_|DOTENV_|TELEGRAM_)/i.test(k)) delete process.env[k];
Object.assign(process.env,{DATABASE_URL:':memory:',TRADING_MEMORY_DATABASE_URL:':memory:',EXCHANGE:'binance',
    BINANCE_USE_TESTNET:'true',BINANCE_USE_WEBSOCKET:'false',TRADING_LOOPS_ENABLED:'false',DOTENV_CONFIG_PATH:'__disabled__'});
const transport=globalThis.fetch;
globalThis.fetch=(url,init={})=>{
    const u=new URL(url.url??url),method=init.method??url.method??'GET';
    const publicRead=method==='GET'&&u.origin==='https://demo-fapi.binance.com'&&
        /^\/fapi\/v1\/(klines|exchangeInfo|depth|premiumIndex|openInterest|fundingRate|time)$/.test(u.pathname)&&!u.searchParams.has('signature');
    const model=mode==='--observe'&&method==='POST'&&u.origin==='https://api.deepseek.com'&&u.pathname.endsWith('/chat/completions');
    if(!publicRead&&!model) throw Error('study_transport_denied');
    return transport(url,{...init,redirect:'error'});
};
const {studySample,studyProtocol,studyOutcome,trialHorizons,trialBatch,reviewTrial}=await import('../src/portfolio/thresholdStudy.ts');
const {loadForwardOutcomeHistory}=await import('../src/services/forwardOutcomeHistory.ts');
const {BinanceClient}=await import('../src/services/binanceClient.ts');
const {readMarket}=await import('../src/portfolio/capture.ts');
const {completePortfolio}=await import('../src/portfolio/completion.ts');
const publicClient=new BinanceClient('','',true,false);
const insert=log.prepare('INSERT OR IGNORE INTO sample VALUES(?,?,?,?,?,?)');
function ingest(){
    const hasBridge=live.prepare("SELECT 1 FROM sqlite_master WHERE name='scanner_bridge_terminals'").get();
    const rows=live.prepare(`SELECT g.id,g.reference_at at,g.symbol,g.side,g.grade,g.score,g.signal_id,g.reference_price price,
        json_extract(g.protocol_json,'$.source.exchange') exchange,json_extract(g.protocol_json,'$.source.environment') network,
        json_extract(g.protocol_json,'$.source.market') market,json_extract(e.metadata_json,'$.filters') filters,
        json_extract(e.metadata_json,'$.thresholdEvidence.winProbability') win,json_extract(e.metadata_json,'$.thresholdEvidence.riskReward') rr,
        json_extract(e.metadata_json,'$.thresholdEvidence.uncertainty') uncertainty,json_extract(e.metadata_json,'$.regime') regime,
        CASE WHEN g.gate_id='signal_emit' THEN ${hasBridge ? `(SELECT min(t.reason_code) FROM scanner_bridge_terminals t
           WHERE t.signal_id=g.signal_id AND t.environment_id=? HAVING count(*)=1 AND min(outcome)='rejected')`:'NULL'}
           ELSE g.reason_code END reason
        FROM scanner_gate_shadow_outcomes g JOIN scanner_gate_events e ON e.id=g.gate_event_id
        WHERE g.gate_id IN ('min_grade_gate','forward_evaluation','signal_emit') AND g.grade IN ('S','A','B')
        AND e.side=g.side AND g.reference_at BETWEEN ? AND ? AND e.action!='degrade'
        AND NOT EXISTS(SELECT 1 FROM ai_portfolio_cycles c,json_each(c.snapshot,'$.signalBatch.signals') s
          WHERE c.as_of>=g.reference_at AND c.as_of<=g.reference_at+90000 AND json_extract(s.value,'$.signalId')=g.signal_id)
        ORDER BY g.id DESC LIMIT 1000`).all(...(hasBridge?[config.environment]:[]), (run?.start??start)-3600000,Math.min(run?.end??Infinity,Date.now()));
    for(const row of rows){
        const sample=studySample({...row,filters:JSON.parse(row.filters??'[]')});
        if(sample && allowed.includes(sample.signal.symbol))
            insert.run(sample.sourceId,row.at,sample.signal.symbol,row.grade,JSON.stringify(sample),config.policy.costBps);
    }
}
async function settle(){
    for(const h of trialHorizons){
        const due=log.prepare(`SELECT * FROM sample s WHERE at<=? AND NOT EXISTS(
            SELECT 1 FROM outcome o WHERE o.id=s.id AND horizon=?) ORDER BY at DESC LIMIT 24`).all(Date.now()-(h+1)*60000,h);
        for(const row of due) {
            const sample=JSON.parse(row.data);
            const candles=await loadForwardOutcomeHistory(studyProtocol(sample,h)).catch(()=>null);
            if(!candles) continue;
            const result=studyOutcome(sample,h,candles,Date.now(),row.cost);
            if(result) log.prepare('INSERT OR IGNORE INTO outcome VALUES(?,?,?,?,?,?)')
                .run(row.id,h,result.grossPct,result.netPct,result.adversePct,result.favorablePct);
        }
    }
}
function enabled(){
    return run && Date.now()<run.end && profile().epoch===run.epoch &&
        get('operation_mode')==='trading_loop' && get('runtime:TRADING_LOOPS_ENABLED')==='true' &&
        get('runtime:SCANNER_SIGNAL_PIPELINE_ENABLED')==='true' &&
        JSON.parse(get('runtime:UNIFIED_DECISION_DISPATCH')||'{}').enabled===true;
}
async function review(){
    if(!enabled())return;
    const at=Date.now();
    const recent=log.prepare(`SELECT data FROM sample WHERE at>=? AND grade IN ('A','S') AND id NOT IN(SELECT id FROM reviewed)`)
        .all(Math.max(run.start,at-90000)).map(r=>JSON.parse(r.data));
    const samples=trialBatch(recent,at);
    if(!samples.length)return;
    log.exec('BEGIN IMMEDIATE');
    try {
        if (!log.prepare('UPDATE run SET lastCall=? WHERE lastCall<=?').run(at,at-300000).changes){ log.exec('ROLLBACK');return; }
        log.prepare("INSERT INTO batch VALUES(?,?,'pending',NULL)").run(at,JSON.stringify(samples.map(s=>s.sourceId)));
        for(const s of samples)log.prepare('INSERT INTO reviewed VALUES(?,?)').run(s.sourceId,at);
        log.exec('COMMIT');
    } catch(e){log.exec('ROLLBACK');throw e}
    const markets=[],queue=[...new Set(['BTC','ETH',...allowed])];
    await Promise.all(Array.from({length:4},async()=>{
        while(queue.length) {
            const m=await readMarket(publicClient,queue.shift(),Date.now).catch(()=>null);
            if(m)markets.push(m);
        }
    }));
    const answer=await reviewTrial({samples,policy:config.policy,equity:run.equity,allowed,markets,now:Date.now,
        complete:async (prompt,expires)=>{
            assert(enabled() && expires>Date.now());
            return completePortfolio(prompt,expires);
        }}).catch(()=>null);
    log.prepare('UPDATE batch SET status=?,report=? WHERE at=?')
        .run(!answer?'failed':answer.model?'reviewed':'excluded',JSON.stringify(answer),at);
}
let nextSettle=0;
do {
    ingest();
    if(mode==='--observe') await review();
    if(Date.now()>=nextSettle){await settle();nextSettle=Date.now()+60000}
    if(mode==='--once')break;
    log.prepare('UPDATE run SET heartbeat=?').run(Date.now());
    if(Date.now()>run.end+65*60000 || profile().epoch!==run.epoch)break;
    await sleep(5000);
}while(true);
report();
process.exit(0);
