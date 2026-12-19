import {AsyncLocalStorage} from 'node:async_hooks';
import {probeExecutionQuote} from './executionQuoteProbe';
import {captureReadProvenance} from './readProvenance';
import {executionClockEvidence} from './executionClockEvidence';
import {resolve} from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {createDiagnosticWriter} from '../utils/boundedDiagnosticWriter';
import {createLogger} from '../utils/loggerUtils';
import {fillLiquidityEvidence, type ExecutionFill} from './executionFills';
import {runtimeMonitoring, quoteAgeEvidence, type GuardQuote} from './runtimeMonitoring';

const logger = createLogger({name: 'execution-cost-evidence', level: 'info'});
type ObservedClient = {
  getOrderBook: (...args: any[]) => Promise<any>;
  getContractInfo: (...args: any[]) => Promise<any>;
  getExecutionFills: (...args: any[]) => Promise<ExecutionFill[]>;
  placeOrder: (params: any) => Promise<any>;
  getFeeRates?: (...args: any[]) => Promise<any>;
  getFundingRate?: (...args: any[]) => Promise<any>;
  getFundingRateHistory?: (...args: any[]) => Promise<any>;
  getFundingPayments?: (...args: any[]) => Promise<any>;
};
export type CostEvidence = Record<string, any>;
export type CostLifecycle = 'open'|'add'|'close'|'rollback';
type CostContext = {lifecycle: CostLifecycle; intentId?: string; emergency?: boolean; guardQuote?: GuardQuote;
  linkage?:{candidateId?:string;evaluationId?:string;aiDecisionId?:string;positionUid?:string;parentIntentId?:string}};
const lifecycleContext = new AsyncLocalStorage<CostContext>();
export function withExecutionCostContext<T>(context: CostContext, run: () => Promise<T>): Promise<T> {
  return lifecycleContext.run(context, run);
}
export function executionCostEmergency() {return lifecycleContext.getStore()?.emergency === true;}
const installed = new WeakSet<object>();
let lastWarning = -Infinity;
/** Bounded non-waiting queue shared by production and offline backpressure tests. */
export function createCostEvidenceQueue(write: (event: CostEvidence) => Promise<void>, capacity = 256,
  onError: () => void = () => {}) {
  let pending = 0, dropped = 0, failed = 0;
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue(event: CostEvidence) {
      if (pending >= capacity) {dropped++;return false;}
      // Freeze evidence at observation time, before asynchronous persistence.
      const captured = structuredClone(event);
      pending++;
      tail = tail.then(() => write(captured)).catch(() => {failed++;try {onError();} catch { /* diagnostic only */ }})
        .finally(() => {pending--;});
      return true;
    },
    stats: () => ({pending, dropped, failed, capacity}),
    flush: async () => {await tail;},
  };
}
export function shouldPersistCostEvidence(event: CostEvidence, hasActiveLifecycle: boolean): boolean {
  if (event.kind === 'orderbook' || event.kind === 'instrument') return hasActiveLifecycle;
  return true;
}

let diagnosticWriterPath = '';
let diagnosticWriter: ReturnType<typeof createDiagnosticWriter> | undefined;
function getCostEvidenceWriter() {
  const targetPath = resolve(process.env.EXECUTION_COST_EVIDENCE_PATH || 'logs/execution-cost-evidence.jsonl');
  if (!diagnosticWriter || diagnosticWriterPath !== targetPath) {
    diagnosticWriterPath = targetPath;
    diagnosticWriter = createDiagnosticWriter(targetPath, {
      capacity: 256,
      maxBytes: 16 * 1024 * 1024,
      backups: 3,
      onError: () => {
        if (Date.now()-lastWarning>=60000) {lastWarning=Date.now();logger.warn('成本证据异步写入失败；不阻塞交易');}
      },
    });
  }
  return diagnosticWriter;
}
function writeEvidence(event: CostEvidence) {
  if (
    process.env.EXECUTION_COST_EVIDENCE_INCLUDE_PASSIVE_QUOTES !== 'true' &&
    !shouldPersistCostEvidence(event, Boolean(lifecycleContext.getStore()))
  ) {
    return;
  }
  if (!getCostEvidenceWriter().enqueue(event)) throw new Error('Cost evidence queue full');
}
export async function flushExecutionCostEvidence() {await diagnosticWriter?.flush();}
const preparationObservers = new WeakMap<object, (contract: string, context: {lifecycle:'add'|'close';emergency?:boolean}) => void>();
/** Begin evidence-only work alongside existing preparation; never await and never gate a trade. */
export function prepareExecutionCostQuote(client: object, contract: string, context: {lifecycle:'add'|'close';emergency?:boolean}) {
  try {preparationObservers.get(client)?.(contract, context);} catch { /* diagnostic failure cannot block preparation */ }
}
export function gateBookTimestamp(value: unknown): number|null {
  const n = Number(value);
  // Preserve raw field too; accept only unambiguous modern Unix seconds/milliseconds.
  if (n >= 946684800 && n < 4102444800) return Math.round(n * 1000);
  if (n >= 946684800000 && n < 4102444800000) return n;
  return null;
}
const positive = (value: unknown) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
function bookLevels(rows:unknown) {
  try {return Array.isArray(rows)?rows.slice(0,20).map(r=>({p:positive(r?.p),s:positive(r?.s)})):[];}
  catch {return [];} // Malformed depth evidence must not reject an otherwise returned adapter read.
}

/** Observer with bounded optional public quote reads; never waits or changes order parameters/accounting.
 * Normal book/metadata calls populate per-client caches. Missing/stale evidence is retained as such.
 * Injection of sink/clock allows fully offline verification without production log writes.
 */
export function installExecutionCostObserver(client: ObservedClient,
  identity: {exchange: 'binance'|'okx'|'gate'; testnet: boolean; apiKey: string},
  sink: (event: CostEvidence) => void = writeEvidence, now = Date.now, probe = probeExecutionQuote) {
  if (installed.has(client)) return;
  installed.add(client);
  const {exchange, testnet} = identity;
  // Constructor identity, not mutable runtime configuration. Fingerprint never exposes API keys.
  const account = identity.apiKey ? createHash('sha256').update(`${exchange}:${identity.apiKey}`).digest('hex').slice(0,24) : 'unconfigured';
  const environment = `${exchange}:${testnet ? 'testnet' : 'live'}:${account}`;
  const emit = (event: CostEvidence) => {
    const captured = {version: 1, environment, exchange, network: testnet ? 'testnet' : 'live',
      executionEnvironment: {id:environment, exchange, network:testnet?'testnet':'live'}, observedAt: now(), ...event};
    try {runtimeMonitoring.recordQuote(captured);} catch { /* Passive monitoring only. */ }
    try { sink(captured); }
    catch { if (now() - lastWarning >= 60000) { lastWarning = now(); logger.warn('成本证据写入失败；交易流程继续，离线审计将缺少证据'); } }
  };
  const books = new Map<string, CostEvidence>(), metadata = new Map<string, CostEvidence>();
  // Separate from the scanner/reference quote: never changes an execution guard or trading input.
  const executionBooks=new Map<string,CostEvidence>();
  let executionProbePending=false,lastExecutionProbeAt=-Infinity;
  const prepareExecutionBook=(contract:string,emergency:boolean)=>{
    if(exchange!=='okx'||!testnet||emergency||executionProbePending||now()-lastExecutionProbeAt<1000)return;
    executionProbePending=true;lastExecutionProbeAt=now();
    const requestedAt=now(),bookEvidenceId=randomUUID();
    void Promise.resolve().then(()=>probe(identity,contract,true)).then(value=>{
      const receivedAt=now();
      if(!value||value.marketNetwork!=='testnet'||value.exchangeTimestamp>receivedAt||receivedAt-value.exchangeTimestamp>5000){
        emit({kind:'execution_orderbook_unavailable',contract,reason:!value?'unavailable':'different_source_or_stale'});return;
      }
      const quote={...value,requestedAt,receivedAt,bookEvidenceId};executionBooks.set(contract,quote);
      emit({kind:'execution_orderbook',contract,quote});
    }).catch(()=>emit({kind:'execution_orderbook_unavailable',contract})).finally(()=>{executionProbePending=false;});
  };
  const book = client.getOrderBook.bind(client), info = client.getContractInfo.bind(client);
  client.getOrderBook = async (...args) => {
    prepareExecutionBook(args[0],executionCostEmergency());
    const requestedAt = now(), {value:result,provenance} = await captureReadProvenance(()=>book(...args)), receivedAt = now();
    books.set(args[0], {bookEvidenceId:randomUUID(), provenance, requestedAt, receivedAt, bid: positive(result?.bids?.[0]?.p), ask: positive(result?.asks?.[0]?.p),
      exchangeTimestamp: exchange === 'gate' ? gateBookTimestamp(result?.update) : positive(result?.exchangeTimestamp),
      exchangeTimestampRaw: exchange === 'gate' ? result?.update ?? null : result?.exchangeTimestamp ?? null, source: `${exchange}.orderbook`,
      timestampBasis: (exchange === 'gate' ? gateBookTimestamp(result?.update) : result?.exchangeTimestamp) ? 'exchange_and_local' : 'local_only'});
    emit({kind:'orderbook',contract:args[0],quote:books.get(args[0]), depthLimit:20,
      quantityUnit:exchange==='okx'||exchange==='gate'?'contracts':'adapter_native',
      bids:bookLevels(result?.bids),asks:bookLevels(result?.asks)});
    return result;
  };
  client.getContractInfo = async (...args) => {
    const {value:result,provenance} = await captureReadProvenance(()=>info(...args));
    const base = String(args[0]).replace(/_USDT$/, '');
    const linear = exchange === 'binance' || (exchange === 'okx' && result?.contractType === 'linear' &&
      result?.multiplierCurrency === base && result?.settlementCurrency === 'USDT') ||
      (exchange === 'gate' && result?.type === 'direct' && String(args[0]).endsWith('_USDT'));
    metadata.set(args[0], {receivedAt: now(), multiplier: positive(result?.quantoMultiplier ?? result?.quanto_multiplier),
      linearUsdt: linear, multiplierCurrency: linear ? base : result?.multiplierCurrency || null,
      settlementCurrency: linear ? 'USDT' : result?.settlementCurrency || null, source: `${exchange}.contract_info`});
    emit({kind:'instrument',contract:args[0],instrument:metadata.get(args[0]),provenance});
    return result;
  };
  let probing = false;
  let lastProbeAt = -Infinity;
  const startProbe = (contract: string, evidence: CostEvidence, emergency: boolean, dispatched = () => false) => {
    const cached = books.get(contract);
    const fresh = cached && cached.bid>0 && cached.ask>=cached.bid && now()-cached.receivedAt>=0 &&
      now()-cached.receivedAt<=5000 && cached.exchangeTimestamp && now()-cached.exchangeTimestamp>=0 && now()-cached.exchangeTimestamp<=5000;
    if (evidence.lifecycle === 'add' || evidence.lifecycle === 'close' || evidence.lifecycle === 'rollback') {
      if (emergency || evidence.lifecycle === 'rollback') emit({kind:'quote_probe',...evidence,status:'emergency_skipped'});
      else if (!fresh && !probing && now()-lastProbeAt>=1000) {
        probing=true;lastProbeAt=now();
        const requestedAt=now();
        // Isolated public GET, never await here or in beforeSend; no shared trading limiter.
        void Promise.resolve().then(()=>probe(identity,contract)).then(result=>{
          const receivedAt=now();
          if (!result) {emit({kind:'quote_probe',...evidence,status:'unavailable'});return;}
          if (result.exchangeTimestamp>receivedAt || receivedAt-result.exchangeTimestamp>5000) {
            emit({kind:'quote_probe',...evidence,status:'stale_or_future'});return;
          }
          const q={...result,requestedAt,receivedAt,preparationId:evidence.preparationId || null};
          if (!books.has(contract) || !books.get(contract)!.exchangeTimestamp || books.get(contract)!.exchangeTimestamp<=q.exchangeTimestamp) books.set(contract,q);
          emit({kind:'quote_probe',...evidence,quote:q,status:evidence.stage==='preparation'?'received_preparation':dispatched()?'received_after_dispatch':'received_before_dispatch'});
        }).catch(()=>emit({kind:'quote_probe',...evidence,status:'failed'})).finally(()=>{probing=false;});
      } else emit({kind:'quote_probe',...evidence,status:fresh?'fresh_cache':'busy_or_throttled'});
    }
  };
  preparationObservers.set(client,(contract,context)=>{
    prepareExecutionBook(contract,context.emergency===true);
    startProbe(contract,{preparationId:randomUUID(),contract,lifecycle:context.lifecycle,stage:'preparation'},context.emergency === true);
  });
  const place = client.placeOrder.bind(client);
  client.placeOrder = async params => {
    const attemptId = randomUUID();
    const context = lifecycleContext.getStore();
    const lifecycle = context?.lifecycle || (params.reduceOnly ? 'close' : 'open_or_add_unknown');
    const orderEvidence = {attemptId, lifecycle, intentId: context?.intentId || null, linkage:context?.linkage??null, contract: params.contract,
      clientOrderId: params.clientOrderId || null, strategy:context?.guardQuote?.strategy ?? null};
    emit({kind: 'attempt', ...orderEvidence});
    let dispatchCount = 0;
    prepareExecutionBook(params.contract,context?.emergency===true||!context||lifecycle==='rollback');
    startProbe(params.contract,{...orderEvidence,stage:'submission'},context?.emergency === true || !context,()=>dispatchCount>0);
    const beforeSend = async () => {
      try {await params.beforeSend?.();}
      catch (error) {
        emit({kind:'before_send_rejected',...orderEvidence,dispatchCount,
          reasonCode:(error as {reasonCode?:string})?.reasonCode ?? null,
          quoteAge:quoteAgeEvidence(context?.guardQuote,now())});
        throw error; // Same rejection object; never turn a failed guard into a dispatch.
      }
      emit({kind: 'dispatch', ...orderEvidence, dispatch: ++dispatchCount, contract: params.contract,
        clock:executionClockEvidence(client),
        clientOrderId: params.clientOrderId || null, side: params.size > 0 ? 'buy' : 'sell',
        requestedQuantity: Math.abs(params.size), requestedPrice: params.price ?? null, tif: params.tif || null, autoSize: params.autoSize || null, reduceOnly: params.reduceOnly === true,
        quote: books.get(params.contract) || null, instrument: metadata.get(params.contract) || null,
        executionQuote:executionBooks.get(params.contract)??null,
        quoteAge:quoteAgeEvidence(context?.guardQuote,now())});
    };
    try {
      const result = await place({...params, beforeSend});
      emit({kind: 'ack', ...orderEvidence, dispatchCount, contract: params.contract, orderId: result?.id == null ? null : String(result.id)});
      return result;
    } catch (error) {
      emit({kind: 'submission_error', ...orderEvidence, dispatchCount, contract: params.contract,
        quoteAge:{...quoteAgeEvidence(context?.guardQuote,now()),boundary:'submission_error'},
        reasonCode:(error as {reasonCode?:string})?.reasonCode ?? null});
      throw error; // No inference that an uncertain order was rejected/unfilled.
    }
  };
  const fills = client.getExecutionFills.bind(client);
  client.getExecutionFills = async (...args) => {
    let result: ExecutionFill[];
    let provenance:unknown;
    try {const captured = await captureReadProvenance(()=>fills(...args));result=captured.value;provenance=captured.provenance;}
    catch (error) {emit({kind: 'fill_query', contract: args[0], status: 'failed'}); throw error;}
    emit({kind: 'fill_query', contract: args[0], range:args[1], status: 'complete', count: result.length, provenance});
    for (const fill of result) emit({kind: 'fill', fill, provenance, liquidity: fillLiquidityEvidence.get(fill) ||
      {role: 'unknown', source: 'not_available', raw: null}});
    return result;
  };
  // Observe only reads the caller already performs. A returned fallback or cached fee is not verified historical cost.
  for (const method of ['getFeeRates','getFundingRate','getFundingRateHistory','getFundingPayments'] as const) {
    const original=client[method]?.bind(client);if(!original)continue;
    client[method]=async (...args:any[])=>{
      const requestedAt=now();
      const scope=method==='getFundingPayments'?{range:args[0]}:{contract:args[0],range:args[1]};
      let captured;
      try {captured=await captureReadProvenance(()=>original(...args));}
      catch(error){emit({kind:'cost_read',method,...scope,requestedAt,status:'failed'});throw error;}
      const {value,provenance}=captured;
      emit({kind:'cost_read',method,...scope,requestedAt,status:'returned',provenance,
        interpretation:method==='getFundingPayments'?'account_cashflow':method==='getFeeRates'?'current_fee_not_historical':'rate_not_cashflow',
        count:Array.isArray(value)?value.length:1,truncated:Array.isArray(value)&&value.length>1000,
        value:Array.isArray(value)?value.slice(0,1000):value});
      return value;
    };
  }
}
