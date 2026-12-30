(() => {
    const root = document.getElementById('quant-lab-root');
    if (!root) return;

    const PRESETS = [
        {
            name: '4H 双引擎 3 年牛熊实盘最优',
            prompt: '回测过去3年（1095天）ETH,SOL,BNB,XRP,DOGE,ADA,ZEC 的 4H 双引擎协同（Keltner 2.2 突破 Chandelier 2.8ATR 追踪 + EMA20 被动 GTX + 30D 资金费率 Z>2.0 拥挤度拦截），共享最大并发4、同向≤3',
            config: {
                strategy: 'midterm_4h_dual_trend',
                symbols: ['ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'ZEC'],
                days: 1095, initialEquity: 300, riskPercent: 1.0, maxConcurrent: 4, maxSameSide: 3, folds: 6,
                minAdx: 22, minEr: 0.25, slAtrMult: 2.5, tpRMultiple: 4.0, ttlHours: 12, requireBtcMacro: true,
                keltnerMinEr: 0.20, keltnerMult: 2.2, keltnerTrailAtr: 2.8, keltnerMaxExtAtr: 0.6, keltnerMax48hMovePct: 10, fundingFilterMode: 'z_block', applyRealFunding: true,
                label: '4H 双引擎 3年牛熊（Keltner+EMA20+费率Z拦截）',
            },
        },
        {
            name: '4H 两年牛熊基准（单 EMA20）',
            prompt: '回测过去2年（730天）ETH,SOL,BNB,XRP,DOGE,ADA,ZEC 的 4H EMA20 趋势策略，ADX>=22，ER>=0.25，止损 2.5ATR，+2R 平半保本，余仓止盈 4R，TTL 12小时',
            config: {
                strategy: 'midterm_4h_ema20_gtx',
                symbols: ['ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'ZEC'],
                days: 730, initialEquity: 300, riskPercent: 1.0, maxConcurrent: 3, folds: 4,
                minAdx: 22, minEr: 0.25, slAtrMult: 2.5, tpRMultiple: 4.0, ttlHours: 12, requireBtcMacro: true,
                label: '4H 两年牛熊基准（+2R平半保本/4R）',
            },
        },
        {
            name: '15m 60天区间回归基准（无冷却）',
            prompt: '回测过去60天主流币的 15m 区间均值回归（RSI14<=26 / RSI7<=14 / 2h>=1.5% / GTX + Pure Exit），无冷却基准',
            config: {
                strategy: 'range_reversion_15m_gtx',
                symbols: ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'ZEC'],
                days: 60, initialEquity: 200, riskPercent: 1.0, maxConcurrent: 3, folds: 3,
                maxHourAdx: 22, rsi14Oversold: 26, rsi7Oversold: 14, min2hReturnPct: 1.5,
                rangeSlAtr: 1.5, rangeTargetAtr: 2.6, maxHoldingHours: 2, btcCascade1hPct: 1.0,
                postSlCooldownMinutes: 0, allowCounterTrend: true,
                label: '15m 60天区间回归基准',
            },
        },
        {
            name: '15m 实盘默认（止损后60m冷却）',
            prompt: '回测过去60天主流币 15m 区间回归实盘配置（止损后同向冷却 60 分钟，对比收益与 PF 提升）',
            config: {
                strategy: 'range_reversion_15m_gtx',
                symbols: ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'ZEC'],
                days: 60, initialEquity: 200, riskPercent: 1.0, maxConcurrent: 3, folds: 3,
                maxHourAdx: 22, rsi14Oversold: 26, rsi7Oversold: 14, min2hReturnPct: 1.5,
                rangeSlAtr: 1.5, rangeTargetAtr: 2.6, maxHoldingHours: 2, btcCascade1hPct: 1.0,
                postSlCooldownMinutes: 60, allowCounterTrend: true,
                label: '15m 实盘默认(冷却60m)',
            },
        },
    ];

    let initialized = false;
    let busy = false;
    let currentResult = null;
    let currentDiagnosis = null;
    let currentVerification = null;
    let currentAppliedAt = null;
    let currentApplyPreview = null;
    let baselineResult = null;
    let historyRuns = [];
    let historyFilterStrategy = 'all';
    let historyPage = 1;
    const HISTORY_PAGE_SIZE = 8;
    let busyTimer = null;
    let busyStartedAt = 0;
    let activeJob = null;
    let activeJobPollTimer = null;
    let activeJobElapsedTimer = null;

    function summarizeConfig(cfg) {
        if (!cfg) return '';
        const eq = cfg.initialEquity ?? 200;
        const days = cfg.days ?? '';
        const symCnt = Array.isArray(cfg.symbols) ? cfg.symbols.length : 0;
        if (cfg.strategy === 'midterm_4h_ema20_gtx' || cfg.strategy === 'midterm_4h_dual_trend') {
            const breakout = cfg.strategy === 'midterm_4h_dual_trend' ? ` · Keltner ER≥${cfg.keltnerMinEr ?? 0.20}` : '';
            return `本金 ${eq}U · 风险 ${cfg.riskPercent ?? 1}% · ${days}d/${symCnt}币 · ADX≥${cfg.minAdx ?? 22} · EMA20 ER≥${cfg.minEr ?? 0.25}${breakout} · SL ${cfg.slAtrMult ?? 2.5}ATR · TP ${cfg.tpRMultiple ?? 4}R`;
        }
        return `本金 ${eq}U · 风险 ${cfg.riskPercent ?? 1}% · ${days}d/${symCnt}币 · RSI14≤${cfg.rsi14Oversold ?? 26}/RSI7≤${cfg.rsi7Oversold ?? 14} · 2h≥${cfg.min2hReturnPct ?? 1.5}% · 冷却${cfg.postSlCooldownMinutes ?? 60}m`;
    }

    const el = (id) => document.getElementById(id);
    const make = (tag, cls, text) => {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined) node.textContent = String(text);
        return node;
    };

    function authHeaders(json = false) {
        const token = sessionStorage.getItem('auth_token');
        return {
            ...(json ? { 'Content-Type': 'application/json' } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        };
    }

    async function api(path, options = {}) {
        const resp = await fetch(path, {
            ...options,
            headers: { ...authHeaders(Boolean(options.body)), ...(options.headers || {}) },
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data.success === false) {
            throw new Error(data.message || `请求失败 (${resp.status})`);
        }
        return data;
    }

    function fmtDate(val) {
        if (!val) return '--';
        const d = new Date(val);
        if (Number.isNaN(d.getTime())) return '--';
        try {
            return d.toLocaleString(document.documentElement.lang, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai' });
        } catch {
            return d.toISOString().slice(5, 16);
        }
    }

    function fmtDay(val) {
        if (!val) return '--';
        return String(val).slice(0, 10);
    }

    function fmtSigned(val, suffix = '', digits = 2) {
        const n = Number(val);
        if (!Number.isFinite(n)) return '--';
        return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`;
    }

    function setStatus(text, tone = '') {
        const node = el('ql-status');
        if (!node) return;
        node.textContent = text;
        if (tone) node.dataset.tone = tone;
        else delete node.dataset.tone;
    }

    function showBusyOverlay(title, detail = '') {
        let overlay = el('ql-busy-overlay');
        if (!overlay) {
            overlay = make('div', 'ql-busy-overlay');
            overlay.id = 'ql-busy-overlay';
            overlay.dataset.customBusyOverlay = 'true';
            overlay.setAttribute('role', 'status');
            overlay.setAttribute('aria-live', 'polite');
            overlay.innerHTML = `
                <div class="ql-busy-card">
                    <div class="ql-busy-spinner" aria-hidden="true"></div>
                    <h4 id="ql-busy-title" class="ql-busy-title"></h4>
                    <p id="ql-busy-detail" class="ql-busy-detail"></p>
                    <span id="ql-busy-elapsed" class="ql-busy-elapsed">已耗时 0.0s</span>
                </div>
            `;
            document.body.append(overlay);
        }
        el('ql-busy-title').textContent = title || '处理中…';
        el('ql-busy-detail').textContent = detail || '';
        el('ql-busy-elapsed').textContent = '已耗时 0.0s';
        overlay.hidden = false;
        busyStartedAt = Date.now();
        if (busyTimer) clearInterval(busyTimer);
        busyTimer = setInterval(() => {
            const sec = ((Date.now() - busyStartedAt) / 1000).toFixed(1);
            const node = el('ql-busy-elapsed');
            if (node) node.textContent = `已耗时 ${sec}s`;
        }, 200);
    }

    function hideBusyOverlay() {
        if (busyTimer) {
            clearInterval(busyTimer);
            busyTimer = null;
        }
        const overlay = el('ql-busy-overlay');
        if (overlay) overlay.hidden = true;
    }

    function buildShell() {
        root.replaceChildren();
        root.innerHTML = `
            <header class="ql-header">
                <div class="ql-title-wrap">
                    <h2 class="ql-title">智能回测 · AI 量化实验室</h2>
                    <span class="ql-badge" data-tone="ok">实盘同源规则 · 磁盘缓存 · 按需调用 LLM</span>
                </div>
                <span class="ql-muted">真实 Binance 历史 K 线仿真（SL 优先保守撮合 + 多折牛熊样本外检验），不自动修改实盘配置</span>
            </header>

            <nav class="ql-flow-steps" aria-label="回测操作流程指引">
                <div class="ql-step is-active" data-ql-step="1"><span class="ql-step-num">1</span><div><strong>选策略 / 定参数</strong><small>点快捷预设、AI 生成或直接修改下方参数</small></div></div>
                <div class="ql-step" data-ql-step="2"><span class="ql-step-num">2</span><div><strong>运行真实回测</strong><small>$0 AI 费快速跑多折牛熊，检验收益与回撤</small></div></div>
                <div class="ql-step" data-ql-step="3"><span class="ql-step-num">3</span><div><strong>A/B 对比 & AI 诊断</strong><small>锁定基准对照实验，由 AI 排查过拟合风险</small></div></div>
                <div class="ql-step" data-ql-step="4"><span class="ql-step-num">4</span><div><strong>预览并应用实盘</strong><small>核对差异与稳健门槛后安全写入运行配置</small></div></div>
            </nav>

            <section aria-labelledby="ql-prompt-heading">
                <div class="ql-section-head">
                    <h3 id="ql-prompt-heading" class="ql-subtitle">第 1 步 · 快捷预设或 AI 自然语言生成（可选）</h3>
                    <span class="ql-muted">可直接点下方快捷预设，或输入想法让 LLM 自动填表；也可跳过本区直接调整下方参数</span>
                </div>
                <div class="ql-prompt-box">
                    <textarea id="ql-prompt" class="cyber-input ql-prompt-input" rows="2" placeholder="例如：回测过去1年 ETH/SOL/BNB 的 4H 趋势策略，看看把止盈调到 3.5R、ADX 调到 25 会不会更稳"></textarea>
                    <button type="button" id="ql-parse-btn" class="cyber-btn">AI 生成方案</button>
                </div>
                <div id="ql-presets" class="ql-presets"></div>
            </section>

            <section class="ql-section" aria-labelledby="ql-cfg-heading">
                <div class="ql-section-head">
                    <h3 id="ql-cfg-heading" class="ql-subtitle">回测参数配置</h3>
                    <span class="ql-muted" id="ql-strategy-desc">4H 中长线趋势回踩（EMA20/50/100/200 + ADX/ER + BTC 宏观滤网，1H 精度撮合）</span>
                </div>
                <div class="ql-form-grid">
                    <div class="ql-field ql-field-wide">
                        <label for="ql-strategy">策略引擎</label>
                        <select id="ql-strategy" class="cyber-input">
                            <option value="midterm_4h_dual_trend">4H 双引擎趋势协同（Keltner 突破 + EMA20 GTX + 费率滤网）</option>
                            <option value="midterm_4h_ema20_gtx">4H 中长线趋势回踩（EMA20 被动 GTX）</option>
                            <option value="range_reversion_15m_gtx">15m 短线区间均值回归（GTX + Pure Exit）</option>
                        </select>
                    </div>
                    <div class="ql-field ql-field-wide">
                        <label for="ql-symbols">币种池（逗号分隔，最多 12 个）</label>
                        <input id="ql-symbols" class="cyber-input" type="text" value="ETH,SOL,BNB,XRP,DOGE,ADA,ZEC" />
                    </div>
                    <div class="ql-field">
                        <label for="ql-days">回测天数</label>
                        <input id="ql-days" class="cyber-input" type="number" min="15" max="730" value="365" />
                    </div>
                    <div class="ql-field">
                        <label for="ql-equity">初始本金（USDT）</label>
                        <input id="ql-equity" class="cyber-input" type="number" min="50" max="100000" step="10" value="200" />
                    </div>
                    <div class="ql-field">
                        <label for="ql-risk">单笔风险（%）</label>
                        <input id="ql-risk" class="cyber-input" type="number" min="0.2" max="2.0" step="0.1" value="1.0" />
                    </div>
                    <div class="ql-field">
                        <label for="ql-concurrent">最大并发 / 分段折数</label>
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                            <input id="ql-concurrent" class="cyber-input" type="number" min="1" max="6" value="3" aria-label="最大并发数" />
                            <input id="ql-folds" class="cyber-input" type="number" min="2" max="6" value="4" aria-label="分段检验折数" />
                        </div>
                    </div>
                </div>

                <div id="ql-4h-fields" class="ql-form-grid" style="margin-top:12px;">
                    <div class="ql-field"><label for="ql-minAdx">4H EMA20 最低 ADX</label><input id="ql-minAdx" class="cyber-input" type="number" min="12" max="40" step="0.1" value="22" /></div>
                    <div class="ql-field" id="ql-keltner-er-field"><label for="ql-keltnerMinEr">4H Keltner 最低效率比</label><input id="ql-keltnerMinEr" class="cyber-input" type="number" min="0.05" max="0.6" step="0.01" value="0.20" /></div>
                    <div class="ql-field"><label for="ql-minEr">4H EMA20 最低效率比</label><input id="ql-minEr" class="cyber-input" type="number" min="0.05" max="0.6" step="0.01" value="0.25" /></div>
                    <div class="ql-field"><label for="ql-slAtrMult">止损倍数（×ATR）</label><input id="ql-slAtrMult" class="cyber-input" type="number" min="1.2" max="5.0" step="0.1" value="2.5" /></div>
                    <div class="ql-field"><label for="ql-tpRMultiple">止盈盈亏比（R）</label><input id="ql-tpRMultiple" class="cyber-input" type="number" min="1.5" max="6.0" step="0.1" value="4.0" /></div>
                    <div class="ql-field"><label for="ql-postTp1StopMode">TP1 平半后余仓止损</label><select id="ql-postTp1StopMode" class="cyber-input"><option value="breakeven">含费保本（默认）</option><option value="half_risk">收紧至 -0.5R</option><option value="keep_initial">保留原结构止损</option></select></div>
                    <div class="ql-field"><label for="ql-ttlHours">挂单 TTL（小时）</label><input id="ql-ttlHours" class="cyber-input" type="number" min="4" max="24" step="1" value="12" /></div>
                    <div class="ql-field ql-field-inline"><input id="ql-requireBtcMacro" type="checkbox" checked /><label for="ql-requireBtcMacro">顺 BTC 4H 宏观滤网</label></div>
                    <div class="ql-field ql-field-wide"><label for="ql-label">方案标签（可选）</label><input id="ql-label" class="cyber-input" type="text" placeholder="例如：4H 基准 / 止盈 3.5R 对照" /></div>
                </div>

                <div id="ql-15m-fields" class="ql-form-grid" style="margin-top:12px;" hidden>
                    <div class="ql-field"><label for="ql-maxHourAdx">1h 最高 ADX 上限</label><input id="ql-maxHourAdx" class="cyber-input" type="number" min="12" max="35" step="1" value="22" /></div>
                    <div class="ql-field"><label for="ql-rsi14Oversold">RSI(14) 超卖阈值</label><input id="ql-rsi14Oversold" class="cyber-input" type="number" min="15" max="40" step="1" value="26" /></div>
                    <div class="ql-field"><label for="ql-rsi7Oversold">RSI(7) 快周期超卖</label><input id="ql-rsi7Oversold" class="cyber-input" type="number" min="0" max="35" step="1" value="14" /></div>
                    <div class="ql-field"><label for="ql-min2hReturnPct">2h 急跌/急拉门槛（%）</label><input id="ql-min2hReturnPct" class="cyber-input" type="number" min="0" max="5.0" step="0.1" value="1.5" /></div>
                    <div class="ql-field"><label for="ql-rangeSlAtr">止损（×ATR）</label><input id="ql-rangeSlAtr" class="cyber-input" type="number" min="1.0" max="3.0" step="0.1" value="1.5" /></div>
                    <div class="ql-field"><label for="ql-rangeTargetAtr">目标止盈（×ATR）</label><input id="ql-rangeTargetAtr" class="cyber-input" type="number" min="1.5" max="4.5" step="0.1" value="2.6" /></div>
                    <div class="ql-field"><label for="ql-btcCascade1hPct">BTC 1h 瀑布保护（%）</label><input id="ql-btcCascade1hPct" class="cyber-input" type="number" min="0.4" max="3.0" step="0.1" value="1.0" /></div>
                    <div class="ql-field"><label for="ql-postSlCooldownMinutes">止损后同向冷却（分钟）</label><input id="ql-postSlCooldownMinutes" class="cyber-input" type="number" min="0" max="240" step="15" value="60" /></div>
                    <div class="ql-field"><label for="ql-maxHoldingHours">最长持仓（小时）</label><input id="ql-maxHoldingHours" class="cyber-input" type="number" min="1" max="6" step="0.5" value="2" /></div>
                    <div class="ql-field ql-field-inline"><input id="ql-allowCounterTrend" type="checkbox" checked /><label for="ql-allowCounterTrend">允许逆 1h 趋势接超卖/超买</label></div>
                </div>

                <div class="ql-actions">
                    <button type="button" id="ql-run-btn" class="cyber-btn">运行回测（$0 AI 费）</button>
                    <button type="button" id="ql-run-ai-btn" class="cyber-btn">运行并 AI 深度诊断</button>
                    <button type="button" id="ql-verify-btn" class="cyber-btn" data-readonly-exempt="1" disabled>严谨度检验（防前视 / 成本压测）</button>
                    <button type="button" id="ql-diagnose-btn" class="cyber-btn" disabled>仅对当前结果做 AI 诊断</button>
                    <button type="button" id="ql-apply-btn" class="cyber-btn" disabled>应用参数到实盘…</button>
                    <button type="button" id="ql-set-baseline-btn" class="cyber-btn" disabled>设为 A/B 对比基准</button>
                </div>
                <div id="ql-async-job-bar" class="ql-async-job-bar" hidden role="status" aria-live="polite">
                    <div class="ql-async-job-head">
                        <div class="ql-async-job-title-wrap">
                            <span class="ql-async-spinner" aria-hidden="true"></span>
                            <span id="ql-async-title" class="ql-async-job-title">后台异步任务执行中</span>
                            <span id="ql-async-badge" class="ql-badge" data-tone="ok">异步执行中</span>
                        </div>
                        <div class="ql-async-job-meta">
                            <span id="ql-async-pct" class="mono">0%</span>
                            <span id="ql-async-elapsed" class="mono">已耗时 0.0s</span>
                            <button type="button" id="ql-async-dismiss" class="cyber-btn ql-mini-btn" hidden>收起</button>
                        </div>
                    </div>
                    <div class="ql-progress-track" aria-hidden="true"><div id="ql-async-fill" class="ql-progress-fill"></div></div>
                    <div class="ql-async-job-foot">
                        <span id="ql-async-stage">任务已提交…</span>
                        <span id="ql-async-hint">可自由切换页签查看持仓/行情或浏览历史记录，完成后自动刷新并通知</span>
                    </div>
                </div>
                <p id="ql-status" class="ql-status-line" role="status" aria-live="polite">就绪：点击快捷方案或输入想法即可开始真实历史回测。</p>
            </section>

            <section id="ql-result-section" class="ql-section" hidden>
                <div class="ql-section-head">
                    <div class="ql-title-wrap">
                        <h3 class="ql-subtitle" id="ql-result-title">回测结果</h3>
                        <span id="ql-datasource-badge" class="ql-badge" data-tone="warn" hidden>测试网模拟盘数据</span>
                        <span id="ql-applied-badge" class="ql-badge" data-tone="ok" hidden>已应用到实盘</span>
                    </div>
                    <div class="ql-result-actions">
                        <span class="ql-muted" id="ql-result-meta"></span>
                        <button type="button" id="ql-export-csv-btn" class="cyber-btn ql-mini-btn">导出成交 CSV</button>
                        <button type="button" id="ql-export-json-btn" class="cyber-btn ql-mini-btn">导出报告 JSON</button>
                    </div>
                </div>
                <div id="ql-data-warning" class="ql-warn-box" style="margin-bottom:12px;" hidden></div>
                <div id="ql-compare-strip" class="ql-compare-strip" hidden></div>
                <div id="ql-kpi-grid" class="ql-kpi-grid"></div>
                <div class="ql-chart-box" style="margin-top:14px;">
                    <div class="ql-section-head" style="margin-bottom:6px;">
                        <span class="ql-muted">账户净值曲线（青线）与同期回撤</span>
                        <span class="ql-muted mono" id="ql-chart-range"></span>
                    </div>
                    <svg id="ql-chart-svg" class="ql-chart-svg" viewBox="0 0 900 190" preserveAspectRatio="none" role="img" aria-label="回测净值曲线"></svg>
                </div>

                <div class="ql-chart-box" style="margin-top:14px;">
                    <div class="ql-section-head" style="margin-bottom:10px;">
                        <span class="ql-muted">回测交易日历与月度收益矩阵</span>
                        <span class="ql-muted mono" id="ql-calendar-note"></span>
                    </div>
                    <div id="ql-calendar-mount"></div>
                </div>

                <div class="ql-two-col" style="margin-top:16px;">
                    <div>
                        <h4 class="ql-subtitle" style="margin-bottom:8px;">多折牛熊分段检验（Walk-Forward）</h4>
                        <div class="ql-table-wrap">
                            <table class="ql-table">
                                <thead><tr><th>折次</th><th>区间</th><th>BTC 走势</th><th class="ql-num">笔数</th><th class="ql-num">胜率</th><th class="ql-num">净收益</th><th class="ql-num">PF</th></tr></thead>
                                <tbody id="ql-folds-body"></tbody>
                            </table>
                        </div>
                    </div>
                    <div>
                        <h4 class="ql-subtitle" style="margin-bottom:8px;">逐币归因分析</h4>
                        <div class="ql-table-wrap">
                            <table class="ql-table">
                                <thead><tr><th>币种</th><th class="ql-num">笔数</th><th class="ql-num">胜率</th><th class="ql-num">净收益</th><th class="ql-num">PF</th></tr></thead>
                                <tbody id="ql-symbols-body"></tbody>
                            </table>
                        </div>
                    </div>
                </div>

                <div id="ql-verify-section" style="margin-top:16px;" hidden>
                    <h4 class="ql-subtitle" style="margin-bottom:8px;">严谨度验证（防前视截断检验 · 成本敏感度 · PSR）</h4>
                    <div id="ql-verify-card" class="ql-ai-card"></div>
                </div>

                <div id="ql-ai-section" style="margin-top:16px;" hidden>
                    <h4 class="ql-subtitle" style="margin-bottom:8px;">AI 量化诊断与反过拟合评审</h4>
                    <div id="ql-ai-card" class="ql-ai-card"></div>
                </div>

                <details class="quant-config-section" style="margin-top:14px;">
                    <summary>最近模拟成交明细（最多 60 笔）</summary>
                    <div class="ql-table-wrap" style="margin-bottom:12px;">
                        <table class="ql-table">
                            <thead><tr><th>开仓时间</th><th>币种</th><th>方向</th><th class="ql-num">入场</th><th class="ql-num">平仓</th><th>退出原因</th><th class="ql-num">净盈亏</th></tr></thead>
                            <tbody id="ql-trades-body"></tbody>
                        </table>
                    </div>
                </details>
            </section>

            <section class="ql-section" aria-labelledby="ql-history-heading">
                <div class="ql-section-head">
                    <div class="ql-title-wrap">
                        <h3 id="ql-history-heading" class="ql-subtitle">历史回测记录</h3>
                        <span id="ql-history-count" class="ql-muted mono">共 0 条</span>
                    </div>
                    <div class="ql-history-toolbar">
                        <select id="ql-history-filter" class="cyber-input ql-history-filter" aria-label="按策略筛选历史记录">
                            <option value="all">全部策略</option>
                            <option value="midterm_4h_dual_trend">仅 4H 双引擎</option>
                            <option value="midterm_4h_ema20_gtx">仅 4H EMA20</option>
                            <option value="range_reversion_15m_gtx">仅 15m 回归</option>
                        </select>
                        <button type="button" id="ql-history-prune" class="cyber-btn ql-mini-btn">清理未应用草稿</button>
                        <button type="button" id="ql-history-refresh" class="cyber-btn ql-mini-btn">刷新记录</button>
                    </div>
                </div>
                <div class="ql-table-wrap">
                    <table class="ql-table">
                        <thead><tr><th>时间</th><th>方案与参数摘要</th><th>策略</th><th class="ql-num">笔数</th><th class="ql-num">净收益</th><th class="ql-num">PF</th><th class="ql-num">回撤</th><th>多折</th><th>状态</th><th>操作</th></tr></thead>
                        <tbody id="ql-history-body"><tr><td colspan="10" class="ql-muted" style="text-align:center;padding:16px;">暂无历史记录</td></tr></tbody>
                    </table>
                </div>
                <div id="ql-history-pager" class="ql-history-pager" hidden>
                    <button type="button" id="ql-history-prev" class="cyber-btn ql-mini-btn">上一页</button>
                    <span id="ql-history-page-info" class="ql-muted mono">第 1 / 1 页</span>
                    <button type="button" id="ql-history-next" class="cyber-btn ql-mini-btn">下一页</button>
                </div>
            </section>

            <dialog id="ql-apply-dialog" class="ql-apply-dialog" aria-labelledby="ql-apply-dialog-title">
                <div class="ql-dialog-inner">
                    <div class="ql-dialog-head">
                        <h3 id="ql-apply-dialog-title">应用回测参数到实盘运行配置</h3>
                        <span id="ql-apply-gate-badge" class="ql-badge">校验中</span>
                    </div>
                    <p id="ql-apply-summary" class="ql-muted"></p>
                    <div id="ql-apply-warnings" class="ql-warn-box" hidden></div>
                    <div class="ql-table-wrap">
                        <table class="ql-table">
                            <thead><tr><th>参数项</th><th>当前实盘值</th><th>回测方案值</th><th>变更</th></tr></thead>
                            <tbody id="ql-apply-diff-body"></tbody>
                        </table>
                    </div>
                    <ul id="ql-apply-notes" class="ql-note-list"></ul>
                    <label class="ql-check-row"><input type="checkbox" id="ql-apply-ack" /><span>我已逐项核对以上参数差异，确认写入实盘运行配置（仅对后续新开仓/挂单生效，不影响已有持仓）。</span></label>
                    <label class="ql-check-row" id="ql-apply-force-wrap" hidden><input type="checkbox" id="ql-apply-force" /><span class="ql-warn">我已知悉当前回测存在上述稳健门槛风险提醒，仍确认强制应用该组参数。</span></label>
                    <p id="ql-apply-error" class="ql-status-line" data-tone="error" hidden></p>
                    <div class="ql-dialog-actions">
                        <button type="button" id="ql-apply-cancel" class="cyber-btn">取消</button>
                        <button type="button" id="ql-apply-confirm" class="cyber-btn" disabled>确认应用到实盘</button>
                    </div>
                </div>
            </dialog>
        `;

        // Render preset pills
        const presetBox = el('ql-presets');
        for (const p of PRESETS) {
            const btn = make('button', 'cyber-btn ql-preset-btn', p.name);
            btn.type = 'button';
            btn.addEventListener('click', () => {
                applyConfigToForm(p.config);
                if (el('ql-prompt')) el('ql-prompt').value = p.prompt;
                setStatus(`已载入预设「${p.name}」，点击「运行回测」或「运行并 AI 深度诊断」执行。`);
            });
            presetBox.append(btn);
        }

        el('ql-strategy').addEventListener('change', syncStrategyFields);
        el('ql-parse-btn').addEventListener('click', () => void handleParsePrompt());
        el('ql-run-btn').addEventListener('click', () => void handleRun(false));
        el('ql-run-ai-btn').addEventListener('click', () => void handleRun(true));
        el('ql-verify-btn').addEventListener('click', () => void handleVerifyCurrent());
        el('ql-diagnose-btn').addEventListener('click', () => void handleDiagnoseCurrent());
        el('ql-apply-btn').addEventListener('click', () => void handleOpenApplyPreview());
        el('ql-export-csv-btn').addEventListener('click', () => exportTradesCsv());
        el('ql-export-json-btn').addEventListener('click', () => exportReportJson());
        el('ql-apply-cancel').addEventListener('click', () => el('ql-apply-dialog')?.close());
        const syncApplyConfirmBtn = () => {
            const ack = Boolean(el('ql-apply-ack')?.checked);
            const needForce = Boolean(currentApplyPreview && !currentApplyPreview.passedQualityGate);
            const forceOk = !needForce || Boolean(el('ql-apply-force')?.checked);
            const hasChanges = (currentApplyPreview?.changedCount || 0) > 0;
            if (el('ql-apply-confirm')) el('ql-apply-confirm').disabled = !ack || !forceOk || !hasChanges;
        };
        el('ql-apply-ack').addEventListener('change', syncApplyConfirmBtn);
        el('ql-apply-force').addEventListener('change', syncApplyConfirmBtn);
        el('ql-apply-confirm').addEventListener('click', () => void handleConfirmApply());
        el('ql-set-baseline-btn').addEventListener('click', () => {
            if (!currentResult) return;
            baselineResult = currentResult;
            renderCompare();
            window.monitor?.showToast?.('智能回测', '已将当前结果设为 A/B 对比基准', 'success');
        });
        el('ql-history-refresh').addEventListener('click', () => void loadHistory());
        el('ql-history-filter').addEventListener('change', () => {
            historyFilterStrategy = el('ql-history-filter').value || 'all';
            historyPage = 1;
            renderHistory();
        });
        el('ql-history-prev').addEventListener('click', () => {
            if (historyPage > 1) { historyPage--; renderHistory(); }
        });
        el('ql-history-next').addEventListener('click', () => {
            historyPage++;
            renderHistory();
        });
        el('ql-history-prune').addEventListener('click', () => void handlePruneDrafts());
        el('ql-async-dismiss')?.addEventListener('click', () => {
            if (el('ql-async-job-bar')) el('ql-async-job-bar').hidden = true;
        });
        syncStrategyFields();
        updateFlowSteps();
    }

    function stopActiveJobTimers() {
        if (activeJobPollTimer) { clearTimeout(activeJobPollTimer); activeJobPollTimer = null; }
        if (activeJobElapsedTimer) { clearInterval(activeJobElapsedTimer); activeJobElapsedTimer = null; }
    }

    function renderAsyncJobBar(job) {
        const bar = el('ql-async-job-bar');
        if (!bar) return;
        if (!job) {
            bar.hidden = true;
            return;
        }
        bar.hidden = false;
        const state = job.status === 'done' ? 'done' : job.status === 'error' ? 'error' : 'running';
        bar.dataset.state = state;
        const pct = Math.max(0, Math.min(100, Math.round(Number(job.progressPct ?? (state === 'done' ? 100 : 10)))));
        if (el('ql-async-title')) el('ql-async-title').textContent = job.title || '后台异步任务';
        const badge = el('ql-async-badge');
        if (badge) {
            badge.textContent = state === 'done' ? '已完成' : state === 'error' ? '执行失败' : '后台异步执行中';
            badge.dataset.tone = state === 'done' ? 'ok' : state === 'error' ? 'error' : 'warn';
        }
        if (el('ql-async-pct')) el('ql-async-pct').textContent = `${pct}%`;
        if (el('ql-async-fill')) el('ql-async-fill').style.width = `${pct}%`;
        if (el('ql-async-stage')) el('ql-async-stage').textContent = state === 'error' ? (job.message || '任务执行失败') : (job.stage || '执行中…');
        if (el('ql-async-hint')) {
            el('ql-async-hint').textContent = state === 'running'
                ? '可自由切换页签查看持仓/行情或浏览历史记录，完成后自动刷新并通知'
                : state === 'done'
                    ? '结果已自动载入下方报告区'
                    : '请检查参数或稍后重试';
        }
        if (el('ql-async-dismiss')) el('ql-async-dismiss').hidden = state === 'running';
        const elapsedMs = Number.isFinite(Number(job.elapsedMs)) ? Number(job.elapsedMs) : (Date.now() - (job.startedAt || Date.now()));
        if (el('ql-async-elapsed')) el('ql-async-elapsed').textContent = `已耗时 ${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s`;
        if (window.QuantI18n?.apply) window.QuantI18n.apply(bar);
    }

    function applyCompletedAsyncJob(job) {
        if (job.kind === 'run' && job.result) {
            currentResult = job.result;
            currentDiagnosis = job.aiDiagnosis || null;
            currentVerification = null;
            currentAppliedAt = null;
            renderResult();
            renderVerification();
            void loadHistory();
            setStatus(`回测完成（耗时 ${(job.result.durationMs / 1000).toFixed(1)}s，缓存命中 ${job.result.dataWindow.cachedSymbols} 币种 / 新拉取 ${job.result.dataWindow.fetchedSymbols} 币种）。`, 'ok');
            window.monitor?.showToast?.('智能回测', `完成 ${job.result.summary.trades} 笔仿真，净收益 ${fmtSigned(job.result.summary.netPnlUsdt, ' U')}`, 'success');
        } else if (job.kind === 'verify' && job.verification) {
            currentVerification = job.verification;
            renderVerification();
            const lh = currentVerification?.lookahead;
            const cs = currentVerification?.costSensitivity;
            const lhText = lh?.status === 'clean' ? '防前视通过' : lh?.status === 'mismatch' ? '发现前视偏移' : '样本不足';
            setStatus(`严谨度验证完成：${lhText} · 2x成本${cs?.survivesStress20x ? '存活' : '承压'}。`, lh?.status === 'mismatch' ? 'error' : 'ok');
            window.monitor?.showToast?.('严谨度验证', `${lhText} · 2.0x 成本${cs?.survivesStress20x ? '仍盈利' : '承压'}`, lh?.status === 'mismatch' ? 'warning' : 'success');
        } else if (job.kind === 'diagnose' && job.aiDiagnosis) {
            currentDiagnosis = job.aiDiagnosis;
            renderDiagnosis();
            void loadHistory();
            setStatus('AI 诊断完成。', 'ok');
            window.monitor?.showToast?.('AI 诊断', job.aiDiagnosis?.headline || '诊断已完成', 'success');
        }
    }

    function trackAsyncJob(initialJob) {
        stopActiveJobTimers();
        const startedAtLocal = Date.now() - Math.max(0, Number(initialJob.elapsedMs || 0));
        activeJob = { ...initialJob, startedAt: startedAtLocal };
        setBusy(true);
        renderAsyncJobBar(activeJob);

        activeJobElapsedTimer = setInterval(() => {
            if (!activeJob || activeJob.status !== 'running') return;
            const node = el('ql-async-elapsed');
            if (node) node.textContent = `已耗时 ${((Date.now() - startedAtLocal) / 1000).toFixed(1)}s`;
        }, 250);

        const poll = async () => {
            if (!activeJob) return;
            try {
                const data = await api(`/api/quant-lab/jobs/${encodeURIComponent(activeJob.jobId)}`);
                activeJob = { ...activeJob, ...data, startedAt: startedAtLocal };
                renderAsyncJobBar(activeJob);
                if (data.status === 'done') {
                    stopActiveJobTimers();
                    setBusy(false);
                    applyCompletedAsyncJob(data);
                    return;
                }
                if (data.status === 'error') {
                    stopActiveJobTimers();
                    setBusy(false);
                    const errMsg = data.message || '后台任务执行失败';
                    setStatus(`任务执行失败：${errMsg}`, 'error');
                    window.monitor?.showToast?.(activeJob.title || '智能回测', errMsg, 'error');
                    return;
                }
            } catch (err) {
                stopActiveJobTimers();
                setBusy(false);
                activeJob = { ...activeJob, status: 'error', message: err.message };
                renderAsyncJobBar(activeJob);
                setStatus(`轮询任务状态失败：${err.message}`, 'error');
                return;
            }
            activeJobPollTimer = setTimeout(() => void poll(), 700);
        };
        activeJobPollTimer = setTimeout(() => void poll(), 600);
    }

    async function syncActiveJob() {
        try {
            const data = await api('/api/quant-lab/jobs');
            if (data.activeJob && data.activeJob.status === 'running') {
                if (!activeJob || activeJob.jobId !== data.activeJob.jobId || !activeJobPollTimer) {
                    trackAsyncJob(data.activeJob);
                }
            }
        } catch {
            // Ignore when unauthenticated or endpoint unavailable
        }
    }

    function updateFlowSteps() {
        const activeStep = currentAppliedAt ? 4 : (currentDiagnosis || baselineResult) ? 4 : currentResult ? 3 : 1;
        root.querySelectorAll('[data-ql-step]').forEach((node) => {
            const step = Number(node.getAttribute('data-ql-step'));
            node.classList.toggle('is-active', step === activeStep);
            node.classList.toggle('is-done', step < activeStep);
        });
    }

    async function handlePruneDrafts() {
        if (busy) return;
        const removable = historyRuns.filter((r) => !r.appliedAt && r.id !== currentResult?.id).length;
        if (removable === 0) {
            window.monitor?.showToast?.('历史记录', '没有可清理的未应用草稿记录', 'success');
            return;
        }
        setBusy(true);
        showBusyOverlay('正在清理未应用回测草稿', `将保留已应用到实盘与当前查看的方案，清理其余 ${removable} 条实验草稿…`);
        try {
            const data = await api('/api/quant-lab/runs/prune', {
                method: 'POST',
                body: JSON.stringify({ keepApplied: true, keepRunId: currentResult?.id || null }),
            });
            historyPage = 1;
            await loadHistory();
            window.monitor?.showToast?.('历史记录', data.message || `已清理 ${data.deletedCount || 0} 条草稿`, 'success');
        } catch (err) {
            window.monitor?.showToast?.('历史记录', `清理失败：${err.message}`, 'error');
        } finally {
            hideBusyOverlay();
            setBusy(false);
        }
    }

    async function handleCompareWithRun(id, event) {
        event?.stopPropagation?.();
        if (busy) return;
        try {
            const data = await api(`/api/quant-lab/runs/${encodeURIComponent(id)}`);
            baselineResult = data.result;
            renderCompare();
            updateFlowSteps();
            window.monitor?.showToast?.('A/B 对比', `已将「${baselineResult.config.label || id.slice(-6)}」设为对比基准`, 'success');
        } catch (err) {
            window.monitor?.showToast?.('A/B 对比', `加载基准失败：${err.message}`, 'error');
        }
    }

    function syncStrategyFields() {
        const strategy = el('ql-strategy')?.value || 'midterm_4h_dual_trend';
        const is4h = strategy === 'midterm_4h_ema20_gtx' || strategy === 'midterm_4h_dual_trend';
        const isDual = strategy === 'midterm_4h_dual_trend';
        if (el('ql-keltner-er-field')) el('ql-keltner-er-field').hidden = !isDual;
        if (el('ql-4h-fields')) el('ql-4h-fields').hidden = !is4h;
        if (el('ql-15m-fields')) el('ql-15m-fields').hidden = is4h;
        if (el('ql-strategy-desc')) {
            el('ql-strategy-desc').textContent = isDual
                ? '4H 双引擎协同（Keltner 2.2 突破 Chandelier 2.8ATR + EMA20 被动 GTX + 真实 8h 资金费率现金流与 30D Z-Score 拥挤度拦截）'
                : is4h
                    ? '4H 中长线趋势回踩（EMA20/50/100/200 + ADX/ER + BTC 宏观滤网，1H 精度撮合）'
                    : '15m 短线区间均值回归（RSI14/7 + 2h 过冲 + BTC 瀑布保护 + Maker 12bps + Pure Exit）';
        }
        const daysInput = el('ql-days');
        if (daysInput) {
            daysInput.min = is4h ? '60' : '15';
            daysInput.max = is4h ? '1095' : '90';
            const cur = Number(daysInput.value);
            if (is4h && cur < 60) daysInput.value = isDual ? '1095' : '365';
            if (!is4h && cur > 90) daysInput.value = '60';
        }
    }

    function applyConfigToForm(cfg, opts = {}) {
        if (!cfg) return;
        if (cfg.strategy && el('ql-strategy')) el('ql-strategy').value = cfg.strategy;
        syncStrategyFields();
        const keepSymbols = Boolean(opts.preserveSymbols);
        if (!keepSymbols && Array.isArray(cfg.symbols) && el('ql-symbols')) el('ql-symbols').value = cfg.symbols.join(',');
        const setVal = (id, v) => { if (v !== undefined && v !== null && el(id)) el(id).value = String(v); };
        setVal('ql-days', cfg.days);
        setVal('ql-equity', cfg.initialEquity);
        setVal('ql-risk', cfg.riskPercent);
        setVal('ql-concurrent', cfg.maxConcurrent);
        setVal('ql-folds', cfg.folds);
        setVal('ql-minAdx', cfg.minAdx);
        setVal('ql-minEr', cfg.minEr);
        setVal('ql-slAtrMult', cfg.slAtrMult);
        setVal('ql-keltnerMinEr', cfg.keltnerMinEr ?? 0.20);
        setVal('ql-tpRMultiple', cfg.tpRMultiple ?? 4);
        setVal('ql-postTp1StopMode', cfg.postTp1StopMode || 'breakeven');
        setVal('ql-ttlHours', cfg.ttlHours);
        if (cfg.requireBtcMacro !== undefined && el('ql-requireBtcMacro')) el('ql-requireBtcMacro').checked = Boolean(cfg.requireBtcMacro);
        setVal('ql-maxHourAdx', cfg.maxHourAdx);
        setVal('ql-rsi14Oversold', cfg.rsi14Oversold);
        setVal('ql-rsi7Oversold', cfg.rsi7Oversold);
        setVal('ql-min2hReturnPct', cfg.min2hReturnPct);
        setVal('ql-rangeSlAtr', cfg.rangeSlAtr);
        setVal('ql-rangeTargetAtr', cfg.rangeTargetAtr);
        setVal('ql-btcCascade1hPct', cfg.btcCascade1hPct);
        setVal('ql-postSlCooldownMinutes', cfg.postSlCooldownMinutes);
        setVal('ql-maxHoldingHours', cfg.maxHoldingHours);
        if (cfg.allowCounterTrend !== undefined && el('ql-allowCounterTrend')) el('ql-allowCounterTrend').checked = Boolean(cfg.allowCounterTrend);
        setVal('ql-label', cfg.label || '');
    }

    function readConfigFromForm() {
        const strategy = el('ql-strategy').value;
        const symbols = String(el('ql-symbols').value || '').split(/[,;\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
        const common = {
            strategy,
            symbols,
            days: Number(el('ql-days').value),
            initialEquity: Number(el('ql-equity').value),
            riskPercent: Number(el('ql-risk').value),
            maxConcurrent: Number(el('ql-concurrent').value),
            folds: Number(el('ql-folds').value),
            label: String(el('ql-label').value || '').trim(),
        };
        if (strategy === 'midterm_4h_ema20_gtx' || strategy === 'midterm_4h_dual_trend') {
            return {
                ...common,
                minAdx: Number(el('ql-minAdx').value),
                minEr: Number(el('ql-minEr').value),
                slAtrMult: Number(el('ql-slAtrMult').value),
                tpRMultiple: Number(el('ql-tpRMultiple').value),
                postTp1StopMode: el('ql-postTp1StopMode')?.value || 'breakeven',
                ttlHours: Number(el('ql-ttlHours').value),
                requireBtcMacro: Boolean(el('ql-requireBtcMacro').checked),
                ...(strategy === 'midterm_4h_dual_trend'
                    ? { maxSameSide: 3, keltnerMinEr: Number(el('ql-keltnerMinEr').value), keltnerMult: 2.2, keltnerTrailAtr: 2.8, keltnerMaxExtAtr: 0.6, keltnerMax48hMovePct: 10, fundingFilterMode: 'z_block', applyRealFunding: true }
                    : {}),
            };
        }
        return {
            ...common,
            maxHourAdx: Number(el('ql-maxHourAdx').value),
            rsi14Oversold: Number(el('ql-rsi14Oversold').value),
            rsi7Oversold: Number(el('ql-rsi7Oversold').value),
            min2hReturnPct: Number(el('ql-min2hReturnPct').value),
            rangeSlAtr: Number(el('ql-rangeSlAtr').value),
            rangeTargetAtr: Number(el('ql-rangeTargetAtr').value),
            btcCascade1hPct: Number(el('ql-btcCascade1hPct').value),
            postSlCooldownMinutes: Number(el('ql-postSlCooldownMinutes').value),
            maxHoldingHours: Number(el('ql-maxHoldingHours').value),
            allowCounterTrend: Boolean(el('ql-allowCounterTrend').checked),
        };
    }

    function setBusy(next) {
        busy = next;
        for (const id of ['ql-parse-btn', 'ql-run-btn', 'ql-run-ai-btn', 'ql-verify-btn', 'ql-diagnose-btn', 'ql-apply-btn']) {
            const btn = el(id);
            if (!btn) continue;
            if (id === 'ql-verify-btn' || id === 'ql-diagnose-btn' || id === 'ql-apply-btn') btn.disabled = next || !currentResult;
            else btn.disabled = next;
        }
    }

    async function handleParsePrompt() {
        const prompt = String(el('ql-prompt')?.value || '').trim();
        if (!prompt) {
            window.monitor?.showToast?.('AI 方案生成', '请先输入自然语言回测想法。', 'error');
            el('ql-prompt')?.focus();
            return;
        }
        setBusy(true);
        setStatus('正在调用 LLM 解析回测方案…');
        showBusyOverlay('正在调用 LLM 解析回测方案', '结合实盘策略边界校验将自然语言转为合法回测配置（不会编造收益结果）…');
        try {
            const data = await api('/api/quant-lab/parse-prompt', {
                method: 'POST',
                body: JSON.stringify({ prompt, currentConfig: readConfigFromForm() }),
            });
            applyConfigToForm(data.config);
            const tag = data.source === 'llm' ? `LLM (${data.model || 'AI'})` : '规则回退';
            setStatus(`[${tag}] ${data.explanation}${data.warning ? `（注：${data.warning}）` : ''}`, 'ok');
            window.monitor?.showToast?.('AI 方案生成', data.explanation, 'success');
        } catch (err) {
            setStatus(`方案解析失败：${err.message}`, 'error');
            window.monitor?.showToast?.('AI 方案生成', err.message, 'error');
        } finally {
            hideBusyOverlay();
            setBusy(false);
        }
    }

    async function handleRun(withAiDiagnosis, overrideConfig = null) {
        if (busy) return;
        const config = overrideConfig || readConfigFromForm();
        if (overrideConfig) applyConfigToForm(overrideConfig);
        if (currentResult && !baselineResult) baselineResult = currentResult;
        setBusy(true);
        setStatus(withAiDiagnosis ? '已提交后台异步回测与 AI 诊断任务，可自由切换页面…' : '已提交后台异步历史回测任务，可自由切换页面…');
        try {
            const data = await api('/api/quant-lab/run', {
                method: 'POST',
                body: JSON.stringify({ config, withAiDiagnosis, async: true }),
            });
            if (data.async && data.jobId) {
                trackAsyncJob(data);
                return;
            }
            applyCompletedAsyncJob({ kind: 'run', result: data.result, aiDiagnosis: data.aiDiagnosis });
            setBusy(false);
        } catch (err) {
            setStatus(`回测执行失败：${err.message}`, 'error');
            window.monitor?.showToast?.('智能回测', err.message, 'error');
            setBusy(false);
        }
    }

    async function handleVerifyCurrent() {
        if (busy || !currentResult) return;
        setBusy(true);
        setStatus('已提交后台异步严谨度检验任务（60% 防前视 + 1.0x/1.5x/2.0x 成本压测），可自由切换页面…');
        try {
            const data = await api('/api/quant-lab/verify', {
                method: 'POST',
                body: JSON.stringify({ runId: currentResult.id, async: true }),
            });
            if (data.async && data.jobId) {
                trackAsyncJob(data);
                return;
            }
            applyCompletedAsyncJob({ kind: 'verify', verification: data.verification });
            setBusy(false);
        } catch (err) {
            setStatus(`严谨度验证失败：${err.message}`, 'error');
            window.monitor?.showToast?.('严谨度验证', err.message, 'error');
            setBusy(false);
        }
    }

    function renderVerification() {
        const sec = el('ql-verify-section');
        const card = el('ql-verify-card');
        if (!sec || !card) return;
        if (!currentVerification) {
            sec.hidden = true;
            return;
        }
        sec.hidden = false;
        card.replaceChildren();
        const { lookahead: lh, costSensitivity: cs, checkedAt } = currentVerification;
        const lhMeta = {
            clean: { text: '防前视截断：通过（零偏移）', tone: 'ok' },
            mismatch: { text: `防前视截断：发现偏移（${(lh?.mismatches || []).length} 处）`, tone: 'error' },
            inconclusive: { text: '防前视截断：样本不足', tone: 'warn' },
        }[lh?.status] || { text: '防前视截断：未知', tone: '' };

        const head = make('div', 'ql-section-head');
        const badges = make('div', 'ql-title-wrap');
        const b1 = make('span', 'ql-badge', lhMeta.text); b1.dataset.tone = lhMeta.tone;
        const b2 = make('span', 'ql-badge', cs?.survivesStress15x ? '1.5x 成本压测：存活' : '1.5x 成本压测：承压');
        b2.dataset.tone = cs?.survivesStress15x ? 'ok' : 'warn';
        const b3 = make('span', 'ql-badge', cs?.survivesStress20x ? '2.0x 成本压测：存活' : '2.0x 成本压测：承压');
        b3.dataset.tone = cs?.survivesStress20x ? 'ok' : 'warn';
        badges.append(b1, b2, b3);
        head.append(badges, make('span', 'ql-muted', fmtDate(checkedAt)));
        card.append(head);

        const summaryLine = make(
            'p',
            'ql-muted',
            `截断比例 ${Math.round((lh?.cutFraction ?? 0.6) * 100)}%（截断前全量 ${lh?.fullTradesBeforeCut ?? 0} 笔 / 截断重跑 ${lh?.truncatedTradesBeforeCut ?? 0} 笔，最大净值差 ${Number(lh?.maxEquityDiff ?? 0).toFixed(4)} U）` +
                (cs?.degradationPct20x != null ? ` · 2.0x 成本下收益衰减 ${cs.degradationPct20x}%` : ''),
        );
        card.append(summaryLine);

        if (Array.isArray(lh?.mismatches) && lh.mismatches.length) {
            const ul = make('ul', 'ql-note-list');
            for (const m of lh.mismatches) ul.append(make('li', 'ql-neg', m.detail || JSON.stringify(m)));
            card.append(ul);
        }

        const wrap = make('div', 'ql-table-wrap');
        const table = make('table', 'ql-table');
        table.innerHTML = '<thead><tr><th>成本乘数</th><th class="ql-num">笔数</th><th class="ql-num">胜率</th><th class="ql-num">净收益</th><th class="ql-num">收益率</th><th class="ql-num">PF</th><th class="ql-num">最大回撤</th><th class="ql-num">PSR 显著性</th></tr></thead>';
        const tbody = make('tbody');
        for (const pt of cs?.points || []) {
            const tr = make('tr');
            tr.append(
                make('td', 'mono', `${Number(pt.costMultiplier).toFixed(1)}x`),
                make('td', 'ql-num', pt.trades),
                make('td', 'ql-num', `${Number(pt.winRatePct).toFixed(1)}%`),
                make('td', `ql-num ${pt.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(pt.netPnlUsdt, ' U')),
                make('td', `ql-num ${pt.returnPct >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(pt.returnPct, '%', 1)),
                make('td', 'ql-num', Number(pt.profitFactor).toFixed(2)),
                make('td', 'ql-num', `-${Number(pt.maxDrawdownPct).toFixed(1)}%`),
                make('td', `ql-num ${pt.psr >= 0.8 ? 'ql-pos' : pt.psr >= 0.5 ? '' : 'ql-neg'}`, `${(Number(pt.psr) * 100).toFixed(1)}%`),
            );
            tbody.append(tr);
        }
        table.append(tbody);
        wrap.append(table);
        card.append(wrap);
        if (window.QuantI18n?.apply) window.QuantI18n.apply(sec);
    }

    async function handleDiagnoseCurrent() {
        if (busy || !currentResult) return;
        setBusy(true);
        setStatus('已提交后台异步 AI 诊断任务，可自由切换页面…');
        try {
            const data = await api('/api/quant-lab/diagnose', {
                method: 'POST',
                body: JSON.stringify({ runId: currentResult.id, async: true }),
            });
            if (data.async && data.jobId) {
                trackAsyncJob(data);
                return;
            }
            applyCompletedAsyncJob({ kind: 'diagnose', aiDiagnosis: data.aiDiagnosis });
            setBusy(false);
        } catch (err) {
            setStatus(`AI 诊断失败：${err.message}`, 'error');
            window.monitor?.showToast?.('AI 诊断', err.message, 'error');
            setBusy(false);
        }
    }

    async function handleOpenApplyPreview() {
        if (busy || !currentResult) return;
        setBusy(true);
        showBusyOverlay('正在比对实盘运行配置', '核验当前回测参数与线上实盘参数差异及稳健门槛…');
        try {
            const data = await api('/api/quant-lab/apply/preview', {
                method: 'POST',
                body: JSON.stringify({ runId: currentResult.id }),
            });
            currentApplyPreview = data.preview;
            hideBusyOverlay();
            const dlg = el('ql-apply-dialog');
            const p = data.preview;
            const gate = el('ql-apply-gate-badge');
            gate.textContent = p.passedQualityGate ? '通过稳健门槛' : '存在风控门槛提醒';
            gate.dataset.tone = p.passedQualityGate ? 'ok' : 'warn';
            el('ql-apply-summary').textContent = `${p.strategyLabel} · 方案「${p.label}」 · 共 ${p.summary.trades} 笔，净收益 ${fmtSigned(p.summary.netPnlUsdt, ' U')}，PF ${p.summary.profitFactor.toFixed(2)}，拟变更 ${p.changedCount} 项实盘参数。`;

            const warnBox = el('ql-apply-warnings');
            warnBox.replaceChildren();
            if (p.warnings.length) {
                warnBox.hidden = false;
                warnBox.append(make('strong', '', '稳健门槛提醒：'));
                const ul = make('ul');
                for (const w of p.warnings) ul.append(make('li', '', w));
                warnBox.append(ul);
            } else {
                warnBox.hidden = true;
            }

            const tbody = el('ql-apply-diff-body');
            tbody.replaceChildren();
            for (const d of p.diffs) {
                const tr = make('tr', d.changed ? 'ql-diff-changed' : '');
                tr.append(
                    make('td', '', d.note ? `${d.label}（${d.note}）` : d.label),
                    make('td', 'mono', d.currentValue || '--'),
                    make('td', d.changed ? 'mono ql-diff-next' : 'mono', d.nextValue),
                    make('td', d.changed ? 'ql-pos' : 'ql-muted', d.changed ? '将更新' : '不变'),
                );
                tbody.append(tr);
            }

            const notes = el('ql-apply-notes');
            notes.replaceChildren();
            for (const n of p.protectedNotes || []) notes.append(make('li', '', n));

            el('ql-apply-ack').checked = false;
            el('ql-apply-force').checked = false;
            el('ql-apply-force-wrap').hidden = p.passedQualityGate;
            el('ql-apply-error').hidden = true;
            el('ql-apply-confirm').disabled = true;
            el('ql-apply-confirm').textContent = p.changedCount > 0 ? `确认应用 ${p.changedCount} 项参数到实盘` : '无参数变化';
            if (typeof dlg.showModal === 'function') dlg.showModal();
            else dlg.setAttribute('open', '');
        } catch (err) {
            hideBusyOverlay();
            setStatus(`加载应用预览失败：${err.message}`, 'error');
            window.monitor?.showToast?.('参数应用', err.message, 'error');
        } finally {
            setBusy(false);
        }
    }

    async function handleConfirmApply() {
        if (!currentApplyPreview || !currentResult) return;
        const ack = Boolean(el('ql-apply-ack')?.checked);
        const forceUnsafe = Boolean(el('ql-apply-force')?.checked);
        const errNode = el('ql-apply-error');
        errNode.hidden = true;
        el('ql-apply-dialog')?.close();
        setBusy(true);
        showBusyOverlay('正在写入实盘运行配置', '原子保存参数并刷新运行态配置缓存…');
        try {
            const data = await api('/api/quant-lab/apply', {
                method: 'POST',
                body: JSON.stringify({ runId: currentResult.id, acknowledged: ack, forceUnsafe }),
            });
            currentAppliedAt = data.appliedAt || new Date().toISOString();
            renderResult();
            await Promise.allSettled([
                loadHistory(),
                window.QuantUI?.refreshAfterConfigApply
                    ? window.QuantUI.refreshAfterConfigApply({ source: 'quant_lab', scopes: ['quant', 'midterm4h'] })
                    : window.midTerm4hPanel?.refresh?.(),
            ]);
            setStatus(data.message || '参数已应用到实盘配置。', 'ok');
            window.monitor?.showToast?.('参数应用', data.message || '已应用到实盘配置', 'success');
        } catch (err) {
            setStatus(`应用参数失败：${err.message}`, 'error');
            window.monitor?.showToast?.('参数应用', err.message, 'error');
        } finally {
            hideBusyOverlay();
            setBusy(false);
        }
    }

    function exportTradesCsv() {
        if (!currentResult) return;
        const rows = [['entry_time', 'exit_time', 'symbol', 'side', 'entry_price', 'exit_price', 'stop_loss', 'take_profit', 'leverage', 'notional_usdt', 'pnl_usdt', 'pnl_pct', 'exit_reason', 'fold']];
        for (const t of currentResult.recentTrades || []) {
            rows.push([
                new Date(t.entryTime).toISOString(), new Date(t.exitTime).toISOString(),
                t.symbol, t.side, t.entryPrice, t.exitPrice, t.stopLoss, t.takeProfit,
                t.leverage, t.notional, t.pnlUsdt, t.pnlPct, t.exitReason, t.foldIndex,
            ]);
        }
        const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
        const filename = `quant-lab-${currentResult.id}-trades.csv`;
        if (window.QuantUI?.downloadBlob) window.QuantUI.downloadBlob(csv, filename, 'text/csv;charset=utf-8');
        else {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
            a.download = filename; a.click();
        }
        window.monitor?.showToast?.('导出完成', `已导出 ${filename}`, 'success');
    }

    function exportReportJson() {
        if (!currentResult) return;
        const payload = JSON.stringify({ result: currentResult, aiDiagnosis: currentDiagnosis, appliedAt: currentAppliedAt }, null, 2);
        const filename = `quant-lab-${currentResult.id}-report.json`;
        if (window.QuantUI?.downloadBlob) window.QuantUI.downloadBlob(payload, filename, 'application/json;charset=utf-8');
        else {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([payload], { type: 'application/json;charset=utf-8' }));
            a.download = filename; a.click();
        }
        window.monitor?.showToast?.('导出完成', `已导出 ${filename}`, 'success');
    }

    async function handleDeleteRun(id, event) {
        event?.stopPropagation?.();
        if (busy) return;
        setBusy(true);
        try {
            await api(`/api/quant-lab/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });
            if (currentResult?.id === id) {
                currentResult = null;
                currentDiagnosis = null;
                currentAppliedAt = null;
                if (el('ql-result-section')) el('ql-result-section').hidden = true;
            }
            if (baselineResult?.id === id) baselineResult = null;
            await loadHistory();
            window.monitor?.showToast?.('历史记录', '已删除该条回测记录', 'success');
        } catch (err) {
            setStatus(`删除失败：${err.message}`, 'error');
            window.monitor?.showToast?.('历史记录', `删除失败：${err.message}`, 'error');
        } finally {
            setBusy(false);
        }
    }

    function renderCompare() {
        const box = el('ql-compare-strip');
        if (!box) return;
        if (!baselineResult || !currentResult || baselineResult.id === currentResult.id) {
            box.hidden = true;
            return;
        }
        box.hidden = false;
        box.replaceChildren();
        const a = baselineResult.summary;
        const b = currentResult.summary;
        const dPnl = b.netPnlUsdt - a.netPnlUsdt;
        const dPf = b.profitFactor - a.profitFactor;
        const dWr = b.winRatePct - a.winRatePct;
        const dMdd = b.maxDrawdownPct - a.maxDrawdownPct;
        const baseName = baselineResult.config.label || baselineResult.id.slice(-6);
        box.append(make('strong', '', `对比基准「${baseName}」：`));
        const addItem = (label, text, good) => {
            const wrap = make('span', 'ql-compare-item');
            wrap.append(make('span', 'ql-muted', label), make('span', good ? 'mono ql-pos' : 'mono ql-neg', text));
            box.append(wrap);
        };
        addItem('Δ净收益', fmtSigned(dPnl, ' U'), dPnl >= 0);
        addItem('ΔPF', fmtSigned(dPf, ''), dPf >= 0);
        addItem('Δ胜率', fmtSigned(dWr, '%', 1), dWr >= 0);
        addItem('Δ最大回撤', fmtSigned(dMdd, '%', 1), dMdd <= 0);
    }

    function renderEquityChart(curve, initialEquity) {
        const svg = el('ql-chart-svg');
        if (!svg) return;
        svg.replaceChildren();
        if (!Array.isArray(curve) || curve.length < 2) return;
        const W = 900, H = 190, PAD_X = 12, PAD_Y = 16;
        const vals = curve.map((p) => p.equity);
        const minV = Math.min(initialEquity, ...vals);
        const maxV = Math.max(initialEquity, ...vals);
        const span = Math.max(1e-6, maxV - minV);
        const toX = (i) => PAD_X + (i / (curve.length - 1)) * (W - PAD_X * 2);
        const toY = (v) => H - PAD_Y - ((v - minV) / span) * (H - PAD_Y * 2);

        const ns = 'http://www.w3.org/2000/svg';
        const baseY = toY(initialEquity);
        const refLine = document.createElementNS(ns, 'line');
        refLine.setAttribute('x1', String(PAD_X));
        refLine.setAttribute('x2', String(W - PAD_X));
        refLine.setAttribute('y1', baseY.toFixed(1));
        refLine.setAttribute('y2', baseY.toFixed(1));
        refLine.setAttribute('stroke', 'rgba(159,194,215,0.28)');
        refLine.setAttribute('stroke-dasharray', '4 4');
        svg.append(refLine);

        const pts = curve.map((p, i) => `${toX(i).toFixed(1)},${toY(p.equity).toFixed(1)}`).join(' ');
        const area = document.createElementNS(ns, 'polygon');
        area.setAttribute('points', `${PAD_X},${H - PAD_Y} ${pts} ${W - PAD_X},${H - PAD_Y}`);
        area.setAttribute('fill', vals[vals.length - 1] >= initialEquity ? 'rgba(0,243,255,0.12)' : 'rgba(255,68,102,0.12)');
        svg.append(area);

        const poly = document.createElementNS(ns, 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', vals[vals.length - 1] >= initialEquity ? '#00f3ff' : '#ff4466');
        poly.setAttribute('stroke-width', '2');
        poly.setAttribute('points', pts);
        svg.append(poly);

        if (el('ql-chart-range')) {
            el('ql-chart-range').textContent = `最低 ${minV.toFixed(2)} U · 最高 ${maxV.toFixed(2)} U · 期末 ${vals[vals.length - 1].toFixed(2)} U`;
        }
    }

    function renderDiagnosis() {
        const sec = el('ql-ai-section');
        const card = el('ql-ai-card');
        if (!sec || !card) return;
        if (!currentDiagnosis) {
            sec.hidden = true;
            return;
        }
        sec.hidden = false;
        card.replaceChildren();
        const d = currentDiagnosis;
        const verdictMeta = {
            pass: { text: '通过稳健初筛', tone: 'ok' },
            caution: { text: '中性偏谨慎', tone: 'warn' },
            reject: { text: '不建议上线', tone: 'error' },
        }[d.verdict] || { text: '待评估', tone: '' };
        const riskMeta = {
            low: { text: '过拟合风险：低', tone: 'ok' },
            medium: { text: '过拟合风险：中', tone: 'warn' },
            high: { text: '过拟合风险：高', tone: 'error' },
        }[d.overfitRisk] || { text: '过拟合风险：未知', tone: '' };

        const head = make('div', 'ql-section-head');
        const badges = make('div', 'ql-title-wrap');
        const b1 = make('span', 'ql-badge', verdictMeta.text); b1.dataset.tone = verdictMeta.tone;
        const b2 = make('span', 'ql-badge', riskMeta.text); b2.dataset.tone = riskMeta.tone;
        const b3 = make('span', 'ql-badge', d.source === 'llm' ? `LLM · ${d.model || 'AI'}` : '确定性规则诊断');
        badges.append(b1, b2, b3);
        head.append(badges, make('span', 'ql-muted', fmtDate(d.generatedAt)));
        card.append(head);

        card.append(make('strong', '', d.headline));
        if (d.overfitReason) card.append(make('p', 'ql-muted', d.overfitReason));
        if (d.warning) card.append(make('p', 'ql-muted ql-warn', `提示：${d.warning}`));

        const lists = make('div', 'ql-ai-lists');
        const mkList = (title, items) => {
            const box = make('div');
            box.append(make('span', 'ql-muted', title));
            const ul = make('ul');
            for (const it of items || []) ul.append(make('li', '', it));
            box.append(ul);
            return box;
        };
        lists.append(mkList('核心优势', d.strengths), mkList('风险与短板', d.weaknesses));
        card.append(lists);

        if (Array.isArray(d.experiments) && d.experiments.length) {
            card.append(make('span', 'ql-muted', '下一步推荐对照实验（点击一键运行并与当前结果 A/B 对比）：'));
            const grid = make('div', 'ql-exp-grid');
            for (const exp of d.experiments) {
                const ec = make('div', 'ql-exp-card');
                ec.append(make('h5', '', exp.title), make('p', '', exp.hypothesis));
                const btn = make('button', 'cyber-btn', '一键对比回测');
                btn.type = 'button';
                btn.addEventListener('click', () => {
                    baselineResult = currentResult;
                    void handleRun(false, exp.resolvedConfig);
                });
                ec.append(btn);
                grid.append(ec);
            }
            card.append(grid);
        }
    }

    function renderResult() {
        const sec = el('ql-result-section');
        if (!sec || !currentResult) return;
        sec.hidden = false;
        const r = currentResult;
        const s = r.summary;
        if (el('ql-diagnose-btn')) el('ql-diagnose-btn').disabled = busy;
        if (el('ql-apply-btn')) el('ql-apply-btn').disabled = busy;
        if (el('ql-set-baseline-btn')) el('ql-set-baseline-btn').disabled = false;
        if (el('ql-applied-badge')) {
            el('ql-applied-badge').hidden = !currentAppliedAt;
            if (currentAppliedAt) el('ql-applied-badge').textContent = `已应用 · ${fmtDate(currentAppliedAt)}`;
        }
        const dsBadge = el('ql-datasource-badge');
        if (dsBadge) {
            const isTestnet = Boolean(r.dataWindow?.isTestnetData);
            dsBadge.hidden = !isTestnet;
            if (isTestnet) {
                const wicks = Number(r.dataWindow?.abnormalWickBars || 0);
                dsBadge.textContent = wicks > 0 ? `测试网模拟盘数据（${wicks} 根异常假针）` : '测试网模拟盘数据';
            }
        }
        const dataWarnBox = el('ql-data-warning');
        if (dataWarnBox) {
            const warnings = Array.isArray(r.dataWindow?.warnings) ? r.dataWindow.warnings.filter(Boolean) : [];
            dataWarnBox.replaceChildren();
            if (warnings.length) {
                dataWarnBox.hidden = false;
                dataWarnBox.append(make('strong', '', '数据源与行情质量提醒：'));
                const ul = make('ul');
                for (const w of warnings) ul.append(make('li', '', w));
                dataWarnBox.append(ul);
            } else {
                dataWarnBox.hidden = true;
            }
        }

        const stratName = r.config.strategy === 'midterm_4h_dual_trend'
            ? '4H 双引擎趋势协同'
            : r.config.strategy === 'midterm_4h_ema20_gtx'
                ? '4H 趋势回踩 GTX'
                : '15m 区间回归 GTX';
        el('ql-result-title').textContent = `${r.config.label || stratName}（${r.config.days} 天 · ${r.config.symbols.length} 币种）`;
        el('ql-result-meta').textContent = `${fmtDay(r.dataWindow.startAt)} ~ ${fmtDay(r.dataWindow.endAt)} · 同期 BTC ${fmtSigned(r.dataWindow.btcReturnPct, '%')} · 耗时 ${(r.durationMs / 1000).toFixed(1)}s`;

        renderCompare();

        const kpi = el('ql-kpi-grid');
        kpi.replaceChildren();
        const addKpi = (label, val, sub, cls = '') => {
            const box = make('div', 'ql-kpi');
            box.append(make('span', '', label), make('strong', cls, val), make('small', '', sub));
            kpi.append(box);
        };
        addKpi('净收益', `${fmtSigned(s.netPnlUsdt, ' U')}`, `${fmtSigned(s.returnPct, '%')} · 期末 ${s.finalEquity} U`, s.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg');
        addKpi('利润因子 PF', s.profitFactor.toFixed(2), `均值盈利 +${s.avgWinUsdt} / 亏损 -${s.avgLossUsdt}`, s.profitFactor >= 1.25 ? 'ql-pos' : s.profitFactor >= 1 ? 'ql-warn' : 'ql-neg');
        addKpi('胜率 / 笔数', `${s.winRatePct}%`, `${s.wins} 胜 ${s.losses} 负 / 共 ${s.trades} 笔`, '');
        addKpi('最大回撤', `-${s.maxDrawdownPct}%`, `-${s.maxDrawdownUsdt} U · 最大连亏 ${s.maxConsecutiveLosses} 笔`, s.maxDrawdownPct <= 15 ? '' : 'ql-neg');
        addKpi('牛熊分段一致', `${s.positiveFolds} / ${s.totalFolds} 折正`, `Calmar ${s.calmarRatio.toFixed(2)} · 单笔期望 ${fmtSigned(s.expectancyUsdt, ' U', 3)}`, s.positiveFolds === s.totalFolds ? 'ql-pos' : 'ql-warn');
        addKpi('多空盈亏拆分', `多 ${fmtSigned(s.longPnlUsdt, 'U', 1)}`, `多 ${s.longTrades} 笔 · 空 ${s.shortTrades} 笔 (${fmtSigned(s.shortPnlUsdt, 'U', 1)})`, '');
        if (s.tripleBarrier && s.tripleBarrier.count > 0) {
            const tb = s.tripleBarrier;
            const realR = tb.avgRealizedR !== null && tb.avgRealizedR !== undefined ? `${tb.avgRealizedR >= 0 ? '+' : ''}${Number(tb.avgRealizedR).toFixed(2)}R` : '--';
            addKpi(
                '三重障碍体检',
                `均实得 ${realR}`,
                `均 MFE ${Number(tb.avgMfeR).toFixed(2)}R · 均 MAE ${Number(tb.avgMaeR).toFixed(2)}R · 提前离场 ${(Number(tb.prematureExitRate) * 100).toFixed(1)}%`,
                tb.prematureExitRate <= 0.45 ? 'ql-pos' : 'ql-warn',
            );
        }

        renderEquityChart(r.equityCurve, s.initialEquity);

        // 回测可视化交易日历（优先使用全周期 calendarTrades，兼容旧回测记录回退 recentTrades）
        const calHost = el('ql-calendar-mount');
        if (calHost && window.QuantUI?.TradingCalendar) {
            const rawTrades = Array.isArray(r.calendarTrades) && r.calendarTrades.length ? r.calendarTrades : (r.recentTrades || []);
            const calTrades = rawTrades.map((tr) => ({
                symbol: tr.symbol,
                assetClass: 'crypto',
                side: tr.side,
                strategy: r.config?.strategy || '',
                exitReason: tr.exitReason || '',
                entryTime: tr.entryTime,
                exitTime: tr.exitTime,
                entryPrice: tr.entryPrice,
                exitPrice: tr.exitPrice,
                pnl: tr.pnlUsdt,
            }));
            const calNote = el('ql-calendar-note');
            if (calNote) {
                const isPartial = !Array.isArray(r.calendarTrades) && (s.trades || 0) > calTrades.length;
                calNote.textContent = isPartial
                    ? `旧记录仅含最近 ${calTrades.length} / ${s.trades} 笔，重跑即可展示全周期`
                    : `共 ${calTrades.length} 笔模拟平仓 · 点击月份可切换逐日明细`;
            }
            if (!calHost.__tcalInstance) {
                calHost.__tcalInstance = window.QuantUI.TradingCalendar.mount(calHost, {
                    defaultView: 'year',
                    trades: calTrades,
                });
            } else {
                calHost.__tcalInstance.update({
                    defaultView: 'year',
                    trades: calTrades,
                });
            }
        }

        // Folds
        const fb = el('ql-folds-body');
        fb.replaceChildren();
        const regLabel = { bull: '牛市', range: '震荡', bear: '熊市' };
        for (const f of r.folds) {
            const tr = make('tr');
            tr.append(
                make('td', 'mono', `F${f.fold}`),
                make('td', 'mono', `${fmtDay(f.startAt).slice(2)} ~ ${fmtDay(f.endAt).slice(2)}`),
                make('td', f.btcReturnPct >= 0 ? 'mono ql-pos' : 'mono ql-neg', `${regLabel[f.btcRegime] || ''} ${fmtSigned(f.btcReturnPct, '%', 1)}`),
                make('td', 'ql-num', f.trades),
                make('td', 'ql-num', `${f.winRatePct}%`),
                make('td', `ql-num ${f.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(f.netPnlUsdt, ' U')),
                make('td', 'ql-num', f.profitFactor.toFixed(2)),
            );
            fb.append(tr);
        }

        // Symbols
        const sb = el('ql-symbols-body');
        sb.replaceChildren();
        for (const item of r.bySymbol) {
            const tr = make('tr');
            tr.append(
                make('td', 'mono', item.symbol),
                make('td', 'ql-num', item.trades),
                make('td', 'ql-num', `${item.winRatePct}%`),
                make('td', `ql-num ${item.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(item.netPnlUsdt, ' U')),
                make('td', 'ql-num', item.profitFactor.toFixed(2)),
            );
            sb.append(tr);
        }

        // Trades
        const tb = el('ql-trades-body');
        tb.replaceChildren();
        const reasonMap = { take_profit: '目标止盈', stop_loss: '硬止损', max_holding: '持仓到期', end_of_test: '期末平仓' };
        if (!r.recentTrades.length) {
            const tr = make('tr');
            const td = make('td', 'ql-muted', '当前参数下无成交记录');
            td.colSpan = 7;
            tr.append(td);
            tb.append(tr);
        } else {
            for (const t of r.recentTrades) {
                const tr = make('tr');
                tr.append(
                    make('td', 'mono', fmtDate(t.entryTime)),
                    make('td', 'mono', t.symbol),
                    make('td', t.side === 'long' ? 'ql-pos' : 'ql-neg', t.side === 'long' ? '做多' : '做空'),
                    make('td', 'ql-num', t.entryPrice),
                    make('td', 'ql-num', t.exitPrice),
                    make('td', '', reasonMap[t.exitReason] || t.exitReason),
                    make('td', `ql-num ${t.pnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(t.pnlUsdt, ' U')),
                );
                tb.append(tr);
            }
        }

        renderDiagnosis();
        updateFlowSteps();
    }

    async function loadRunDetail(id, opts = {}) {
        try {
            setStatus('正在加载历史回测详情…');
            const data = await api(`/api/quant-lab/runs/${encodeURIComponent(id)}`);
            currentResult = data.result;
            currentDiagnosis = data.aiDiagnosis || null;
            currentAppliedAt = data.appliedAt || null;
            applyConfigToForm(data.result.config, opts);
            renderResult();
            renderHistory();
            setStatus(`已加载历史回测 ${id.slice(-8)}。`);
        } catch (err) {
            setStatus(`加载历史记录失败：${err.message}`, 'error');
        }
    }

    function renderHistory() {
        const hb = el('ql-history-body');
        if (!hb) return;
        hb.replaceChildren();
        const filtered = historyFilterStrategy === 'all'
            ? historyRuns
            : historyRuns.filter((r) => r.strategy === historyFilterStrategy);
        const total = filtered.length;
        const totalPages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
        if (historyPage > totalPages) historyPage = totalPages;
        if (historyPage < 1) historyPage = 1;
        if (el('ql-history-count')) {
            el('ql-history-count').textContent = historyFilterStrategy === 'all'
                ? `共 ${total} 条`
                : `筛选 ${total} / 共 ${historyRuns.length} 条`;
        }
        const pager = el('ql-history-pager');
        if (pager) {
            pager.hidden = total <= HISTORY_PAGE_SIZE;
            if (el('ql-history-page-info')) el('ql-history-page-info').textContent = `第 ${historyPage} / ${totalPages} 页`;
            if (el('ql-history-prev')) el('ql-history-prev').disabled = historyPage <= 1;
            if (el('ql-history-next')) el('ql-history-next').disabled = historyPage >= totalPages;
        }
        if (!total) {
            const tr = make('tr');
            const td = make('td', 'ql-muted', '暂无符合条件的历史回测记录');
            td.colSpan = 10;
            td.style.textAlign = 'center';
            tr.append(td);
            hb.append(tr);
            return;
        }
        const start = (historyPage - 1) * HISTORY_PAGE_SIZE;
        const pageItems = filtered.slice(start, start + HISTORY_PAGE_SIZE);
        for (const run of pageItems) {
            const tr = make('tr', `ql-history-row${currentResult?.id === run.id ? ' is-active' : ''}`);
            tr.addEventListener('click', () => void loadRunDetail(run.id));
            const s = run.summary;
            const statusText = [run.appliedAt ? '已应用' : '', run.hasAiDiagnosis ? 'AI已诊' : ''].filter(Boolean).join(' · ') || '--';
            const tdPlan = make('td', 'ql-wrap');
            tdPlan.append(
                make('div', 'ql-plan-name', run.label || `${run.config.days}d · ${run.config.symbols.length}币`),
                make('div', 'ql-plan-params mono', summarizeConfig(run.config)),
            );
            const tdAct = make('td');
            const actWrap = make('span', 'ql-row-actions');
            if (currentResult && currentResult.id !== run.id) {
                const cmpBtn = make('button', 'cyber-btn ql-mini-btn', '对比');
                cmpBtn.type = 'button';
                cmpBtn.title = '设为 A/B 对比基准';
                cmpBtn.addEventListener('click', (ev) => void handleCompareWithRun(run.id, ev));
                actWrap.append(cmpBtn);
            }
            const delBtn = make('button', 'cyber-btn btn-danger ql-mini-btn', '删除');
            delBtn.type = 'button';
            delBtn.addEventListener('click', (ev) => void handleDeleteRun(run.id, ev));
            actWrap.append(delBtn);
            tdAct.append(actWrap);
            tr.append(
                make('td', 'mono', fmtDate(run.createdAt)),
                tdPlan,
                make('td', '', run.strategy === 'midterm_4h_dual_trend' ? '4H 双引擎' : run.strategy === 'midterm_4h_ema20_gtx' ? '4H 趋势' : '15m 回归'),
                make('td', 'ql-num', s.trades),
                make('td', `ql-num ${s.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(s.netPnlUsdt, ' U')),
                make('td', 'ql-num', s.profitFactor.toFixed(2)),
                make('td', 'ql-num', `-${s.maxDrawdownPct}%`),
                make('td', 'mono', `${s.positiveFolds}/${s.totalFolds}`),
                make('td', run.appliedAt ? 'ql-pos' : 'ql-muted', statusText),
                tdAct,
            );
            hb.append(tr);
        }
    }

    async function loadHistory() {
        try {
            const data = await api('/api/quant-lab/runs?limit=50');
            historyRuns = data.runs || [];
            renderHistory();
            if (!currentResult && historyRuns.length) {
                void loadRunDetail(historyRuns[0].id, {
                    preserveSymbols: Boolean(window.QuantUI?.LabHandoff?.shouldPreserveDraft?.('quant')),
                });
            }
        } catch (err) {
            setStatus(`读取历史回测记录失败：${err.message}`, 'error');
        }
    }

    function activate() {
        if (!initialized) {
            buildShell();
            initialized = true;
        }
        void syncActiveJob();
        const historyPromise = loadHistory();
        void window.QuantUI?.LabHandoff?.presentPendingForLab?.('quant');
        return historyPromise;
    }

    window.quantLabBacktest = { activate, loadHistory };
})();
