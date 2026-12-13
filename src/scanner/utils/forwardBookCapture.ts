import {quantEnvironment} from '../../quant/environment';
import {probeExecutionQuote} from '../../services/executionQuoteProbe';
import {createLogger} from '../../utils/loggerUtils';
import type {ForwardOutcomeProtocol} from './forwardOutcomeProtocol';

const log = createLogger({name: 'scanner-forward-books', level: 'info'});
const pending = new Set<string>();
const horizonMs = 30 * 60_000;
const toleranceMs = 5_000;

/** Tracks a small observation-only cohort. Interrupted captures remain missing in the offline report. */
export function scheduleForwardBookCapture(id: string, protocol: ForwardOutcomeProtocol) {
  if (process.env.SCANNER_TESTNET_FORWARD_BOOKS !== 'true' || protocol.horizonMinutes !== 30 ||
    process.env.EXCHANGE?.toLowerCase() !== 'okx' || process.env.OKX_USE_TESTNET !== 'true') return;
  const environment = quantEnvironment();
  if (environment.network !== 'testnet' || environment.exchange !== 'okx') return;
  const contract = `${protocol.symbol.replace(/_USDT$/, '')}_USDT`;
  const source = 'okx:testnet';
  const base = {id, contract, source, environment: environment.id, side: protocol.direction, openedAt: protocol.observedAt};
  if (pending.size >= 16 || pending.has(contract)) {
    log.info({...base, event: 'scanner_forward_book_skipped', reason: 'capture_capacity'}, '扫描器盘口采样达到并发或同币限制');
    return;
  }
  const capture = async (stage: 'entry' | 'exit', target: number) => {
    const validTime = Date.now() >= target && Date.now() <= target + toleranceMs;
    const quote = validTime && quantEnvironment().id === environment.id ?
      await probeExecutionQuote({exchange: 'okx', testnet: true}, contract, true).catch(() => null) : null;
    const book = quote && quote.marketNetwork === 'testnet' && quote.exchangeTimestamp >= target &&
      quote.exchangeTimestamp <= quote.requestReceipt.receivedAt &&
      quote.requestReceipt.receivedAt <= target + toleranceMs && quantEnvironment().id === environment.id
      ? {...quote, at: quote.exchangeTimestamp, source, contract} : null;
    log.info({...base, event: 'scanner_forward_book', stage, target, book}, '扫描器前瞻盘口采样');
  };
  const exitAt = protocol.observedAt + horizonMs;
  if (exitAt <= Date.now()) return;
  pending.add(contract);
  void capture('entry', protocol.observedAt).catch(() => undefined);
  setTimeout(() => {
    void capture('exit', exitAt).catch(() => undefined).finally(() => pending.delete(contract));
  }, exitAt - Date.now()).unref();
}
