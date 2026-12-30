import { recordGradeStudy } from "./gradeStudy";
import { recordConflict } from "./conflictStudy";
import type { Client } from '@libsql/client';
import type { ScannerGateEvent } from '../types/decision';
import { createClient } from '../../database/runtimeClient';
import { getRuntimeNumber, getRuntimeString } from '../../utils/runtimeConfig';
import { createLogger } from '../../utils/loggerUtils';
import { freezeForwardOutcome, settleForwardOutcome, type ForwardOutcomeProtocol } from './forwardOutcomeProtocol';
import { loadForwardOutcomeHistory, loadForwardRetestFunding, loadForwardStructureHistory } from '../../services/forwardOutcomeHistory';
import { GATE_SHADOW_SCHEMA } from './gateShadowSchema';
import { cycleInitialExit } from './positionCycleOpenPlan';
import { freezeScannerRrRetest, replayScannerRrRetest } from './scannerRrRetest';

const logger = createLogger({name:'gate-shadow', level:'info'});
const db = createClient({url:process.env.DATABASE_URL || 'file:./.voltagent/trading.db'});
let ready: Promise<unknown> | undefined;
let running = false;
let lastPrune = 0;
const ensure = () => ready ??= db.executeMultiple(GATE_SHADOW_SCHEMA).catch(e => {ready=undefined; throw e;});

/** Called only after the parent event has been committed. Sampling is atomic and survives restart. */
export async function recordGateShadow(event: ScannerGateEvent, eventId: number, client: Pick<Client,'execute'|'executeMultiple'> = db) {
  try {
    const passed = event.gateId==="aggregation_terminal" ? event.metadata?.gradePass as any : undefined;
    const capture = passed ?? event.metadata?.gateShadow as any;
    if (!capture) return;
    const exchange = (process.env.EXCHANGE || 'gate').toUpperCase();
    const testnet = process.env[`${exchange}_USE_TESTNET`] === 'true';
    const enabled = await getRuntimeString('SCANNER_GATE_SHADOW_ENABLED', process.env.SCANNER_GATE_SHADOW_ENABLED ?? 'auto');
    if (!(enabled === 'auto' ? testnet : enabled === 'true')) return;
    const retest = capture.rules?.scannerRrRetest;
    if (retest && (!testnet || !event.signalId || !event.side)) return;
    const horizonMinutes = retest ? freezeScannerRrRetest(retest).horizonMinutes : 30;
    if (client === db) await ensure(); else await client.executeMultiple(GATE_SHADOW_SCHEMA);
    const configuredCooldown = Math.max(0, await getRuntimeNumber('SCANNER_GATE_SHADOW_SAMPLE_COOLDOWN_MS', Number(process.env.SCANNER_GATE_SHADOW_SAMPLE_COOLDOWN_MS ?? 300000)));
    const cooldown = retest ? Math.max(configuredCooldown, horizonMinutes * 60000) : configuredCooldown;
    const at = Number(capture.observedAt);
    if (!Number.isSafeInteger(at) || at <= 0) throw new Error('invalid_reference_time');
    if (client === db && Date.now()-lastPrune>600000) {
      lastPrune=Date.now();
      const rows=Math.max(1000,Math.min(200000,await getRuntimeNumber('SCANNER_GATE_SHADOW_RETENTION_ROWS',Number(process.env.SCANNER_GATE_SHADOW_RETENTION_ROWS)||50000)));
      // Never discard unresolved evidence just to meet the retention target.
      await db.execute({sql:`DELETE FROM scanner_gate_shadow_outcomes WHERE outcome_status!='pending' AND id NOT IN
        (SELECT id FROM scanner_gate_shadow_outcomes ORDER BY id DESC LIMIT ?)`,args:[Math.floor(rows)]});
    }
    if (event.reasonCode==="opposing_direction_evidence" && capture.rules?.structureEntry?.conflict &&
        capture.rules.structureEntry.indicatorsReady) {
      await recordConflict(client,event,eventId,configuredCooldown);
      return;
    }
    if (passed) {
      await recordGradeStudy(client,{...event,score:passed.score,effectiveGrade:passed.grade,
        metadata:{gateShadow:passed,minGrade:passed.minGrade}},eventId,configuredCooldown,true);
      return;
    }
    if (event.reasonCode==="below_aggregator_min_grade" && await recordGradeStudy(client,event,eventId,configuredCooldown)) return;
    // An unconfirmed structure only has a directional outcome if a side was observed.
    if (event.reasonCode==="structure_unconfirmed" && event.side!=="long" && event.side!=="short") return;
    const sides = event.side ? [event.side] : ['long','short'] as const;
    for (const side of sides) {
      let protocol: ForwardOutcomeProtocol | undefined, failure = '';
      try {
        if (retest && capture.source?.exchange !== 'binance' &&
            !(capture.source?.exchange === 'okx' && capture.source?.environment === 'live'))
          throw new Error('unsupported_retest_history_source');
        protocol = freezeForwardOutcome({symbol:event.symbol, source:capture.source, observedAt:at,
          entryPrice:Number(capture.price), direction:side, horizonMinutes});
      }
      catch (error) { failure=String(error); }
      await client.execute({sql:`INSERT INTO scanner_gate_shadow_outcomes
        (gate_event_id,signal_id,symbol,side,score,grade,gate_id,reason_code,shadow_rules_json,reference_price,reference_at,horizon_ms,protocol_json,outcome_status,outcome_evidence,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS
        (SELECT 1 FROM scanner_gate_shadow_outcomes WHERE symbol=? AND gate_id=? AND side=?
          AND (?=0 OR grade IS ?) AND (reference_at>=? OR (?=1 AND signal_id=?)))`,
        args:[eventId,event.signalId??null,event.symbol,side,event.score??null,event.effectiveGrade??null,event.gateId,event.reasonCode,
          JSON.stringify(capture.rules??{}),Number.isFinite(capture.price)?capture.price:null,at,horizonMinutes*60000,protocol?JSON.stringify(protocol):null,
          protocol?'pending':'unavailable',failure||null,new Date().toISOString(),event.symbol,event.gateId,side,
          event.reasonCode==='below_aggregator_min_grade' && !retest ? 1 : 0,event.effectiveGrade??null,at-cooldown,retest?1:0,event.signalId??null]});
    }
  } catch(error) { logger.warn(`影子记录失败: ${String(error)}`); }
}

/** One bounded worker; network history cannot block the scanner or overlap subsequent batches. */
export async function resolveGateShadowOutcomes(limit=20) {
  if(running) return;
  running=true;
  try {
    await ensure();
    const now=Date.now();
    // Retests wait an extra five minutes for settled funding to become visible.
    const rows=await db.execute({sql:`SELECT * FROM scanner_gate_shadow_outcomes WHERE outcome_status='pending'
      AND reference_at+horizon_ms+CASE WHEN gate_id IN ('scanner_rr_retest_short_cycle','scanner_rr_retest_medium_1h') THEN 360000 ELSE 60000 END<=?
      AND checked_at<? ORDER BY checked_at,reference_at LIMIT ?`,args:[now,now-60000,Math.max(1,Math.min(100,limit))]});
    for(const row of rows.rows) {
      let status='pending', evidence:unknown, ret:number|null=null,mfe:number|null=null,mae:number|null=null;
      try {
        const protocol=JSON.parse(String(row.protocol_json)) as ForwardOutcomeProtocol;
        const candles=await loadForwardOutcomeHistory(protocol);
        const result=settleForwardOutcome(protocol,{source:protocol.source,symbol:protocol.symbol,candles,now:Date.now()});
        const rules = JSON.parse(String(row.shadow_rules_json || '{}'));
        const retest = rules.scannerRrRetest;
        if (result.status === 'resolved' && retest) {
          const capturedAt = rules.capturedAt;
          if (!Number.isSafeInteger(capturedAt) || capturedAt < protocol.observedAt || capturedAt - protocol.observedAt > 60000)
            throw new Error('invalid_retest_signal_time');
          const structure = retest.cohort === 'medium_1h' ? cycleInitialExit({
            side: protocol.direction, price: protocol.entryPrice, now: protocol.observedAt,
            ...await loadForwardStructureHistory(protocol),
          }) : undefined;
          const replay = replayScannerRrRetest(retest, protocol, candles, Date.now(), structure);
          status = replay.status === 'resolved' ? 'resolved' : 'unavailable';
          let funding;
          if (replay.status === 'resolved') {
            const entries = [replay.base, replay.stress].filter(arm => arm.status === 'entered');
            if (entries.length) {
              const start = Math.min(...entries.map(arm => arm.entryAt));
              const end = protocol.targetAt;
              const rates = await loadForwardRetestFunding(protocol, start, end);
              funding = { status: rates.length ? 'settlement_crossed' : 'verified_no_settlement', start, end, rates };
            } else funding = { status: 'no_entry' };
            if (funding.status !== 'settlement_crossed') ret = replay.base.status === 'entered' ? replay.base.netReturnPct : 0;
          }
          evidence = { ...result, candles, scannerRrRetest: { ...replay, funding } };
        } else {
          evidence = { ...result, candles };
          if(result.status==='resolved') {status='resolved';ret=result.directionReturnPct;mfe=result.mfePct;mae=result.maePct;}
          else if(result.status==='invalid') status='unavailable';
        }
      } catch(error) {evidence={reason:String(error)};}
      if(status==='pending' && now-Number(row.reference_at)>86400000) status='unavailable';
      await db.execute({sql:`UPDATE scanner_gate_shadow_outcomes SET outcome_status=?,outcome_return_pct=?,outcome_mfe_pct=?,outcome_mae_pct=?,
        outcome_evidence=?,checked_at=?,resolved_at=? WHERE id=? AND outcome_status='pending'`,args:[status,ret,mfe,mae,JSON.stringify(evidence),now,status==='pending'?null:new Date().toISOString(),row.id]});
    }
  } catch(error) {logger.warn(`影子结算失败: ${String(error)}`);}
  finally {running=false;}
}
