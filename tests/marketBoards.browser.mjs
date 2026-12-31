import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'http://quant.test';
const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
const pageErrors = [];

const mockCapabilities = {
  binance: { exchange: 'binance', supportsTradFiEquityPerp: true, supportsBulkFundingRate: true, supportsBulkOpenInterest: false },
  okx: { exchange: 'okx', supportsTradFiEquityPerp: false, supportsBulkFundingRate: true, supportsBulkOpenInterest: true },
  gate: { exchange: 'gate', supportsTradFiEquityPerp: false, supportsBulkFundingRate: true, supportsBulkOpenInterest: true },
};

const mockHealth = {
  binance: { exchange: 'binance', ok: true, stale: false, coolingDown: false, symbolCount: 280, fetchedAt: Date.now() },
  okx: { exchange: 'okx', ok: true, stale: false, coolingDown: false, symbolCount: 195, fetchedAt: Date.now() },
  gate: { exchange: 'gate', ok: true, stale: false, coolingDown: false, symbolCount: 340, fetchedAt: Date.now() },
};

const mockCrossSnapshot = {
  scope: 'cross',
  board: 'cross_arb',
  activeExchange: 'binance',
  generatedAt: Date.now(),
  totalMatched: 2,
  rows: [],
  crossRows: [
    {
      symbol: 'HYPER', exchangesCount: 2,
      candidateKey: 'cross:HYPER:okx->binance:cross_arb',
      selectionId: 'sel_1111111111111111',
      board: 'cross_arb',
      venues: {
        binance: { exchange: 'binance', price: 1.85, fundingRate: 0.0008, fundingIntervalHours: 4, dailyFundingPct: 0.48, annualizedFundingPct: 175.2, quoteVolume24h: 60000000 },
        okx: { exchange: 'okx', price: 1.845, fundingRate: -0.0002, fundingIntervalHours: 8, dailyFundingPct: -0.06, annualizedFundingPct: -21.9, quoteVolume24h: 45000000 },
      },
      longExchange: 'okx', shortExchange: 'binance',
      longFundingRate: -0.0002, shortFundingRate: 0.0008,
      longIntervalHours: 8, shortIntervalHours: 4,
      dailyFundingSpreadPct: 0.54, annualizedSpreadPct: 197.1,
      entryPriceSpreadBps: 18.2, maxPriceSpreadBps: 27.1,
      highestPriceExchange: 'binance', lowestPriceExchange: 'okx',
      estimatedRoundTripCostBps: 22.0, breakEvenDays: 0.07,
      minLegVolume24h: 45000000, liquidityGrade: 'B',
      settlementMismatch: true, arbScore: 86.4, tags: ['settlement_mismatch'], observedAt: Date.now(),
    },
    {
      symbol: 'SOL', exchangesCount: 3,
      candidateKey: 'cross:SOL:gate->okx:cross_arb',
      selectionId: 'sel_2222222222222222',
      board: 'cross_arb',
      venues: {
        binance: { exchange: 'binance', price: 210, fundingRate: 0.0001, fundingIntervalHours: 8, dailyFundingPct: 0.03, annualizedFundingPct: 10.95, quoteVolume24h: 900000000 },
        okx: { exchange: 'okx', price: 210.2, fundingRate: 0.0004, fundingIntervalHours: 8, dailyFundingPct: 0.12, annualizedFundingPct: 43.8, quoteVolume24h: 450000000 },
        gate: { exchange: 'gate', price: 209.9, fundingRate: -0.0001, fundingIntervalHours: 8, dailyFundingPct: -0.03, annualizedFundingPct: -10.95, quoteVolume24h: 180000000 },
      },
      longExchange: 'gate', shortExchange: 'okx',
      longFundingRate: -0.0001, shortFundingRate: 0.0004,
      longIntervalHours: 8, shortIntervalHours: 8,
      dailyFundingSpreadPct: 0.15, annualizedSpreadPct: 54.75,
      entryPriceSpreadBps: 11.4, maxPriceSpreadBps: 14.3,
      highestPriceExchange: 'okx', lowestPriceExchange: 'gate',
      estimatedRoundTripCostBps: 15.8, breakEvenDays: 0.29,
      minLegVolume24h: 180000000, liquidityGrade: 'A',
      settlementMismatch: false, arbScore: 78.2, tags: ['tight_spread'], observedAt: Date.now(),
    },
  ],
  venueHealth: mockHealth,
  capabilities: mockCapabilities,
};

const mockSingleSnapshot = {
  scope: 'binance',
  board: 'gainers',
  activeExchange: 'binance',
  generatedAt: Date.now(),
  totalMatched: 2,
  rows: [
    {
      symbol: 'SUI', contract: 'SUI_USDT', exchange: 'binance', assetClass: 'crypto_perp',
      price: 4.382, bid: 4.381, ask: 4.383, spreadBps: 4.5,
      priceChange5m: 1.42, priceChange15m: 2.1, priceChange1h: 3.15, priceChange24h: 14.82,
      quoteVolume24h: 980000000, quoteVolumeIsEstimate: false,
      fundingRate: 0.00038, fundingIntervalHours: 8, fundingDailyPct: 0.114, fundingAnnualizedPct: 41.61,
      openInterestUsd: null, sparkline: [3.9, 4.0, 4.1, 4.25, 4.38], tags: ['new_listing'], observedAt: Date.now(),
    },
    {
      symbol: 'SOL', contract: 'SOL_USDT', exchange: 'binance', assetClass: 'crypto_perp',
      price: 218.45, bid: 218.44, ask: 218.46, spreadBps: 0.9,
      priceChange5m: 0.65, priceChange15m: 1.0, priceChange1h: 1.85, priceChange24h: 8.64,
      quoteVolume24h: 3420000000, quoteVolumeIsEstimate: false,
      fundingRate: 0.00018, fundingIntervalHours: 8, fundingDailyPct: 0.054, fundingAnnualizedPct: 19.71,
      openInterestUsd: null, sparkline: [204, 208, 212, 215, 218.45], tags: ['held', 'tight_spread'], observedAt: Date.now(),
    },
  ],
  crossRows: [],
  venueHealth: mockHealth,
  capabilities: mockCapabilities,
};

const mockQuant = {
  snapshotId: 'snap1234',
  observedAt: Date.now(),
  scope: 'cross',
  activeExchange: 'binance',
  mode: 'cross_arb',
  symbols: ['HYPER', 'SOL'],
  features: [
    { symbol: 'HYPER', exchange: 'binance', price: 1.85, priceChange24h: 22.1, priceChange1h: 4.2, priceChange5m: 1.2, quoteVolume24h: 60000000, spreadBps: 5.4, fundingRate: 0.0008, fundingIntervalHours: 4, fundingAnnualizedPct: 175.2, fundingCrowdingZ: 2.35, fundingMean30d: 0.01, openInterestUsd: null, rsi4h: 74.2, rangePos10d: 0.92, atr14hPct: 2.4, volatilityParityWeightPct: 42, vpPosition: '价格高于价值区上沿', flowBias: '主动买盘偏强', crossArbSummary: { longExchange: 'okx', shortExchange: 'binance', annualizedSpreadPct: 197.1, breakEvenDays: 0.07, entryPriceSpreadBps: 18.2, settlementMismatch: true }, evidenceId: 'sym-HYPER' },
    { symbol: 'SOL', exchange: 'binance', price: 210, priceChange24h: 8.6, priceChange1h: 1.8, priceChange5m: 0.6, quoteVolume24h: 900000000, spreadBps: 1.2, fundingRate: 0.0001, fundingIntervalHours: 8, fundingAnnualizedPct: 10.95, fundingCrowdingZ: 0.85, fundingMean30d: 0.01, openInterestUsd: null, rsi4h: 61.5, rangePos10d: 0.68, atr14hPct: 1.6, volatilityParityWeightPct: 58, vpPosition: '价格位于价值区内部', flowBias: '主动买卖均衡', crossArbSummary: { longExchange: 'gate', shortExchange: 'okx', annualizedSpreadPct: 54.75, breakEvenDays: 0.29, entryPriceSpreadBps: 11.4, settlementMismatch: false }, evidenceId: 'sym-SOL' },
  ],
  correlation: { hours: 72, threshold: 0.75, symbols: ['HYPER', 'SOL'], matrix: [[1, 0.36], [0.36, 1]], highCorrelationPairs: [], clusters: [['HYPER'], ['SOL']] },
  holdingsOverlap: { checked: true, activeHoldingsCount: 1, overlaps: [{ candidateSymbol: 'SOL', heldSymbol: 'BTC', heldSide: 'long', correlation72h: 0.82, highOverlap: true }], warningCount: 1 },
  macroContext: { optionsSummary: null, newsSummary: null, newsDirection: null },
  evidenceIds: ['correlation-matrix', 'holdings-overlap', 'sym-HYPER', 'sym-SOL'],
};

const mockReport = {
  id: 'mbar_fixture_1',
  createdAt: new Date().toISOString(),
  scope: 'cross',
  activeExchange: 'binance',
  mode: 'cross_arb',
  symbols: ['HYPER', 'SOL'],
  quant: mockQuant,
  ai: {
    stance: 'market_neutral',
    headline: '推荐 SOL A级流动性底仓套利 + HYPER 小仓观察',
    summary: 'SOL 跨所套利流动性充足、无结算周期错配；HYPER 虽年化高但存在 4h/8h 结算错配且 RSI4H 偏高，宜降权小仓。',
    riskAlerts: ['HYPER 存在 4h/8h 结算周期错配风险', 'SOL 与在持 BTC 多单相关性 0.82'],
    allocations: [
      { symbol: 'SOL', role: 'hedge_long', suggestedWeightPct: 60, executionStyle: 'gtx', rationale: 'A级流动性，回本仅 0.29 天', keyLevelNote: '关注 209.5–210.5 双边限价对齐', venueHint: '多Gate/空OKX' },
      { symbol: 'HYPER', role: 'core_long', suggestedWeightPct: 40, executionStyle: 'gtx', rationale: '年化利差显著但点差略宽', keyLevelNote: '分批限价入场防滑点', venueHint: '多OKX/空Binance' },
    ],
    pairIdeas: [{ longSymbol: 'SOL', shortSymbol: 'SOL', longVenue: 'Gate', shortVenue: 'OKX', thesis: '稳健跨所费率利差', riskNote: '费率差收窄至 0.03%/日以下双边离场' }],
    evidenceIds: ['correlation-matrix', 'sym-HYPER', 'sym-SOL'],
  },
  llmStatus: 'ok',
  model: 'deepseek-flash',
  durationMs: 2400,
  usage: { inputTokens: 820, outputTokens: 410 },
  cached: false,
  disclaimer: '本报告由量化因子预计算与大语言模型共同生成，仅作研究参考与只读辅助，绝不触发自动下单；实盘决策请以人工核验为准。',
};

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.routeWebSocket('**/*', (ws) => ws.close());

  let staleAccount = false;
  let analyzeCalls = 0;
  let quantPreviewCalls = 0;
  let lastAnalyzeBody = null;
  let previewWithMissing = false;
  let watchItems = [];
  let watchEvents = [];
  let registeredManifests = [{
    manifestId: 'mf_mock_bin_002',
    scope: 'binance',
    board: 'gainers',
    viewMode: 'curated',
    assetClass: 'crypto_perp',
    candidates: [
      { symbol: 'SOL', role: 'core_long', weightPct: 50 },
      { symbol: 'SUI', role: 'core_long', weightPct: 50 },
      { symbol: 'ETH', role: 'watch', weightPct: 0 },
      { symbol: '龙虾', role: 'core_long', weightPct: 10 },
    ],
    createdAt: new Date().toISOString(),
  }];
  let quantLabAutoRunCalls = 0;
  let explainCalls = 0;
  let deletes = 0;
  let boardRequests = 0;
  const boardAssets = { js: 0, css: 0 };
  const boardVersions = new Set();
  let releaseScript;
  const scriptGate = new Promise(resolve => { releaseScript = resolve; });
  let streams = 0;
  let delayNext = false;
  let fallback = false;
  let singleMode = '';
  const singleReport = (mode) => {
    const feature = { ...mockQuant.features[1], symbol: 'SUI', assetClass: 'crypto_perp',
      observedAt: Date.now() - (mode === 'expired' ? 41_000 : 0) };
    const allocation = { ...mockReport.ai.allocations[0], symbol: 'SUI',
      executionStyle: mode === 'ioc' ? 'ioc_protected' : 'gtx', suggestedWeightPct: 33.3 };
    return { ...mockReport, scope: 'binance', mode: 'rank', symbols: ['SUI'],
      ai: { ...mockReport.ai, headline: 'SUI ' + mode, allocations: [allocation], pairIdeas: [] },
      quant: { ...mockQuant, features: [feature] } };
  };
  const preset = { id: 'sample', name: 'Sample', board: 'gainers', scope: 'binance', limit: 30 };
  function snapshotFor(url) {
    const scope = url.searchParams.get('scope');
    const board = url.searchParams.get('board');
    const viewMode = url.searchParams.get('viewMode') === 'curated' ? 'curated' : 'raw';
    const original = scope === 'cross' ? mockCrossSnapshot : mockSingleSnapshot;
    const rows = original.rows.map(row => ({ ...row, exchange: scope, observedAt: Date.now(),
      assetClass: board === 'us_equity' ? 'us_equity' : 'crypto_perp',
      sectorLabel: board === 'us_equity' ? '半导体' : undefined,
      ...(viewMode === 'curated' ? { curated: { ruleVersion: 'curated-v2.1a-1', tier: 'review_ready', depthStage: 'orderbook_screen_only', gateFailures: [], topDrivers: ['24H 涨跌 +14.82%', '24H 成交额 $980.0M'], primaryUncertainty: '单所榜单未包含深层订单簿验证', quoteAgeMs: 500 } } : {}) }));
    const crossRows = (scope === 'cross' && board === 'cross_spread'
      ? original.crossRows.map(r => r.symbol === 'HYPER'
        ? { ...r, board: 'cross_spread', longExchange: 'binance', shortExchange: 'okx', candidateKey: 'cross:HYPER:binance->okx:cross_spread', selectionId: 'sel_3333333333333333' }
        : { ...r, board: 'cross_spread' })
      : original.crossRows).map(r => viewMode === 'curated' ? {
        ...r,
        curated: {
          ruleVersion: 'curated-v2.1a-1',
          tier: r.symbol === 'SOL' ? 'review_ready' : 'screened_only',
          depthStage: 'orderbook_screen_only',
          gateFailures: [],
          topDrivers: ['未来 8H 已知结算净费率 +12.5 bps', '盘口入场价差 +11.4 bps'],
          primaryUncertainty: '当前仅为盘口初筛，未验证目标金额下的逐档深度可成交性',
          quoteAgeMs: 400,
          nextWindowFundingBps: 12.5,
          nextWindowConvergenceNetBps: 18.2,
          nextWindowFlatNetBps: -2.4,
          nextWindowWidenNetBps: -12.4,
          breakEvenStatus: '第 1 次已知结算覆盖',
          alternateDirections: [
            { candidateKey: `cross:${r.symbol}:binance->gate:${board}`, selectionId: 'sel_4444444444444444', longExchange: 'binance', shortExchange: 'gate', tier: 'screened_only', entryPriceSpreadBps: -4.2, dailyFundingSpreadPct: 0.04, annualizedSpreadPct: 14.6, nextWindowFundingBps: 1.3, minLegVolume24h: 60000000, gateFailures: [] },
          ],
        },
      } : r);
    return { ...original, scope, board, viewMode, rows, crossRows, observedAt: Date.now(), generatedAt: Date.now() };
  }
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/market-boards/')) boardRequests++;
    if (['/css/market-boards.css', '/js/market-boards.js'].includes(url.pathname)) {
      const ext = url.pathname.split('.').at(-1);
      boardVersions.add(url.searchParams.get('v'));
      if (++boardAssets[ext] === 1) return route.abort();
      if (ext === 'js') await scriptGate;
    }
    if (!url.pathname.startsWith('/api/')) {
      const path = fileURLToPath(new URL('../public' + (url.pathname === '/' ? '/index.html' : url.pathname), import.meta.url));
      return existsSync(path) ? route.fulfill({ path }) : route.fulfill({ status: 404 });
    }
    if (url.pathname === '/api/prices' && url.searchParams.get('symbols') === 'SUI') {
      return route.fulfill({ json: { prices: { SUI: 4.25 }, timestamp: new Date().toISOString(), stale: staleAccount } });
    }
    if (url.pathname === '/api/features') return route.fulfill({ json: { tokenizedStockModule: true } });
    if (url.pathname === '/api/market-boards/watchlist' && req.method() === 'GET') {
      return route.fulfill({ json: { success: true, items: watchItems, events: watchEvents } });
    }
    if (url.pathname === '/api/market-boards/watchlist' && req.method() === 'POST') {
      const b = req.postDataJSON();
      const item = { id: 'wl_mock_1', ...b, enabled: true, runtime: { status: 'idle', triggerCount: 0 }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      watchItems = [item, ...watchItems.filter(w => w.candidateKey !== b.candidateKey)];
      return route.fulfill({ json: { success: true, item, items: watchItems } });
    }
    if (url.pathname === '/api/market-boards/watchlist/evaluate' && req.method() === 'POST') {
      return route.fulfill({ json: { success: true, items: watchItems, newlyTriggered: [], events: watchEvents } });
    }
    if (url.pathname === '/api/board-research/manifests' && req.method() === 'GET') {
      return route.fulfill({ json: { success: true, manifests: registeredManifests } });
    }
    if (url.pathname === '/api/board-research/manifests' && req.method() === 'POST') {
      const mf = { manifestId: 'mf_mock_001', scope: 'cross', board: 'cross_arb', viewMode: 'curated', candidates: [{ symbol: 'HYPER' }], createdAt: new Date().toISOString() };
      registeredManifests = [mf, ...registeredManifests.filter((m) => m.manifestId !== 'mf_mock_001')];
      return route.fulfill({ status: 201, json: { success: true, manifest: mf } });
    }
    if (url.pathname === '/api/quant-lab/run' && req.method() === 'POST') {
      quantLabAutoRunCalls++;
      return route.fulfill({ status: 500, json: { success: false, message: 'handoff must NEVER auto-run' } });
    }
    if (url.pathname === '/api/quant-lab/runs' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          success: true,
          runs: [{
            id: 'ql_hist_1',
            createdAt: new Date().toISOString(),
            strategy: 'midterm_4h_dual_trend',
            config: { strategy: 'midterm_4h_dual_trend', days: 30, symbols: ['BTC', 'ETH', 'DOGE'] },
            summary: { trades: 12, netPnlUsdt: 120, profitFactor: 1.5, maxDrawdownPct: 4.2, positiveFolds: 2, totalFolds: 3 },
          }],
        },
      });
    }
    if (url.pathname === '/api/quant-lab/runs/ql_hist_1' && req.method() === 'GET') {
      // Delayed response simulating background history load arriving after LabHandoff confirm
      await new Promise((r) => setTimeout(r, 80));
      return route.fulfill({
        json: {
          success: true,
          result: {
            id: 'ql_hist_1',
            config: { strategy: 'midterm_4h_dual_trend', days: 30, symbols: ['BTC', 'ETH', 'DOGE'] },
            summary: { trades: 12, netPnlUsdt: 120, profitFactor: 1.5, maxDrawdownPct: 4.2, positiveFolds: 2, totalFolds: 3, winRatePct: 55, totalReturnPct: 6, sharpeRatio: 1.1 },
            folds: [],
            bySymbol: [],
            equityCurve: [],
            recentTrades: [],
          },
        },
      });
    }
    if (url.pathname === '/api/board-research/runs' && req.method() === 'POST') {
      const b = req.postDataJSON();
      if (b?.researchRunType === 'historical_replay') {
        return route.fulfill({ status: 202, json: { success: true, run: { runId: 'brr_replay_001', manifestId: b.manifestId || 'mf_mock_001', researchRunType: 'historical_replay', status: 'running', canApplyToLive: false } } });
      }
      return route.fulfill({ status: 202, json: { success: true, run: { runId: 'brr_mock_001', manifestId: 'mf_mock_001', researchRunType: 'forward_eval', status: 'running', canApplyToLive: false } } });
    }
    if (url.pathname === '/api/board-research/runs/brr_replay_001' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          success: true,
          run: {
            runId: 'brr_replay_001',
            manifestId: 'mf_mock_001',
            researchRunType: 'historical_replay',
            status: 'completed',
            canApplyToLive: false,
            result: null,
            historicalReplay: {
              replayTier: 'R1',
              effectiveWindow: { startMs: Date.UTC(2026, 11, 24, 12), endMs: Date.UTC(2026, 11, 30, 12) },
              hourlyStress: {
                earlyExtreme: { netPnlUsdt: 12.6, liquidation: false },
                lateExtreme: { netPnlUsdt: -210, liquidation: true },
              },
              tierDisclosure: 'R1 价格情景回放：R0 叠加同周期小时 K 线、独立各所保证金账户与压力冲击区间；小时 K 无法证明盘中次序、精确强平或盘口队列成交。',
              dataStatus: 'complete',
              executedInWorker: true,
              sharedMarginPoolUsed: false,
              venueMarginAccounts: [
                { exchange: 'okx', initialBalanceUsdt: 2000, finalEquityUsdt: 2018.4, maxDrawdownPct: 1.2, liquidationTriggered: false },
                { exchange: 'binance', initialBalanceUsdt: 2000, finalEquityUsdt: 1994.2, maxDrawdownPct: 2.1, liquidationTriggered: false },
              ],
              totals: { netFundingUsdt: 16.5, pricePnlUsdt: -1.9, feesUsdt: 2.0, netTotalPnlUsdt: 12.6, sameMsAmbiguousEventCount: 1, sameMsConservativeNetPnlUsdt: 12.1, sameMsOptimisticNetPnlUsdt: 13.1 },
              gaps: [],
            },
          },
        },
      });
    }
    if (url.pathname === '/api/arb-paper/preview' && req.method() === 'POST') {
      const b = req.postDataJSON();
      return route.fulfill({
        json: {
          success: true,
          requestId: 'req_paper_prev_1',
          contractVersion: 2,
          asOf: Date.now(),
          coverage: 'partial',
          reasonCodes: [],
          data: {
            planOrigin: 'paper_only',
            executable: false,
            paperPlanId: 'pp_mock_001',
            alignment: {
              status: 'feasible_exact',
              feasible: true,
              economicSymbol: b.symbol || 'BTC',
              longLeg: { exchange: b.longExchange || 'binance', nativeQty: '0.02', nativeUnit: 'base', baseQty: '0.02', protectiveLimitPrice: '50075', budgetPrice: '50075', marginUtilizationPct: 16.8 },
              shortLeg: { exchange: b.shortExchange || 'okx', nativeQty: '2', nativeUnit: 'contract', baseQty: '0.02', protectiveLimitPrice: '49945', budgetPrice: '50520', marginUtilizationPct: 17.0 },
              worstCase: { relativeResidualPct: 0, absoluteResidualUsdt: 0, worstSingleLegNakedUsdt: 1010.4 },
              blockingReasons: [],
            },
            riskScenarios: [
              { scenarioId: 'single_leg_filled', title: '仅一腿成交（单边裸露）', severity: 'critical', nakedExposureUsdt: 1010.4, estimatedEmergencyExitCostUsdt: 3.03, recommendedAction: '禁止自动补开缺口腿，立即撤清未决增险单并按授权平掉已证实超额腿' },
              { scenarioId: 'asymmetric_partial_fill', title: '两腿不同比例成交（失衡残留）', severity: 'high', nakedExposureUsdt: 404.16, estimatedEmergencyExitCostUsdt: 1.21, recommendedAction: '先核验双腿真实已成交量，仅减超额腿差额（不双腿同减），低于最小单量残余挂账人工处理' },
              { scenarioId: 'one_venue_frozen', title: '一方行情冻结或连接中断', severity: 'critical', nakedExposureUsdt: 1010.4, estimatedEmergencyExitCostUsdt: 5.56, recommendedAction: '立即冻结新增风险并切入 RECONCILING_UNKNOWN，严禁以单次 NOT_FOUND 或旧报价判断零成交，必要时人工接管' },
              { scenarioId: 'both_closed_funding_pending', title: '双腿均退出但资金费待到账', severity: 'medium', nakedExposureUsdt: 0, estimatedEmergencyExitCostUsdt: 0, recommendedAction: '进入 FLAT_PENDING_ACCOUNTING 停止撮合，持续拉取迟到成交与资金费账单直至 CLOSED_RECONCILED' },
            ],
            dataGaps: ['estimated_depth_ladder_from_public_top_of_book:binance'],
          },
        },
      });
    }
    if (url.pathname === '/api/arb-paper/simulate' && req.method() === 'POST') {
      const b = req.postDataJSON();
      return route.fulfill({
        status: 201,
        json: {
          success: true,
          requestId: 'req_paper_sim_1',
          contractVersion: 2,
          asOf: Date.now(),
          coverage: 'partial',
          reasonCodes: [],
          data: {
            runId: 'pr_mock_001',
            paperPlanId: 'pp_mock_001',
            planOrigin: 'paper_only',
            executable: false,
            seed: Number(b.seed || 42),
            economicSymbol: b.symbol || 'BTC',
            outcome: 'HEDGED_PAPER_ACTIVE',
            longFill: { fillRatio: 1, latencyMs: 88 },
            shortFill: { fillRatio: 1, latencyMs: 112 },
            totalFeeUsdt: 0.95,
            netImbalanceUsdt: 0,
            alignment: {
              status: 'feasible_exact',
              feasible: true,
              economicSymbol: b.symbol || 'BTC',
              longLeg: { exchange: b.longExchange || 'binance', nativeQty: '0.02', nativeUnit: 'base', baseQty: '0.02', protectiveLimitPrice: '50075', budgetPrice: '50075', marginUtilizationPct: 16.8 },
              shortLeg: { exchange: b.shortExchange || 'okx', nativeQty: '2', nativeUnit: 'contract', baseQty: '0.02', protectiveLimitPrice: '49945', budgetPrice: '50520', marginUtilizationPct: 17.0 },
              worstCase: { relativeResidualPct: 0, absoluteResidualUsdt: 0, worstSingleLegNakedUsdt: 1010.4 },
              blockingReasons: [],
            },
            riskScenarios: [
              { scenarioId: 'single_leg_filled', title: '仅一腿成交（单边裸露）', severity: 'critical', nakedExposureUsdt: 1010.4, estimatedEmergencyExitCostUsdt: 3.03, recommendedAction: '禁止自动补开缺口腿，立即撤清未决增险单并按授权平掉已证实超额腿' },
              { scenarioId: 'asymmetric_partial_fill', title: '两腿不同比例成交（失衡残留）', severity: 'high', nakedExposureUsdt: 404.16, estimatedEmergencyExitCostUsdt: 1.21, recommendedAction: '先核验双腿真实已成交量，仅减超额腿差额（不双腿同减），低于最小单量残余挂账人工处理' },
              { scenarioId: 'one_venue_frozen', title: '一方行情冻结或连接中断', severity: 'critical', nakedExposureUsdt: 1010.4, estimatedEmergencyExitCostUsdt: 5.56, recommendedAction: '立即冻结新增风险并切入 RECONCILING_UNKNOWN，严禁以单次 NOT_FOUND 或旧报价判断零成交，必要时人工接管' },
              { scenarioId: 'both_closed_funding_pending', title: '双腿均退出但资金费待到账', severity: 'medium', nakedExposureUsdt: 0, estimatedEmergencyExitCostUsdt: 0, recommendedAction: '进入 FLAT_PENDING_ACCOUNTING 停止撮合，持续拉取迟到成交与资金费账单直至 CLOSED_RECONCILED' },
            ],
            dataGaps: ['estimated_depth_ladder_from_public_top_of_book:binance'],
          },
        },
      });
    }
    if (url.pathname === '/api/board-research/runs/brr_mock_001' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          success: true,
          run: {
            runId: 'brr_mock_001',
            manifestId: 'mf_mock_001',
            researchRunType: 'forward_eval',
            status: 'completed',
            canApplyToLive: false,
            result: {
              evaluationMode: 'directed',
              primaryHorizonMin: 15,
              verdict: 'pending_verification',
              coverageRate: 0.5,
              avgNetReturnBps: 4.2,
              avgAbsMoveBps: 12.5,
              counts: { evaluated: 1, unobserved: 0, untradable: 1, allHorizons: { evaluated: 1, unobserved: 2, untradable: 1 } },
              weightsAudit: { longWeightPct: 50, shortWeightPct: 0, grossWeightPct: 50, netExposurePct: 50, cashPct: 50, overAllocated: false, excludedItems: [] },
              costSensitivity: [
                { totalFeeBps: 0, positiveCount: 1, totalEvaluated: 1, meanNetBps: 10 },
                { totalFeeBps: 12, positiveCount: 0, totalEvaluated: 1, meanNetBps: -2 },
                { totalFeeBps: 24, positiveCount: 0, totalEvaluated: 1, meanNetBps: -14 },
              ],
              pairedComparison: { rawTopCount: 2, curatedTopCount: 2, rawCuratedOverlap: 2 },
              biasDisclosures: ['有效定向到期样本数（1）低于最低验证门槛（10），当前结论为「待验证」。'],
            },
          },
        },
      });
    }
    if (url.pathname === '/api/board-research/observations' && req.method() === 'POST') {
      return route.fulfill({ status: 201, json: { success: true, deduplicated: false, observation: { observationId: 'obs_mock_001' } } });
    }
    if (url.pathname === '/api/market-discovery/explain') {
      explainCalls++;
      const action = url.searchParams.get('action') || 'observe';
      return route.fulfill({
        json: {
          success: true,
          id: 'batch_abc123',
          at: Date.now(),
          rows: [{ symbol: url.searchParams.get('symbol'), reason: 'not_observed', access: action === 'open' ? 'policy_eligible' : 'read_only', events: [] }],
        },
      });
    }
    if (url.pathname === '/api/market-boards/meta') {
      return route.fulfill({ json: { success: true, sharedDashboardWorkspace: true, activeExchange: 'binance', capabilities: mockCapabilities, venueHealth: mockHealth, presets: deletes ? [] : [preset] } });
    }
    if (url.pathname === '/api/market-boards/presets/sample' && req.method() === 'DELETE') {
      deletes++;
      return route.fulfill({ json: { success: true, presets: [] } });
    }
    if (url.pathname === '/api/market-boards/presets/preview' && req.method() === 'POST') {
      const b = req.postDataJSON();
      return route.fulfill({
        json: {
          success: true,
          requestId: 'req_prev_1',
          contractVersion: 2,
          asOf: Date.now(),
          preview: {
            scope: b.scope || 'cross',
            board: b.board || 'cross_arb',
            formulaMode: b.formulaMode || 'expression',
            totalCandidates: 2,
            matchedCount: 2,
            excludedBreakdown: {},
            fieldCoverage: { annualizedSpreadPct: { available: 2, total: 2, coveragePct: 100 } },
            ruleSummary: `表达式排序：${b.expression || 'annualizedSpreadPct'}`,
            astStats: { nodeCount: 3, maxDepth: 2, constantCount: 1, referencedFields: ['annualizedSpreadPct'] },
            topSamples: [
              { rank: 1, symbol: 'HYPER', candidateKey: 'cross:HYPER:okx->binance:cross_arb', score: 197.1, excludedReason: null },
              { rank: 2, symbol: 'SOL', candidateKey: 'cross:SOL:gate->okx:cross_arb', score: 54.75, excludedReason: null },
            ],
          },
        },
      });
    }
    if (url.pathname === '/api/market-boards/sentiment' && req.method() === 'GET') {
      return route.fulfill({
        json: {
          success: true,
          requestId: 'req_sent_1',
          contractVersion: 2,
          asOf: Date.now(),
          sentiment: {
            exchange: url.searchParams.get('exchange') || 'okx',
            symbol: url.searchParams.get('symbol') || 'HYPER',
            asOf: Date.now(),
            degradedReason: null,
            metrics: [
              { key: 'globalAccountRatio', value: 1.42, period: '15m', granularity: 'currency', sourceEndpoint: 'rubik', unit: 'ratio', observedAt: Date.now(), status: 'ok', reason: null },
              { key: 'topAccountRatio', value: 1.55, period: '15m', granularity: 'contract', sourceEndpoint: 'rubik', unit: 'ratio', observedAt: Date.now(), status: 'ok', reason: null },
              { key: 'topPositionRatio', value: 1.18, period: '15m', granularity: 'contract', sourceEndpoint: 'rubik', unit: 'ratio', observedAt: Date.now(), status: 'ok', reason: null },
              { key: 'takerBuySellRatio', value: null, period: '15m', granularity: 'currency', sourceEndpoint: 'rubik', unit: 'ratio', observedAt: null, status: 'unavailable', reason: 'empty_upstream_sample' },
            ],
          },
        },
      });
    }
    if (url.pathname === '/api/market-boards/stream') {
      streams++;
      const snap = snapshotFor(url);
      if (url.searchParams.get('diff') === '1') {
        const isCross = snap.scope === 'cross';
        const list = isCross ? snap.crossRows : snap.rows;
        const keyOf = (r) => r.candidateKey || r.symbol;
        const fullV2 = {
          schema: 2,
          viewId: 'view_mock_v2',
          epoch: 1,
          seq: 1,
          observedAt: snap.observedAt,
          asOf: Date.now(),
          actualIntervalSec: Number(url.searchParams.get('intervalSec') || 5),
          ...snap,
          order: list.map(keyOf),
          health: snap.venueHealth,
        };
        const hbV2 = {
          schema: 2,
          viewId: 'view_mock_v2',
          epoch: 1,
          seq: 1,
          serverTime: Date.now() + 99999,
          health: snap.venueHealth,
        };
        const body = `event: snapshot\ndata: ${JSON.stringify(fullV2)}\n\nevent: heartbeat\ndata: ${JSON.stringify(hbV2)}\n\n`;
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body });
      }
      const body = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
      return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body });
    }
    if (url.pathname === '/api/market-boards/snapshot') {
      const snapshot = snapshotFor(url);
      if (delayNext) {
        delayNext = false;
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      return route.fulfill({ json: { success: true, snapshot } });
    }
    if (url.pathname === '/api/market-boards/ai-reports') {
      return route.fulfill({ json: { success: true, reports: [{ id: mockReport.id, createdAt: mockReport.createdAt, scope: 'cross', mode: 'cross_arb', symbols: ['HYPER', 'SOL'], headline: mockReport.ai.headline, model: 'deepseek-flash', llmStatus: 'ok' }] } });
    }
    if (url.pathname === '/api/market-boards/ai-reports/' + mockReport.id) {
      return route.fulfill({ json: { success: true, report: singleReport('history') } });
    }
    if (url.pathname === '/api/market-boards/quant/preview') {
      quantPreviewCalls++;
      const quantPayload = previewWithMissing
        ? {
            ...mockQuant,
            features: mockQuant.features.map((f, i) => ({
              ...f,
              candleSourceVenue: i === 0 ? 'okx' : null,
              candleSourceScope: i === 0 ? 'long_leg_reference_only' : 'unavailable',
              atr14hPct: i === 0 ? f.atr14hPct : null,
              volatilityParityWeightPct: i === 0 ? 100 : 0,
            })),
            quantCoverage: {
              total: 2,
              complete: 1,
              missingSymbols: [{ symbol: 'SOL', missingFields: ['atr14hPct'] }],
              affectedMetrics: ['volatilityParityWeightPct'],
              canRunLlm: false,
              blockingReasons: ['部分标的缺少必要量化数据（SOL）'],
            },
          }
        : {
            ...mockQuant,
            symbols: ['HYPER'],
            features: [{ ...mockQuant.features[0], candleSourceVenue: 'okx', candleSourceScope: 'long_leg_reference_only', volatilityParityWeightPct: 100 }],
            quantCoverage: { total: 1, complete: 1, missingSymbols: [], affectedMetrics: [], canRunLlm: true, blockingReasons: [] },
          };
      return route.fulfill({ json: { success: true, contractVersion: 2, quant: quantPayload, durationMs: 42 } });
    }
    if (url.pathname === '/api/market-boards/ai-analyze') {
      analyzeCalls++;
      try { lastAnalyzeBody = req.postDataJSON(); } catch { lastAnalyzeBody = null; }
      if (singleMode) {
        return route.fulfill({ json: { success: true, report: singleReport(singleMode) } });
      }
      if (fallback) {
        const quant = { ...mockQuant, features: mockQuant.features.map(row => ({
          ...row, vpPosition: '价格位于价值区(VA)内部 · 价值区上移 · POC 123.45',
          flowBias: '主动买盘偏强(失衡 +12.7%) · CVD背离(bullish)',
        })), correlation: { ...mockQuant.correlation, matrix: [[1, null], [null, 1]], highCorrelationPairs: [] },
          holdingsOverlap: { checked: false, coverage: 'unavailable', warningCount: 0 } };
        return route.fulfill({
          json: {
            success: true,
            report: {
              ...mockReport,
              ai: null,
              llmStatus: 'fallback_quant_only',
              llmFallbackCode: 'json_parse_error',
              llmFallbackStage: 'parse',
              llmBilledInvalid: true,
              storageFailed: true,
              quant,
            },
          },
        });
      }
      const sseBody = `event: quant\ndata: ${JSON.stringify({ stage: 'quant', quant: mockQuant })}\n\nevent: complete\ndata: ${JSON.stringify({ stage: 'complete', report: mockReport })}\n\n`;
      return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: sseBody });
    }
    return route.fulfill({ json: { success: true, logs: [], positions: [], trades: [], openOrders: [] } });
  });

  await page.addInitScript(() => {
    sessionStorage.setItem('auth_token', 'mock-tok');
    localStorage.setItem('auth_token', 'mock-tok');
  });

  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#boards-tab');

  // Verify tab-boards sits immediately before tab-scan
  const tabOrder = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('.main-tab-btn[data-tab]')).map((b) => b.getAttribute('data-tab'));
    return { boardsIdx: btns.indexOf('tab-boards'), scanIdx: btns.indexOf('tab-scan') };
  });
  assert.equal(tabOrder.boardsIdx + 1, tabOrder.scanIdx, 'tab-boards must be immediately before tab-scan');

  await page.evaluate(() => {
    document.body.removeAttribute('data-auth-locked');
    const ws = document.getElementById('dashboard-workspace');
    if (ws) ws.hidden = false;
  });

  assert.equal(boardRequests, 0, 'Idle boards must not start background requests');
  assert.deepEqual(boardAssets, { js: 0, css: 0 });
  await page.click('#boards-tab');
  await page.waitForSelector('#mb-load-retry');
  await page.waitForFunction(() => !document.head.querySelector('script[src*="/market-boards.js"],link[href*="/market-boards.css"]'));
  assert.equal(boardRequests, 0);
  const retrying = page.waitForRequest('**/market-boards.js?*');
  await page.click('#mb-load-retry');
  await retrying;
  await page.click('.main-tab-btn[data-tab="tab-dashboard"]');
  releaseScript();
  await page.waitForFunction(() => !!window.MarketBoards);
  assert.equal(boardRequests, 0, 'A late script must not activate a hidden board');
  await page.click('#boards-tab');
  await page.waitForSelector('#mb-table-body tr');
  assert.deepEqual(boardAssets, { js: 2, css: 2 });
  assert.ok(await page.locator('#mb-workspace-note').isVisible());
  assert.deepEqual([...boardVersions], [await page.getAttribute('html', 'data-asset-version')]);

  // Never pass a public or stale quote to the account drawer.
  await page.evaluate(() => {
    window.__realManualOpenDrawer = window.ManualOpenDrawer;
    window.drawerCalls = [];
    window.ManualOpenDrawer = { open: opts => window.drawerCalls.push(opts) };
  });
  await page.click('#mb-table-body [data-mb-open="SUI"]');
  await page.waitForFunction(() => window.drawerCalls.length === 1);
  assert.equal(await page.evaluate(() => window.drawerCalls[0].latestPrice), 4.25);
  assert.equal(await page.evaluate(() => window.drawerCalls[0].side), null, 'Board row open must not auto-guess side from 24h change');
  assert.equal(await page.evaluate(() => window.drawerCalls[0].requireDirectionConfirm), true);
  staleAccount = true;
  await page.click('#mb-table-body [data-mb-open="SUI"]');
  await page.waitForFunction(() => !window.QuantUI.ActionGuard.isBusy('boards-open-preview'));
  assert.equal(await page.evaluate(() => window.drawerCalls.length), 1);

  // Switch to cross-3-venue view and verify rows + independent entry/max spread sort headers render
  await page.click('[data-mb-scope="cross"]');
  await page.waitForFunction(() => document.querySelector('#mb-table-body')?.textContent?.includes('HYPER'));
  assert.equal(await page.locator('#mb-table-head th[data-sort="entryPriceSpreadBps"]').count(), 1);
  assert.equal(await page.locator('#mb-table-head th[data-sort="maxPriceSpreadBps"]').count(), 1);

  // Batch 03: Curated toggle + row detail expansion + read-only explain diagnostics + alternate direction + registry
  await page.click('#mb-view-mode-curated');
  await page.waitForFunction(() => document.querySelector('#mb-table-body')?.textContent?.includes('可复核'));
  await page.click('#mb-table-body [data-mb-expand]');
  await page.waitForSelector('.mb-detail-row');
  await page.waitForFunction(() => document.querySelector('.mb-detail-row')?.textContent?.includes('政策放行'));
  // Batch 05: On-demand raw public sentiment inside detail row
  await page.click('.mb-detail-row [data-mb-load-sentiment]');
  await page.waitForFunction(() => document.querySelector('.mb-detail-row')?.textContent?.includes('1.42'));
  assert.match(await page.locator('.mb-detail-row').textContent(), /全体账户多空比/);

  // Batch 05: Safe AST formula modal read-only preview (zero global write overlay!)
  await page.click('#mb-save-preset-btn');
  await page.waitForSelector('#mb-preset-modal.show');
  await page.selectOption('#mb-preset-formula-mode', 'expression');
  await page.fill('#mb-preset-expression-input', 'annualizedSpreadPct * 1');
  await page.click('#mb-preset-preview-btn');
  await page.waitForFunction(() => document.getElementById('mb-preset-preview-box')?.textContent?.includes('命中 2/2 标的'));
  const formulaPreviewOverlayHidden = await page.evaluate(() => {
    const ov = document.getElementById('global-overlay');
    return !ov || getComputedStyle(ov).display === 'none';
  });
  assert.equal(formulaPreviewOverlayHidden, true, '/presets/preview must not trigger global write overlay');
  await page.click('#mb-preset-save-cancel');
  await page.waitForFunction(() => !document.getElementById('mb-preset-modal')?.classList.contains('show'));
  assert.ok(explainCalls >= 2, 'Expanding row on active-covered cross leg must query observe + open explain');
  assert.match(await page.locator('.mb-detail-row').textContent(), /跨所策略未接入/);
  assert.match(await page.locator('.mb-detail-row').textContent(), /其余有向组合/);
  // A focused detail can still display an older SSE frame. Its exact ID must
  // never silently resolve to a new frame with the same candidate key.
  await page.evaluate(() => {
    const oldButton = document.querySelector('.mb-detail-row [data-mb-lock-alt]');
    oldButton.dataset.altSel = 'sel_deadbeef00001111';
    oldButton.click();
  });
  assert.deepEqual(await page.evaluate(() => window.MarketBoards.getState().basketEntries), []);
  await page.click('.mb-detail-row [data-mb-save-watch]');
  await page.waitForFunction(() => document.getElementById('mb-watch-count')?.textContent === '1');
  await page.click('.mb-detail-row [data-mb-register-row-manifest]');
  await page.waitForFunction(() => document.getElementById('mb-manifest-count')?.textContent === '2');
  await page.click('#mb-registry-section > summary');
  await page.click('#mb-watch-eval-btn');
  const watchOverlayHidden = await page.evaluate(() => {
    const ov = document.getElementById('global-overlay');
    return !ov || getComputedStyle(ov).display === 'none';
  });
  assert.equal(watchOverlayHidden, true, '/watchlist/evaluate must not trigger global write overlay');
  // Batch 04: Run forward evaluation from manifest (zero global overlay, read-only verdict, refuse cross->Binance Lab handoff)
  await page.click('#mb-manifests-box [data-mb-run-forward="mf_mock_001"]');
  await page.waitForFunction(() => document.getElementById('mb-research-run-result')?.textContent?.includes('待验证'));
  // Verify syncWriteGating keeps [data-mb-cancel-run] enabled even when config is read-only
  const cancelEnabledInReadOnly = await page.evaluate(() => {
    const host = document.getElementById('mb-research-run-result');
    const prevHtml = host.innerHTML;
    const prevLocked = document.documentElement.dataset.configLocked;
    host.innerHTML = '<button type="button" data-mb-cancel-run="brr_ro_test" data-readonly-exempt="1">取消</button>';
    document.documentElement.dataset.configLocked = '1';
    window.dispatchEvent(new CustomEvent('quant:config-readonly-change', { detail: { readOnly: true } }));
    const runFwdDisabled = Boolean(document.querySelector('#mb-manifests-box [data-mb-run-forward]')?.disabled);
    const cancelDisabled = Boolean(host.querySelector('[data-mb-cancel-run]')?.disabled);
    if (prevLocked === undefined) delete document.documentElement.dataset.configLocked;
    else document.documentElement.dataset.configLocked = prevLocked;
    window.dispatchEvent(new CustomEvent('quant:config-readonly-change', { detail: { readOnly: false } }));
    host.innerHTML = prevHtml;
    return { runFwdDisabled, cancelEnabled: !cancelDisabled };
  });
  assert.equal(cancelEnabledInReadOnly.runFwdDisabled, true, 'Write buttons must be disabled when read-only');
  assert.equal(cancelEnabledInReadOnly.cancelEnabled, true, 'Cancel research run button must stay enabled in read-only mode');
  const runOverlayHidden = await page.evaluate(() => {
    const ov = document.getElementById('global-overlay');
    return !ov || getComputedStyle(ov).display === 'none';
  });
  assert.equal(runOverlayHidden, true, '/board-research/runs must not trigger global write overlay');
  // Cross manifest handoff must refuse silently switching to Binance Quant Lab
  await page.click('#mb-manifests-box [data-mb-handoff-lab="mf_mock_001"]');
  const stillOnBoards = await page.evaluate(() => document.getElementById('tab-boards')?.classList.contains('active'));
  assert.equal(stillOnBoards, true, 'Cross-venue manifest must NOT silently switch to Binance Lab');

  // Real end-to-end Binance manifest handoff -> QuantLab -> cancel preserves draft -> confirm applies SOL,SUI (excluding watch ETH & non-ASCII 龙虾), zero auto-run, async history does NOT overwrite!
  await page.click('#mb-manifests-box [data-mb-handoff-lab="mf_mock_bin_002"]');
  await page.waitForSelector('#quant-ui-confirm-dialog[open]');
  const modalText = await page.locator('#quant-ui-confirm-dialog').textContent();
  assert.match(modalText, /SOL,SUI/, 'Prefill diff modal must show filtered ASCII positive-weight symbols');
  assert.match(modalText, /ETH/, 'Prefill diff modal must disclose excluded watch symbol');
  // Cancel first -> keeps original QuantLab draft
  await page.click('#quant-ui-confirm-cancel');
  await page.waitForFunction(() => !document.getElementById('quant-ui-confirm-dialog')?.open);
  const afterCancelVal = await page.locator('#ql-symbols').inputValue();
  assert.notEqual(afterCancelVal, 'SOL,SUI', 'Cancelling prefill modal must preserve existing draft');
  // Go back to Boards and click handoff again -> confirm -> updates #ql-symbols and survives delayed history load!
  await page.click('#boards-tab');
  await page.waitForSelector('#mb-manifests-box [data-mb-handoff-lab="mf_mock_bin_002"]');
  await page.click('#mb-manifests-box [data-mb-handoff-lab="mf_mock_bin_002"]');
  await page.waitForSelector('#quant-ui-confirm-dialog[open]');
  await page.click('#quant-ui-confirm-ok');
  await page.waitForFunction(() => !document.getElementById('quant-ui-confirm-dialog')?.open);
  await page.waitForTimeout(160);
  assert.equal(await page.locator('#ql-symbols').inputValue(), 'SOL,SUI', 'Confirmed prefill must update #ql-symbols and resist background history overwrite');
  assert.equal(quantLabAutoRunCalls, 0, 'LabHandoff must NEVER auto-run QuantLab');

  // Verify AppNav.go dispatches us_equity lab cleanly + one-time LabHandoff consume
  const handoffResult = await page.evaluate(async () => {
    window.QuantUI.AppNav.go({ tab: 'tab-intelligent-backtest', subTab: 'us_equity' });
    const eqPressed = document.getElementById('lab-us-equity')?.getAttribute('aria-pressed');
    const eqVisible = !document.getElementById('us-equity-lab')?.hidden;
    const refId = window.QuantUI.LabHandoff.stage({
      manifestId: 'mf_eq_1',
      targetLab: 'us_equity',
      symbols: ['NVDAUSDT', 'TSLAUSDT'],
      excludedItems: [{ symbol: 'AAPL', reason: 'watch' }],
    });
    const firstConsume = window.QuantUI.LabHandoff.consume(refId);
    const secondConsume = window.QuantUI.LabHandoff.consume(refId);
    return { eqPressed, eqVisible, firstSymbols: firstConsume?.symbols || null, secondConsume };
  });
  assert.equal(handoffResult.eqPressed, 'true', 'AppNav.go(us_equity) must activate #lab-us-equity');
  assert.equal(handoffResult.eqVisible, true, 'AppNav.go(us_equity) must unhide #us-equity-lab');
  assert.deepEqual(handoffResult.firstSymbols, ['NVDAUSDT', 'TSLAUSDT']);
  assert.equal(handoffResult.secondConsume, null, 'One-time handoff ticket must be deleted on consume');
  // Return to #tab-boards for remaining checks
  await page.click('#boards-tab');
  await page.waitForSelector('.mb-detail-row');
  // Verify en-US translation inside expanded detail row & registry panel has zero stray Chinese (excluding translate="no")
  await page.evaluate(() => {
    const picker = document.querySelector('[data-language-picker]');
    if (picker) { picker.value = 'en-US'; picker.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  const enDetailLeak = await page.evaluate(() => {
    const collectVisibleText = (root) => {
      let out = '';
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walk.nextNode())) {
        if (node.parentElement?.closest('[translate="no"]')) continue;
        out += ' ' + (node.textContent || '');
      }
      return out;
    };
    const detail = document.querySelector('.mb-detail-row');
    const reg = document.getElementById('mb-registry-section');
    const txt = (detail ? collectVisibleText(detail) : '') + ' ' + (reg ? collectVisibleText(reg) : '');
    return (txt.match(/\p{Script=Han}+/gu) || []);
  });
  assert.deepEqual(enDetailLeak, [], `en-US detail/registry leaked Chinese: ${JSON.stringify(enDetailLeak)}`);
  // Switch back to zh-CN and raw mode for subsequent checks
  await page.evaluate(() => {
    const picker = document.querySelector('[data-language-picker]');
    if (picker) { picker.value = 'zh-CN'; picker.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await page.click('#mb-view-mode-raw');
  await page.waitForFunction(() => document.querySelectorAll('.mb-detail-row').length === 0);

  // Pure quant preview ($0 LLM): partial missing data shows coverage banner + remove-missing-recompute + candleSourceVenue
  await page.click('#mb-quick-top3');
  await page.waitForFunction(() => document.getElementById('mb-basket-counter')?.textContent?.startsWith('2'));
  previewWithMissing = true;
  await page.click('#mb-quant-preview-btn');
  await page.waitForSelector('#mb-remove-missing-recompute');
  assert.equal(quantPreviewCalls, 1);
  assert.equal(analyzeCalls, 0, 'Pure quant preview must not call /ai-analyze');
  assert.match(await page.locator('#mb-ai-report-area').textContent(), /仅多腿参考/);
  const previewOverlayHidden = await page.evaluate(() => {
    const ov = document.getElementById('global-overlay');
    return !ov || getComputedStyle(ov).display === 'none';
  });
  assert.equal(previewOverlayHidden, true, 'global write overlay must not appear for /quant/preview');
  previewWithMissing = false;
  await page.click('#mb-remove-missing-recompute');
  await page.waitForFunction(() => document.getElementById('mb-basket-counter')?.textContent?.startsWith('1'));
  await page.waitForFunction(() => !document.getElementById('mb-remove-missing-recompute'));
  assert.equal(quantPreviewCalls, 2);

  // Re-select Top 3 -> run AI portfolio analysis (ensure selectionIds + manifestVersion=2 sent, no global overlay!)
  await page.click('#mb-quick-top3');
  await page.waitForFunction(() => document.getElementById('mb-basket-counter')?.textContent?.startsWith('2'));
  await page.click('#mb-ai-run-btn');
  await page.waitForFunction(() => document.getElementById('mb-ai-report-area')?.textContent?.includes('推荐 SOL'));
  assert.equal(analyzeCalls, 1);
  assert.deepEqual(lastAnalyzeBody?.selectionIds, ['sel_1111111111111111', 'sel_2222222222222222']);
  assert.equal(lastAnalyzeBody?.manifestVersion, 2);

  // Verify non-ASCII symbol manual add works consistently (no silent drop!)
  await page.fill('#mb-basket-add-input', '龙虾');
  await page.click('#mb-basket-add-btn');
  await page.waitForFunction(() => document.getElementById('mb-basket-chips')?.textContent?.includes('龙虾'));
  await page.click('[data-mb-rm="龙虾"]');
  await page.waitForFunction(() => !document.getElementById('mb-basket-chips')?.textContent?.includes('龙虾'));

  // Verify same-symbol different-direction replacement asks explicit modal confirmation (never silent overwrite)
  await page.click('[data-mb-board="cross_spread"]');
  await page.waitForSelector('#mb-table-body [data-selection-id="sel_3333333333333333"]');
  await page.click('#mb-table-body [data-mb-toggle="HYPER"]');
  await page.waitForSelector('#quant-ui-confirm-cancel', { state: 'visible' });
  await page.click('#quant-ui-confirm-cancel');
  assert.equal(await page.evaluate(() => window.MarketBoards.getState().basketEntries[0].selectionId), 'sel_1111111111111111');
  await page.click('[data-mb-board="cross_arb"]');
  await page.waitForSelector('#mb-table-body [data-selection-id="sel_1111111111111111"]');

  const overlayHidden = await page.evaluate(() => {
    const ov = document.getElementById('global-overlay');
    return !ov || getComputedStyle(ov).display === 'none';
  });
  assert.equal(overlayHidden, true, 'global write overlay must not appear for read-only /ai-analyze');

  const hasHeatmap = await page.locator('.mb-corr-grid .mb-corr-cell').count();
  assert.ok(hasHeatmap >= 9, '72H correlation heatmap must render');

  // Zero desktop overflow
  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(desktopOverflow <= 1, `Desktop overflow detected: ${desktopOverflow}px`);

  // Switch to en-US (must NOT trigger extra analyzeCalls)
  await page.evaluate(() => {
    const picker = document.querySelector('[data-language-picker]');
    if (picker) {
      picker.value = 'en-US';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  const enTitle = await page.locator('#mb-page-title').textContent();
  assert.equal(enTitle?.trim(), 'Realtime Market Boards & AI Portfolio');
  assert.equal(analyzeCalls, 1, 'Locale switch must never re-trigger AI analysis');

  for (const field of ['mb-search-input', 'mb-basket-add-input', 'mb-ai-custom-focus', 'mb-preset-name-input']) {
    assert.doesNotMatch(await page.getAttribute('#' + field, 'placeholder'), /\p{Script=Han}/u);
  }
  const fileEvent = page.waitForEvent('download');
  await page.click('#mb-export-md-btn');
  const file = await fileEvent;
  const markdown = readFileSync(await file.path(), 'utf8');
  assert.match(markdown, /^# Quant.AI Portfolio Analysis/);
  assert.match(markdown, /Quantitative snapshot/);
  assert.match(markdown, /推荐 SOL/);
  assert.doesNotMatch(markdown, /核心多头|运行模型|量化快照指标/);

  await page.waitForSelector('#mb-degraded-notice');
  assert.match(await page.locator('#mb-degraded-notice').textContent(), /12 bps/);
  for (const width of [1920, 1440, 1280, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await page.evaluate(() => {
      const byId = id => document.getElementById(id).getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        heights: ['mb-interval-select', 'mb-pause-btn', 'mb-refresh-btn', 'mb-save-preset-btn'].map(id => byId(id).height),
        aiButtons: ['mb-quant-preview-btn', 'mb-ai-run-btn', 'mb-ai-force-btn'].map(id => byId(id).height),
        clipped: ['mb-quant-preview-btn', 'mb-ai-run-btn', 'mb-ai-force-btn', 'mb-basket-add-btn'].filter(id => {
          const el = document.getElementById(id);
          return el.scrollWidth > el.clientWidth + 1 || byId(id).right > innerWidth;
        }),
      };
    });
    assert.ok(layout.overflow <= 1, JSON.stringify({width, layout}));
    assert.deepEqual(layout.clipped, [], JSON.stringify({width, layout}));
    for (const heights of [layout.heights, layout.aiButtons]) {
      assert.ok(Math.min(...heights) >= (width <= 768 ? 44 : 38) && Math.max(...heights) - Math.min(...heights) < 1, JSON.stringify({width, layout}));
    }
  }
  // Mobile 390px zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(mobileOverflow <= 1, `Mobile overflow detected: ${mobileOverflow}px`);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.selectOption('#mb-interval-select', '0');
  await page.waitForFunction(() => document.querySelector('#mb-live-badge').dataset.state === 'idle');
  const streamCount = streams;
  await page.click('#mb-save-preset-btn');
  assert.match(await page.inputValue('#mb-preset-name-input'), /Cross-3-Venue/);
  await page.fill('#mb-preset-name-input', 'My draft');
  for (const locale of ['zh-CN', 'en-US']) {
    await page.evaluate(next => {
      const picker = document.querySelector('[data-language-picker]');
      picker.value = next;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    }, locale);
    assert.equal(await page.inputValue('#mb-preset-name-input'), 'My draft');
  }
  await page.click('#mb-preset-save-cancel');
  // Config readonly lock disables save/delete custom preset write buttons
  await page.evaluate(() => {
    document.documentElement.dataset.configLocked = '1';
    window.dispatchEvent(new CustomEvent('quant:config-readonly-change', { detail: { readonly: true } }));
  });
  assert.equal(await page.locator('#mb-save-preset-btn').isDisabled(), true);
  assert.equal(await page.locator('[data-preset-del="sample"]').isDisabled(), true);
  assert.equal(await page.locator('#mb-watch-eval-btn').isDisabled(), true);
  assert.equal(await page.locator('#mb-obs-record-btn').isDisabled(), true);
  assert.equal(await page.locator('#mb-manifest-register-btn').isDisabled(), true);
  assert.equal(await page.locator('#mb-paper-simulate-btn').isDisabled(), true, 'paper simulate write button must lock in readonly mode');
  assert.equal(await page.locator('#mb-paper-preview-btn').isDisabled(), false, 'paper read-only preview button must remain enabled in readonly mode');
  // Exercise Paper Arb preview in readonly mode + en-US zero-CJK check
  await page.evaluate(() => { const d = document.getElementById('mb-paper-arb-section'); if (d) d.open = true; });
  await page.click('#mb-paper-preview-btn');
  await page.waitForFunction(() => document.getElementById('mb-paper-arb-result')?.textContent?.includes('Exact Zero-Residual Match'));
  const paperOverlayHidden = await page.evaluate(() => {
    const ov = document.getElementById('global-overlay');
    return !ov || getComputedStyle(ov).display === 'none';
  });
  assert.equal(paperOverlayHidden, true, 'global write overlay must not appear for /api/arb-paper/preview');
  const enPaperLeak = await page.evaluate(() => {
    const el = document.getElementById('mb-paper-arb-section');
    const txt = el ? el.innerText : '';
    return (txt.match(/\p{Script=Han}+/gu) || []);
  });
  assert.deepEqual(enPaperLeak, [], `en-US paper arb workbench leaked Chinese: ${JSON.stringify(enPaperLeak)}`);
  await page.evaluate(() => {
    delete document.documentElement.dataset.configLocked;
    window.dispatchEvent(new CustomEvent('quant:config-readonly-change', { detail: { readonly: false } }));
  });
  assert.equal(await page.locator('#mb-paper-simulate-btn').isDisabled(), false);
  await page.click('#mb-paper-simulate-btn');
  await page.waitForFunction(() => document.getElementById('mb-paper-arb-result')?.textContent?.includes('pr_mock_001'));
  // Exercise R1 Historical Replay from manifest card + verify en-US zero-CJK leak on replay result!
  await page.evaluate(() => { const d = document.getElementById('mb-registry-section'); if (d) d.open = true; });
  {
    await page.click('[data-mb-run-replay][data-replay-tier="R1"]');
    await page.waitForFunction(() => document.getElementById('mb-research-run-result')?.textContent?.includes('R1'));
    const replaySummary = await page.locator('#mb-research-run-result').innerText();
    assert.match(replaySummary, /2026-12-24 12:00/);
    assert.match(replaySummary, /-210 USDT/);
    assert.match(replaySummary, /Late extreme/);
    const enReplayLeak = await page.evaluate(() => {
      const box = document.getElementById('mb-research-run-result');
      if (!box) return [];
      let txt = '';
      const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walk.nextNode())) {
        if (n.parentElement?.closest('[translate="no"]')) continue;
        txt += ' ' + (n.textContent || '');
      }
      return (txt.match(/\p{Script=Han}+/gu) || []);
    });
    assert.deepEqual(enReplayLeak, [], `en-US R1 replay card leaked Chinese: ${JSON.stringify(enReplayLeak)}`);
  }
  await page.evaluate(() => {
    const d = document.getElementById('mb-paper-arb-section'); if (d) d.open = false;
    const r = document.getElementById('mb-registry-section'); if (r) r.open = false;
  });
  assert.equal(await page.locator('#mb-save-preset-btn').isDisabled(), false);
  await page.click('[data-preset-del="sample"]');
  await page.click('#quant-ui-confirm-cancel');
  assert.equal(deletes, 0);
  await page.click('[data-preset-del="sample"]');
  await page.click('#quant-ui-confirm-ok');
  await page.waitForSelector('[data-preset-del="sample"]', { state: 'detached' });
  assert.equal(deletes, 1);
  fallback = true;
  await page.click('#mb-ai-run-btn');
  await page.waitForFunction(() => document.querySelector('#mb-ai-report-area').textContent.includes('Insufficient correlation data'));
  assert.match(await page.locator('#mb-ai-report-area').textContent(), /Positions unavailable/);
  assert.match(await page.locator('#mb-ai-report-area').textContent(), /Value area rising · POC 123\.45/);
  assert.match(await page.locator('#mb-ai-report-area').textContent(), /Buyers dominant \(imbalance \+12\.7%\) · Bullish CVD divergence/);
  assert.match(await page.locator('#mb-ai-report-area').textContent(), /JSON parse error/);
  assert.match(await page.locator('#mb-ai-report-area').textContent(), /LLM billed but failed validation/);
  assert.match(await page.locator('#mb-ai-report-area').textContent(), /Failed to save report/);
  assert.equal(await page.locator('#mb-ai-report-area [data-mb-open]').count(), 0);

  delayNext = true;
  await page.click('[data-mb-scope="okx"]');
  await page.click('[data-mb-scope="binance"]');
  await page.waitForSelector('#mb-table-body [data-mb-open="SUI"]');
  await page.waitForTimeout(450);
  assert.equal(await page.locator('#mb-table-body [data-mb-open="SUI"]').count(), 1);
  await page.click('[data-mb-scope="okx"]');
  await page.waitForSelector('#mb-table-body [data-mb-toggle="SUI"]');
  assert.equal(await page.locator('#mb-table-body [data-mb-open]').count(), 0);
  await page.click('[data-mb-scope="binance"]');
  await page.waitForSelector('#mb-table-body [data-mb-open="SUI"]');
  await page.click('#mb-basket-clear-btn');
  await page.click('#mb-table-body [data-mb-toggle="SUI"]');
  staleAccount = false;
  for (const mode of ['expired', 'ioc', 'gtx']) {
    singleMode = mode;
    await page.click('#mb-ai-run-btn');
    await page.waitForFunction(name => document.querySelector('.mb-callout-headline')?.textContent === 'SUI ' + name, mode);
    assert.equal(await page.locator('#mb-ai-report-area [data-mb-open]').count(), mode === 'gtx' ? 1 : 0);
    assert.match(await page.locator('.mb-alloc-top').textContent(), /33\.3%/);
  }
  await page.click('#mb-ai-report-area [data-mb-open]');
  await page.waitForFunction(() => window.drawerCalls.length === 2);
  assert.equal(await page.evaluate(() => window.drawerCalls[1].executionType), 'limit');
  assert.equal(await page.evaluate(() => window.drawerCalls[1].side), 'long', 'AI report allocation retains explicit side');
  assert.equal(await page.evaluate(() => window.drawerCalls[1].requireDirectionConfirm), false);
  await page.selectOption('#mb-ai-history-select', mockReport.id);
  await page.waitForFunction(() => document.querySelector('.mb-callout-headline')?.textContent === 'SUI history');
  assert.equal(await page.locator('#mb-ai-report-area [data-mb-open]').count(), 0);
  assert.equal(await page.locator('#mb-remove-missing-recompute').count(), 0, 'historical report must not render remove-missing-recompute button');

  // Verify real ManualOpenDrawer requireDirectionConfirm safety (no short/long auto-fill when side === null)
  const drawerSafety = await page.evaluate(() => {
    const plans = [];
    window.monitor = { ...(window.monitor || {}), isLoggedIn: true, setManualOpenOrderPlan: (p) => plans.push(p) };
    // Re-load saved real ManualOpenDrawer reference captured before stubbing if available
    if (typeof window.__realManualOpenDrawer?.open !== 'function') return { skipped: true };
    window.__realManualOpenDrawer.open({ symbol: 'SUI', side: null, requireDirectionConfirm: true, latestPrice: 4.25 });
    const submitBefore = document.getElementById('mo-d-submit-btn')?.disabled;
    const activeSidesBefore = document.querySelectorAll('[data-mo-side].is-active').length;
    document.querySelector('[data-mo-sl-pct]')?.click();
    document.querySelector('[data-mo-tp-r]')?.click();
    document.querySelector('[data-mo-exec="limit"]')?.click();
    const slAfterNoSide = document.getElementById('mo-d-sl-input')?.value || '';
    const tpAfterNoSide = document.getElementById('mo-d-tp-input')?.value || '';
    const entryAfterNoSide = document.getElementById('mo-d-entry-input')?.value || '';
    const nonNullPlansBefore = plans.filter(Boolean).length;
    document.querySelector('[data-mo-side="long"]')?.click();
    const submitAfterLong = document.getElementById('mo-d-submit-btn')?.disabled;
    window.__realManualOpenDrawer.close();
    return { skipped: false, submitBefore, activeSidesBefore, slAfterNoSide, tpAfterNoSide, entryAfterNoSide, nonNullPlansBefore, submitAfterLong };
  });
  assert.equal(drawerSafety.skipped, false, 'real ManualOpenDrawer must be exercised');
  assert.equal(drawerSafety.submitBefore, true);
  assert.equal(drawerSafety.activeSidesBefore, 0);
  assert.equal(drawerSafety.slAfterNoSide, '');
  assert.equal(drawerSafety.tpAfterNoSide, '');
  assert.equal(drawerSafety.entryAfterNoSide, '');
  assert.equal(drawerSafety.nonNullPlansBefore, 0, 'chart must not draw directional plan before side chosen');
  assert.equal(drawerSafety.submitAfterLong, false);
  await page.click('[data-mb-board="us_equity"]');
  await page.waitForFunction(() => document.querySelector('#mb-basket-counter').textContent.startsWith('0'));
  assert.equal(await page.locator('[data-mb-mode="cross_arb"]').isDisabled(), true);
  assert.equal(streams, streamCount);
  Object.assign(mockHealth.binance, { stale: true, issue: 'spare_wait' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    document.body.removeAttribute('data-auth-locked');
    document.getElementById('dashboard-workspace').hidden = false;
  });
  await page.click('#boards-tab');
  await page.waitForSelector('#mb-table-body [data-mb-toggle="SUI"]');
  assert.equal(await page.inputValue('#mb-interval-select'), '0');
  assert.match(await page.locator('#mb-table-body').textContent(), /Semiconductors/);
  assert.match(await page.locator('#mb-health-badges').textContent(), /Waiting for spare quota/);
  assert.deepEqual(await page.evaluate(() => ['个股', '宽基ETF'].map(key => window.QuantI18n.t(key))),
    ['Individual stock', 'Broad-market ETF']);
  assert.equal(streams, streamCount);
  assert.equal(analyzeCalls, 5);
  // A successful HTTP reconciliation can still be financially incomplete.
  let checks = 0;
  await page.route(`${origin}/api/arb/**`, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const pos = { positionId: 'fixture', economicSymbol: 'SOL', longExchange: 'binance', shortExchange: 'okx',
      longConfirmedBaseQty: '0', shortConfirmedBaseQty: '0', positionStatus: 'FLAT_PENDING_ACCOUNTING', accountingStatus: 'PENDING_LATE_FILLS' };
    if (path === '/api/arb/positions/fixture/reconcile') {
      assert.deepEqual(req.postDataJSON(), { finalizeAccountingIfClean: true });
      checks++;
      if (checks === 4) return route.fulfill({ status: 404, json: { success: false, message: '套利组合不存在' } });
      if (checks === 3) return route.fulfill({ json: { success: true, data: {
        ...pos, positionStatus: 'CLOSED_RECONCILED', accountingStatus: 'RECONCILED',
      } } });
      return route.fulfill({ json: { success: true, coverage: 'partial', data: { ...pos,
        accountingCoverage: { positions: true, orders: true, fills: true, fees: false, funding: false, conflictFree: true },
      } } });
    }
    assert.equal(req.method(), 'GET');
    return route.fulfill({ json: { success: true, data: path === '/api/arb/positions' ? [pos] : path === '/api/arb/status' ? { mode: 'testnet' } : [] } });
  });
  await page.evaluate(async () => {
    window.arbToasts = [];
    window.monitor.showToast = (title, message, tone) => window.arbToasts.push({ title, message, tone });
    await window.ArbExecPanel.refresh();
  });
  for (const [locale, tone, match] of [
    ['en-US', 'warning', /fees.*funding/i], ['zh-CN', 'warning', /手续费.*资金费/], ['zh-CN', 'success', /核清结案/],
    ['en-US', 'error', /arbitrage position not found/i],
  ]) {
    await page.evaluate(next => {
      const picker = document.querySelector('[data-language-picker]');
      picker.value = next;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('[data-arb-reconcile="fixture"]').click();
    }, locale);
    await page.waitForFunction(() => !window.QuantUI.ActionGuard.isBusy('arb:reconcile:fixture') && window.arbToasts.length);
    const toast = await page.evaluate(() => window.arbToasts.pop());
    assert.equal(toast.tone, tone, toast.message);
    assert.match(toast.message, match);
    if (locale === 'en-US') assert.doesNotMatch(toast.message, /[\u4e00-\u9fff]/);
  }
  assert.equal(checks, 4);
  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
  console.log('PASS marketBoards.browser.mjs (desktop + mobile + zh-CN/en-US + SSE + AI 2-stage report)');
} finally {
  await browser.close();
}
