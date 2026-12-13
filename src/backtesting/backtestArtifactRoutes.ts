import type { Hono } from 'hono';
import { readResearchAudits } from './backtestResearchAssistant';
import { backtestSummary, csvCell, escapeReport, integerQuery, listBacktestArtifacts, readArtifactEquity, readArtifactRows, type ArtifactRef } from './backtestArtifacts';

const tradeColumns = ['tradeId', 'symbol', 'direction', 'signalTime', 'entryTime', 'exitTime', 'entryPrice', 'exitPrice', 'quantity', 'leverage', 'marginUsdt', 'netPnlUsdt', 'returnPct', 'marginReturnPct', 'feeCostPct', 'fundingCostPct', 'slippageCostPct', 'exitReason'];
const eventColumns = ['tradeId', 'sequence', 'timestamp', 'type', 'price', 'quantityDelta', 'grossPnlUsdt', 'feeUsdt', 'fundingUsdt', 'cashFlowUsdt'];
function streamed(generator: AsyncGenerator<string>, type: string, filename: string, completeness: string) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    async pull(controller) { try { const item = await generator.next(); if (item.done) controller.close(); else controller.enqueue(encoder.encode(item.value)); } catch (error) { controller.error(error); } },
    async cancel() { await generator.return(undefined); },
  }), { headers: { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${filename}"`, 'X-Backtest-Completeness': completeness,
    'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Content-Type-Options': 'nosniff' } });
}
async function* ledgerCsv(ref: ArtifactRef, kind: 'trades' | 'events') {
  const columns = kind === 'trades' ? tradeColumns : eventColumns;
  yield '\uFEFF' + columns.map(csvCell).join(',') + '\r\n';
  let cursor = 0;
  do {
    const page = await readArtifactRows(ref, kind, { cursor, limit: 1000 });
    yield page.rows.map(row => columns.map(key => csvCell(row[key])).join(',')).join('\r\n') + '\r\n';
    cursor = page.nextCursor ?? 0;
  } while (cursor);
}
async function* htmlReport(run: any, ref: ArtifactRef) {
  const chart = await readArtifactEquity(ref, 800);
  const values = chart.points.map(p => p.equity);
  const min = Math.min(100, ...values), max = Math.max(100, ...values);
  const x = (i: number) => 20 + (chart.points[i].timestamp - (chart.points[0]?.timestamp ?? 0)) / Math.max(1, (chart.points.at(-1)?.timestamp ?? 0) - (chart.points[0]?.timestamp ?? 0)) * 760;
  const polyline = values.map((v, i) => `${x(i)},${180 - (v - min) / Math.max(0.01, max - min) * 150}`).join(' ');
  const maxDrawdown = Math.max(0.01, ...chart.points.map(point => point.drawdownPct));
  const drawdown = chart.points.map((point, i) => `${x(i)},${20 + point.drawdownPct / maxDrawdown * 150}`).join(' ');
  yield `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>回测报告 ${run.id}</title><style>body{font:14px sans-serif;max-width:1100px;margin:24px auto;padding:16px;color:#162532}table{border-collapse:collapse;width:100%}th,td{padding:8px;border-bottom:1px solid #ccc;text-align:left}pre{white-space:pre-wrap;overflow-wrap:anywhere}svg{width:100%;height:auto}caption{text-align:left;font-weight:bold}</style><h1>实验 #${run.id} · ${escapeReport(ref.stage)} ${ref.fold || ''}</h1>
    <p>UTC · 完整阶段账本 · 初始资金 ${ref.initialBalance} USDT · 净值基准 100。各折独立空仓开始，不拼接复利。</p>
    <p>${escapeReport(ref.warnings.join('；'))} 滑点已计入成交价，诊断滑点不可再次扣减。OHLCV 近似不证明真实成交。</p>
    <h2>摘要与验证</h2><pre>${escapeReport(JSON.stringify({ metrics: ref.metrics, qualityGate: run.result?.qualityGate, evidence: run.result?.evidence, protocol: run.result?.validationProtocol }, null, 2))}</pre>
    <h2>可核验研究诊断</h2><p>开发诊断与留出解释相互隔离，均不授予策略应用权限。</p><pre>${escapeReport(JSON.stringify(run.result?.researchAudits || [], null, 2))}</pre>
    <h2>阶段净值</h2><p>${chart.originalPoints} 个原始点；${chart.sampled ? '显示抽样，保留分桶权益与回撤极值' : '未抽样'}。</p><svg viewBox="0 0 800 210" role="img" aria-label="阶段净值"><polyline fill="none" stroke="#06757a" stroke-width="2" points="${polyline}"/><text x="20" y="205">基准100 · 范围 ${min.toFixed(2)}–${max.toFixed(2)}</text></svg>
    <h2>阶段回撤</h2><svg viewBox="0 0 800 210" role="img" aria-label="阶段回撤百分比"><polyline fill="none" stroke="#805b00" stroke-width="2" points="${drawdown}"/><text x="20" y="205">回撤 % · 原始完整数据最大回撤 ${escapeReport(ref.metrics.maxDrawdownPct)}</text></svg>
    <h2>实验清单</h2><pre>${escapeReport(JSON.stringify(run.result?.manifest ?? {}, null, 2))}</pre><table><caption>完整交易（${ref.trades} 笔）</caption><thead><tr>${['ID', '方向', '入场 UTC', '退出 UTC', '净收益 USDT', '退出原因'].map(x => `<th>${x}</th>`).join('')}</tr></thead><tbody>`;
  let cursor = 0;
  do {
    const page = await readArtifactRows(ref, 'trades', { cursor, limit: 500 });
    yield page.rows.map(row => `<tr>${[row.ordinal, row.direction, row.entryTime, row.exitTime, row.netPnlUsdt, row.exitReason].map(v => `<td>${escapeReport(v)}</td>`).join('')}</tr>`).join('');
    cursor = page.nextCursor ?? 0;
  } while (cursor);
  yield '</tbody></table></html>';
}

export function registerBacktestArtifactRoutes(app: Hono, deps: { authorize: (c: any) => any; getRun: (id: number) => Promise<any> }) {
  for (const action of ['artifacts', 'trades', 'events', 'equity', 'candles', 'candidates', 'research-audit', 'export'] as const) {
    app.get(`/api/backtest/intelligent/runs/:runId/${action}`, async c => {
      const auth = deps.authorize(c); if (!auth.ok) return auth.response;
      try {
        const id = integerQuery(c.req.param('runId'), 0, 1, Number.MAX_SAFE_INTEGER);
        const run = await deps.getRun(id);
        if (!run) return c.json({ success: false, message: '实验不存在' }, 404);
        const experimentId = run.result?.manifest?.experimentId;
        if (action === 'research-audit') { c.header('Cache-Control', 'no-store'); return c.json({ success: true, audits: experimentId ? await readResearchAudits(experimentId) : [] }); }
        const refs = experimentId ? await listBacktestArtifacts(experimentId) : [];
        if (action === 'artifacts') return c.json({ success: true, artifacts: refs, completeness: refs.length ? 'complete' : 'legacy_samples_only', message: refs.length ? '' : '旧报告只有样本或尚未记录完整账本，不补造曲线' });
        const format = c.req.query('format') || 'json';
        if (action === 'export' && format === 'json') return c.json({ manifest: run.result?.manifest ?? null, report: backtestSummary(run.result), artifacts: refs, completeness: refs.length ? 'complete' : 'legacy_samples_only' });
        const ref = refs.find(item => item.id === c.req.query('artifactId'));
        if (!ref) {
          if (action === 'export' && format === 'csv' && !refs.length) {
            async function* samples() { yield '\uFEFFsample_only,' + tradeColumns.map(csvCell).join(',') + '\r\n'; for (const row of run.result?.selected?.tradeSamples || []) yield 'true,' + tradeColumns.map(key => csvCell(row[key])).join(',') + '\r\n'; }
            return streamed(samples(), 'text/csv; charset=utf-8', `backtest-${id}-samples-only.csv`, 'samples_only');
          }
          return c.json({ success: false, message: '请选择本实验的可用阶段；旧结果不提供完整账本' }, 400);
        }
        if (action === 'export') {
          if (format === 'html') return streamed(htmlReport(run, ref), 'text/html; charset=utf-8', `backtest-${id}-${ref.stage}.html`, 'complete');
          if (format === 'csv' || format === 'events') return streamed(ledgerCsv(ref, format === 'events' ? 'events' : 'trades'), 'text/csv; charset=utf-8', `backtest-${id}-${ref.stage}-${format}.csv`, 'complete');
          throw new Error('不支持的导出格式');
        }
        if (action === 'equity') return c.json({ success: true, artifact: ref, ...await readArtifactEquity(ref, integerQuery(c.req.query('maxPoints'), 800, 20, 2000)) });
        const cursor = integerQuery(c.req.query('cursor'), 0, 0, 100000000);
        const limit = integerQuery(c.req.query('limit'), 100, 1, action === 'candles' ? 1000 : 200);
        const from = integerQuery(c.req.query('from'), 0, 0, 8640000000000000);
        const to = integerQuery(c.req.query('to'), 8640000000000000, 1, 8640000000000000);
        if (from >= to) throw new Error('查询时间区间无效');
        const tradeId = c.req.query('tradeId');
        if (tradeId && (!tradeId.startsWith(ref.id + ':') || tradeId.length > 300)) throw new Error('交易身份无效');
        return c.json({ success: true, ...await readArtifactRows(ref, action, { cursor, limit, from, to, tradeId }) });
      } catch (error) { return c.json({ success: false, message: error instanceof Error ? error.message : '阶段查询失败' }, 400); }
    });
  }
}
