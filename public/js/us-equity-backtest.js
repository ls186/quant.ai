(() => {
    const root = document.getElementById('us-equity-lab');
    if (!root) return;

    const t = (key, values) =>
        window.QuantI18n?.t ? window.QuantI18n.t(key, values) : key;

    const PRESETS = [
        {
            name: '方案B · 三引擎组合全量（240d · 横截面L3/S3 + IBS + BTC跨市场）',
            prompt: '回测过去240天14只高流动性美股永续的方案B三引擎组合：横截面波动率调整动量L3/S3（20D动量10交易日对称调仓）+ 核心蓝筹8股IBS+RSI(2)外部SMA200均值回归 + BTC锚定COIN残差Z-Score回归（0.55x降权+6h止损冷却），Post-Only GTX挂单',
            params: {
                symbols: ['SPYUSDT', 'QQQUSDT', 'NVDAUSDT', 'TSLAUSDT', 'MSFTUSDT', 'AAPLUSDT', 'GOOGLUSDT', 'METAUSDT', 'AMZNUSDT', 'AMDUSDT', 'PLTRUSDT', 'MSTRUSDT', 'COINUSDT', 'HOODUSDT'],
                enabledStrategies: ['xsec_momentum', 'ibs_rsi2_daily', 'crypto_proxy_zscore'],
                days: 240, budgetUsdt: 300, riskPercent: 1.0, maxLeverage: 2,
                stopAtrMult: 2.5, takeProfitRMultiple: 2.5, breakevenRMultiple: 0, maxHoldingHours: 360,
                maxConcurrentPositions: 8, maxSectorPositions: 4, folds: 4,
                executionStyle: 'gtx', gtxTtlMinutes: 120, require4hAlignment: false,
                postSlCooldownMinutes: 0, weekendGuardMode: 'block_new', preMarketGateMode: 'off',
                allowOvernightEntries: false,
                label: '方案B · 三引擎全量（横截面+IBS+BTC残差 · 240d）',
            },
        },
        {
            name: '方案A · 纯美股双引擎（240d · 横截面L3/S3 + IBS蓝筹回归）',
            prompt: '回测过去240天14只美股永续的纯美股双引擎：横截面波动率调整动量L3/S3 + 核心蓝筹8股IBS+RSI(2)外部SMA200均值回归，Post-Only GTX挂单',
            params: {
                symbols: ['SPYUSDT', 'QQQUSDT', 'NVDAUSDT', 'TSLAUSDT', 'MSFTUSDT', 'AAPLUSDT', 'GOOGLUSDT', 'METAUSDT', 'AMZNUSDT', 'AMDUSDT', 'PLTRUSDT', 'MSTRUSDT', 'COINUSDT', 'HOODUSDT'],
                enabledStrategies: ['xsec_momentum', 'ibs_rsi2_daily'],
                days: 240, budgetUsdt: 300, riskPercent: 1.0, maxLeverage: 2,
                stopAtrMult: 2.5, takeProfitRMultiple: 2.5, breakevenRMultiple: 0, maxHoldingHours: 360,
                maxConcurrentPositions: 8, maxSectorPositions: 4, folds: 4,
                executionStyle: 'gtx', gtxTtlMinutes: 120, require4hAlignment: false,
                postSlCooldownMinutes: 0, weekendGuardMode: 'block_new', preMarketGateMode: 'off',
                allowOvernightEntries: false,
                label: '方案A · 纯美股双引擎（横截面+IBS · 240d）',
            },
        },
        {
            name: '单引擎 · 蓝筹8股 IBS+RSI(2) 高胜率均值回归（240d）',
            prompt: '回测过去240天核心蓝筹8股（SPY,QQQ,NVDA,MSFT,AAPL,GOOGL,META,AMZN）的IBS+RSI(2)外部SMA200均值回归，尾盘GTX挂单',
            params: {
                symbols: ['SPYUSDT', 'QQQUSDT', 'NVDAUSDT', 'MSFTUSDT', 'AAPLUSDT', 'GOOGLUSDT', 'METAUSDT', 'AMZNUSDT'],
                enabledStrategies: ['ibs_rsi2_daily'],
                days: 240, budgetUsdt: 300, riskPercent: 1.0, maxLeverage: 2,
                stopAtrMult: 2.5, takeProfitRMultiple: 2.5, breakevenRMultiple: 0, maxHoldingHours: 168,
                maxConcurrentPositions: 3, maxSectorPositions: 2, folds: 4,
                executionStyle: 'gtx', gtxTtlMinutes: 120, require4hAlignment: false,
                postSlCooldownMinutes: 0, weekendGuardMode: 'block_new', preMarketGateMode: 'off',
                allowOvernightEntries: false,
                label: '蓝筹8股 IBS+RSI(2) 均值回归（240d）',
            },
        },
    ];

    const STRAT_LABELS = {
        xsec_momentum: '横截面动量 (L3/S3)',
        ibs_rsi2_daily: '蓝筹恐慌回归 (IBS+RSI2)',
        crypto_proxy_zscore: 'BTC 跨市场残差 (COIN)',
        orb_30m_regular: '开盘突破 (ORB 30m)',
        midterm_4h_trend: '4H 波段趋势',
        trend_pullback: '趋势回踩 (15m)',
        volatility_breakout: '波动突破 (15m)',
    };

    const EXIT_LABELS = {
        take_profit: '止盈离场',
        stop_loss: '止损离场',
        breakeven_stop: '保本止损',
        signal_exit: '策略主动退出',
        max_holding: '持仓超时',
        weekend_guard: '周末防跳空平仓',
        intraday_eod: '日内收盘平仓 (15:45 ET)',
        end_of_test: '窗口结束平仓',
    };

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
    let initialWatchlistSynced = false;
    let activeJob = null;
    let activeJobPollTimer = null;
    let activeJobElapsedTimer = null;

    const el = (id) => document.getElementById(id);
    const make = (tag, cls, text) => {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined) node.textContent = String(text);
        return node;
    };

    function authHeaders(json = false) {
        const token =
            window.TradingAuditUI?.getAuthToken?.() ||
            sessionStorage.getItem('auth_token') ||
            localStorage.getItem('auth_token');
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
            throw new Error(data.message || data.error || `请求失败 (${resp.status})`);
        }
        return data;
    }

    function fmtDate(val) {
        if (!val) return '--';
        const d = new Date(val);
        if (Number.isNaN(d.getTime())) return '--';
        try {
            return d.toLocaleString(document.documentElement.lang || 'zh-CN', {
                month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
            });
        } catch {
            return d.toISOString().slice(5, 16);
        }
    }

    function fmtDay(val) {
        return val ? String(val).slice(0, 10) : '--';
    }

    function fmtSigned(val, suffix = '', digits = 2) {
        const n = Number(val);
        if (!Number.isFinite(n)) return '--';
        return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`;
    }

    function summarizeParams(p) {
        if (!p) return '';
        const strats = (p.enabledStrategies || []).map((s) => t(STRAT_LABELS[s] || s)).join('+');
        const exec = p.executionStyle === 'gtx' ? 'GTX' : t('市价');
        const gate = p.preMarketGateMode === 'strict'
            ? ` · ${t('盘前严格')}`
            : p.preMarketGateMode === 'balanced'
                ? ` · ${t('盘前均衡')}`
                : '';
        return `${p.days}d/${(p.symbols || []).length}${t('标的')} · ${p.budgetUsdt}U · ${p.riskPercent}% · ${strats} · ${exec}${gate}`;
    }

    function setStatus(text, tone = '') {
        const node = el('eql-status');
        if (!node) return;
        node.textContent = text;
        if (tone) node.dataset.tone = tone;
        else delete node.dataset.tone;
    }

    function showBusyOverlay(title, detail = '') {
        let overlay = el('eql-busy-overlay');
        if (!overlay) {
            overlay = make('div', 'ql-busy-overlay');
            overlay.id = 'eql-busy-overlay';
            overlay.dataset.customBusyOverlay = 'true';
            overlay.setAttribute('role', 'status');
            overlay.setAttribute('aria-live', 'polite');
            overlay.innerHTML = `
                <div class="ql-busy-card">
                    <div class="ql-busy-spinner" aria-hidden="true"></div>
                    <h4 id="eql-busy-title" class="ql-busy-title"></h4>
                    <p id="eql-busy-detail" class="ql-busy-detail"></p>
                    <span id="eql-busy-elapsed" class="ql-busy-elapsed"></span>
                </div>
            `;
            document.body.append(overlay);
        }
        el('eql-busy-title').textContent = title || t('处理中…');
        el('eql-busy-detail').textContent = detail || '';
        el('eql-busy-elapsed').textContent = `${t('已耗时')} 0.0s`;
        overlay.hidden = false;
        busyStartedAt = Date.now();
        if (busyTimer) clearInterval(busyTimer);
        busyTimer = setInterval(() => {
            const sec = ((Date.now() - busyStartedAt) / 1000).toFixed(1);
            const node = el('eql-busy-elapsed');
            if (node) node.textContent = `${t('已耗时')} ${sec}s`;
        }, 200);
    }

    function hideBusyOverlay() {
        if (busyTimer) {
            clearInterval(busyTimer);
            busyTimer = null;
        }
        const overlay = el('eql-busy-overlay');
        if (overlay) overlay.hidden = true;
    }

    function updateStepIndicator() {
        let step = 1;
        if (currentAppliedAt) step = 4;
        else if (currentDiagnosis || (baselineResult && currentResult && baselineResult.id !== currentResult.id)) step = 3;
        else if (currentResult) step = 2;
        root.querySelectorAll('[data-eql-step]').forEach((node) => {
            const idx = Number(node.dataset.eqlStep);
            node.classList.toggle('is-active', idx === step);
            node.classList.toggle('is-done', idx < step);
        });
    }

    function setBusy(flag) {
        busy = flag;
        for (const id of ['eql-parse-btn', 'eql-run-btn', 'eql-run-ai-btn', 'eql-verify-btn', 'eql-diagnose-btn', 'eql-apply-btn', 'eql-set-baseline-btn', 'eql-prune-btn']) {
            const btn = el(id);
            if (!btn) continue;
            if (id === 'eql-verify-btn' || id === 'eql-diagnose-btn' || id === 'eql-apply-btn' || id === 'eql-set-baseline-btn') {
                btn.disabled = flag || !currentResult;
            } else {
                btn.disabled = flag;
            }
        }
    }

    function buildShell() {
        root.replaceChildren();
        root.innerHTML = `
            <header class="ql-header">
                <div class="ql-title-wrap">
                    <h2 class="ql-title">${t('币安美股真实 K 线回测实验室')}</h2>
                    <span class="ql-badge" data-tone="ok">${t('实盘同源策略 · 组合级并发撮合 · 磁盘增量缓存')}</span>
                </div>
                <span class="ql-muted">${t('真实 Binance 美股永续历史 K 线仿真（SPY/QQQ 多折样本外检验 + GTX 被动挂单/市价对比 + 移动保本与周末防跳空）')}</span>
            </header>

            <nav class="ql-flow-steps" aria-label="${t('美股回测操作流程指引')}">
                <div class="ql-step is-active" data-eql-step="1"><span class="ql-step-num">1</span><div><strong>${t('选策略 / 定参数')}</strong><small>${t('点快捷预设、AI 生成或直接修改美股策略参数')}</small></div></div>
                <div class="ql-step" data-eql-step="2"><span class="ql-step-num">2</span><div><strong>${t('运行真实回测')}</strong><small>${t('$0 AI 费运行组合并发与 Walk-Forward 检验')}</small></div></div>
                <div class="ql-step" data-eql-step="3"><span class="ql-step-num">3</span><div><strong>${t('A/B 对比 & AI 诊断')}</strong><small>${t('锁定基准对照 GTX/共振方案，由 AI 评审过拟合风险')}</small></div></div>
                <div class="ql-step" data-eql-step="4"><span class="ql-step-num">4</span><div><strong>${t('预览并应用实盘')}</strong><small>${t('核对差异与稳健门槛后安全同步至美股配置')}</small></div></div>
            </nav>

            <section aria-labelledby="eql-prompt-heading">
                <div class="ql-section-head">
                    <h3 id="eql-prompt-heading" class="ql-subtitle">${t('第 1 步 · 快捷预设或 AI 自然语言生成（可选）')}</h3>
                    <span class="ql-muted">${t('可直接点下方美股精选预设，或输入想法让 AI 自动填表；也可跳过本区直接调整下方参数')}</span>
                </div>
                <div class="ql-prompt-box">
                    <textarea id="eql-prompt" class="cyber-input ql-prompt-input" rows="2" placeholder="${t('例如：回测过去240天 14 股三引擎全量（横截面动量+IBS+COIN残差），采用 GTX 被动挂单并把单笔风险设为 1.0%')}"></textarea>
                    <button type="button" id="eql-parse-btn" class="cyber-btn">${t('AI 生成方案')}</button>
                </div>
                <div id="eql-presets" class="ql-presets"></div>
            </section>

            <section class="ql-section" aria-labelledby="eql-cfg-heading">
                <div class="ql-section-head">
                    <h3 id="eql-cfg-heading" class="ql-subtitle">${t('美股回测参数配置')}</h3>
                    <span class="ql-muted">${t('与美股实盘决策引擎 100% 共享量化信号核与风控规则')}</span>
                </div>
                <div class="ql-form-grid">
                    <div class="ql-field ql-field-wide">
                        <label for="eql-symbols">${t('回测标的（逗号分隔，最多 16 个）')}</label>
                        <input id="eql-symbols" class="cyber-input" type="text" value="MSTRUSDT,COINUSDT,MSFTUSDT,TSLAUSDT,QQQUSDT,NVDAUSDT" />
                    </div>
                    <div class="ql-field ql-field-wide">
                        <label>${t('启用回测策略（美股三引擎）')}</label>
                        <div class="equity-strategy-checks" style="min-height:38px;align-items:center;">
                            <label class="equity-strategy-check-item"><input type="checkbox" id="eql-strat-xsec" checked /> <span>${t('横截面动量 (L3/S3)')}</span></label>
                            <label class="equity-strategy-check-item"><input type="checkbox" id="eql-strat-ibs" checked /> <span>${t('蓝筹恐慌回归 (IBS+RSI2)')}</span></label>
                            <label class="equity-strategy-check-item"><input type="checkbox" id="eql-strat-cross" checked /> <span>${t('BTC 跨市场残差 (COIN)')}</span></label>
                        </div>
                    </div>
                    <div class="ql-field">
                        <label for="eql-days">${t('回测天数（5–320）')}</label>
                        <input id="eql-days" class="cyber-input" type="number" min="5" max="320" value="240" />
                    </div>
                    <div class="ql-field">
                        <label for="eql-budget">${t('初始预算（USDT）')}</label>
                        <input id="eql-budget" class="cyber-input" type="number" min="50" max="100000" step="50" value="300" />
                    </div>
                    <div class="ql-field">
                        <label for="eql-risk">${t('单笔风险（%）')}</label>
                        <input id="eql-risk" class="cyber-input" type="number" min="0.1" max="2.0" step="0.1" value="1.0" />
                    </div>
                    <div class="ql-field">
                        <label for="eql-exec">${t('执行撮合方式')}</label>
                        <select id="eql-exec" class="cyber-input">
                            <option value="market">${t('市价 Taker（4bps 费 + 2bps 滑）')}</option>
                            <option value="gtx">${t('Post-Only GTX 挂单（2bps 费 + 0 滑）')}</option>
                        </select>
                    </div>
                    <div class="ql-field">
                        <label for="eql-slAtr">${t('止损倍数（×ATR）')}</label>
                        <input id="eql-slAtr" class="cyber-input" type="number" min="1.0" max="5.0" step="0.1" value="1.8" />
                    </div>
                    <div class="ql-field">
                        <label for="eql-tpR">${t('止盈盈亏比（R）')}</label>
                        <input id="eql-tpR" class="cyber-input" type="number" min="1.0" max="6.0" step="0.1" value="2.2" />
                    </div>
                    <div class="ql-field">
                        <label for="eql-beR">${t('移动保本触发（R）')}</label>
                        <input id="eql-beR" class="cyber-input" type="number" min="0" max="5.0" step="0.1" value="1.2" />
                    </div>
                    <div class="ql-field">
                        <label for="eql-weekend">${t('周末防跳空策略')}</label>
                        <select id="eql-weekend" class="cyber-input">
                            <option value="allow">${t('不限制')}</option>
                            <option value="block_new">${t('周五尾盘禁开新仓')}</option>
                            <option value="close_before_weekend">${t('周五尾盘自动平仓')}</option>
                        </select>
                    </div>
                    <div class="ql-field">
                        <label for="eql-premarket-gate">${t('盘前环境闸门（5日结构+低波）')}</label>
                        <select id="eql-premarket-gate" class="cyber-input">
                            <option value="balanced" selected>${t('均衡（5日方向 + 低波 0.5x）')}</option>
                            <option value="strict">${t('严格（5日方向 + 死水日暂停）')}</option>
                            <option value="off">${t('关闭（原始策略）')}</option>
                        </select>
                    </div>
                    <div class="ql-field">
                        <label for="eql-concurrent">${t('并发 / 板块上限 / 折数')}</label>
                        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;">
                            <input id="eql-concurrent" class="cyber-input" type="number" min="1" max="10" value="8" title="${t('最大并发持仓数')}" />
                            <input id="eql-sectorCap" class="cyber-input" type="number" min="1" max="6" value="4" title="${t('同板块最大持仓数')}" />
                            <input id="eql-folds" class="cyber-input" type="number" min="2" max="6" value="4" title="${t('Walk-Forward 折数')}" />
                        </div>
                    </div>
                    <div class="ql-field">
                        <label for="eql-holdHours">${t('最长持仓（h）/ 冷却（m）')}</label>
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
                            <input id="eql-holdHours" class="cyber-input" type="number" min="4" max="480" value="360" title="${t('最长持仓小时')}" />
                            <input id="eql-cooldown" class="cyber-input" type="number" min="0" max="240" step="15" value="0" title="${t('止损后同向冷却分钟')}" />
                        </div>
                    </div>
                    <div class="ql-field">
                        <label for="eql-gtxTtl">${t('GTX 挂单 TTL（分钟）')}</label>
                        <input id="eql-gtxTtl" class="cyber-input" type="number" min="30" max="240" step="15" value="90" />
                    </div>
                    <div class="ql-field">
                        <label for="eql-label">${t('方案标签（可选）')}</label>
                        <input id="eql-label" class="cyber-input" type="text" placeholder="${t('例如：4H 基准 / GTX 对照')}" />
                    </div>
                    <div class="ql-field ql-field-inline">
                        <input id="eql-align4h" type="checkbox" />
                        <label for="eql-align4h">${t('15m 仅顺 4H 大趋势共振')}</label>
                    </div>
                    <div class="ql-field ql-field-inline">
                        <input id="eql-overnight" type="checkbox" />
                        <label for="eql-overnight">${t('允许夜盘新开仓')}</label>
                    </div>
                    <div class="ql-field">
                        <label for="eql-fee">${t('单边主动成交手续费（bp）')}</label>
                        <input id="eql-fee" class="cyber-input" type="number" min="0" max="30" step="0.1" value="4" />
                    </div>
                    <div class="ql-field">
                        <label for="eql-slip">${t('单边滑点（bp）')}</label>
                        <input id="eql-slip" class="cyber-input" type="number" min="0" max="30" step="0.1" value="2" />
                    </div>
                </div>

                <div class="ql-actions">
                    <button type="button" id="eql-run-btn" class="cyber-btn">${t('运行回测（$0 AI 费）')}</button>
                    <button type="button" id="eql-run-ai-btn" class="cyber-btn">${t('运行并 AI 深度诊断')}</button>
                    <button type="button" id="eql-verify-btn" class="cyber-btn" data-readonly-exempt="1" disabled>${t('严谨度检验（防前视 / 成本压测）')}</button>
                    <button type="button" id="eql-diagnose-btn" class="cyber-btn" disabled>${t('仅对当前结果做 AI 诊断')}</button>
                    <button type="button" id="eql-apply-btn" class="cyber-btn" disabled>${t('应用参数到实盘…')}</button>
                    <button type="button" id="eql-set-baseline-btn" class="cyber-btn" disabled>${t('设为 A/B 对比基准')}</button>
                </div>
                <div id="eql-async-job-bar" class="ql-async-job-bar" hidden role="status" aria-live="polite">
                    <div class="ql-async-job-head">
                        <div class="ql-async-job-title-wrap">
                            <span class="ql-async-spinner" aria-hidden="true"></span>
                            <span id="eql-async-title" class="ql-async-job-title">${t('后台异步任务执行中')}</span>
                            <span id="eql-async-badge" class="ql-badge" data-tone="warn">${t('后台异步执行中')}</span>
                        </div>
                        <div class="ql-async-job-meta">
                            <span id="eql-async-pct" class="mono">0%</span>
                            <span id="eql-async-elapsed" class="mono">${t('已耗时')} 0.0s</span>
                            <button type="button" id="eql-async-dismiss" class="cyber-btn ql-mini-btn" hidden>${t('收起')}</button>
                        </div>
                    </div>
                    <div class="ql-progress-track" aria-hidden="true"><div id="eql-async-fill" class="ql-progress-fill"></div></div>
                    <div class="ql-async-job-foot">
                        <span id="eql-async-stage">${t('任务已提交…')}</span>
                        <span id="eql-async-hint">${t('可自由切换页签查看持仓/行情或浏览历史记录，完成后自动刷新并通知')}</span>
                    </div>
                </div>
                <p id="eql-status" class="ql-status-line" role="status" aria-live="polite">${t('就绪：点击美股快捷预设或调整参数即可运行真实 K 线组合回测。')}</p>
            </section>

            <section id="eql-result-section" class="ql-section" hidden>
                <div class="ql-section-head">
                    <div class="ql-title-wrap">
                        <h3 class="ql-subtitle" id="eql-result-title">${t('回测结果')}</h3>
                        <span id="eql-applied-badge" class="ql-badge" data-tone="ok" hidden>${t('已应用到实盘')}</span>
                    </div>
                    <div class="ql-result-actions">
                        <span class="ql-muted" id="eql-result-meta"></span>
                        <button type="button" id="eql-export-csv-btn" class="cyber-btn ql-mini-btn">${t('导出成交 CSV')}</button>
                        <button type="button" id="eql-export-json-btn" class="cyber-btn ql-mini-btn">${t('导出报告 JSON')}</button>
                    </div>
                </div>
                <div id="eql-compare-strip" class="ql-compare-strip" hidden></div>
                <div id="eql-kpi-grid" class="ql-kpi-grid"></div>

                <div class="ql-chart-box" style="margin-top:14px;">
                    <div class="ql-section-head" style="margin-bottom:6px;">
                        <span class="ql-muted">${t('账户净值曲线（青/红线）与同期 SPY/QQQ 基准')}</span>
                        <span class="ql-muted mono" id="eql-chart-range"></span>
                    </div>
                    <svg id="eql-chart-svg" class="ql-chart-svg" viewBox="0 0 900 190" preserveAspectRatio="none" role="img" aria-label="${t('美股回测净值曲线')}"></svg>
                </div>

                <div class="ql-chart-box" style="margin-top:14px;">
                    <div class="ql-section-head" style="margin-bottom:10px;">
                        <span class="ql-muted">${t('回测交易日历与月度收益矩阵')}</span>
                        <span class="ql-muted mono" id="eql-calendar-note"></span>
                    </div>
                    <div id="eql-calendar-mount"></div>
                </div>

                <div class="ql-two-col" style="margin-top:16px;">
                    <div>
                        <h4 class="ql-subtitle" style="margin-bottom:8px;">${t('Walk-Forward 多折检验（同期 SPY / QQQ）')}</h4>
                        <div class="ql-table-wrap">
                            <table class="ql-table">
                                <thead><tr><th>${t('折次')}</th><th>${t('区间')}</th><th>${t('大盘 (SPY/QQQ)')}</th><th class="ql-num">${t('笔数')}</th><th class="ql-num">${t('胜率')}</th><th class="ql-num">${t('净收益')}</th><th class="ql-num">PF</th></tr></thead>
                                <tbody id="eql-folds-body"></tbody>
                            </table>
                        </div>
                    </div>
                    <div>
                        <h4 class="ql-subtitle" style="margin-bottom:8px;">${t('分策略表现对比')}</h4>
                        <div class="ql-table-wrap">
                            <table class="ql-table">
                                <thead><tr><th>${t('策略')}</th><th class="ql-num">${t('笔数')}</th><th class="ql-num">${t('胜率')}</th><th class="ql-num">PF</th><th class="ql-num">${t('均值 R')}</th><th class="ql-num">${t('净收益')}</th></tr></thead>
                                <tbody id="eql-strategies-body"></tbody>
                            </table>
                        </div>
                    </div>
                </div>

                <div class="ql-two-col" style="margin-top:16px;">
                    <div>
                        <h4 class="ql-subtitle" style="margin-bottom:8px;">${t('分标的归因分析')}</h4>
                        <div class="ql-table-wrap">
                            <table class="ql-table">
                                <thead><tr><th>${t('标的 (板块)')}</th><th class="ql-num">${t('笔数')}</th><th class="ql-num">${t('胜率')}</th><th class="ql-num">PF</th><th class="ql-num">${t('均值 R')}</th><th class="ql-num">${t('净收益')}</th></tr></thead>
                                <tbody id="eql-symbols-body"></tbody>
                            </table>
                        </div>
                    </div>
                    <div>
                        <h4 class="ql-subtitle" style="margin-bottom:8px;">${t('分板块归因分析')}</h4>
                        <div class="ql-table-wrap">
                            <table class="ql-table">
                                <thead><tr><th>${t('板块')}</th><th class="ql-num">${t('笔数')}</th><th class="ql-num">${t('胜率')}</th><th class="ql-num">PF</th><th class="ql-num">${t('均值 R')}</th><th class="ql-num">${t('净收益')}</th></tr></thead>
                                <tbody id="eql-sectors-body"></tbody>
                            </table>
                        </div>
                    </div>
                </div>

                <div id="eql-verify-section" style="margin-top:16px;" hidden>
                    <h4 class="ql-subtitle" style="margin-bottom:8px;">${t('严谨度验证（防前视截断检验 · 成本敏感度 · PSR）')}</h4>
                    <div id="eql-verify-card" class="ql-ai-card"></div>
                </div>

                <div id="eql-ai-section" style="margin-top:16px;" hidden>
                    <h4 class="ql-subtitle" style="margin-bottom:8px;">${t('AI 量化诊断与反过拟合评审')}</h4>
                    <div id="eql-ai-card" class="ql-ai-card"></div>
                </div>

                <details class="quant-config-section" style="margin-top:14px;">
                    <summary>${t('最近模拟成交明细（最多 100 笔）')}</summary>
                    <div class="ql-table-wrap" style="margin-bottom:12px;">
                        <table class="ql-table">
                            <thead><tr><th>${t('入场 / 离场时间')}</th><th>${t('标的')}</th><th>${t('策略')}</th><th>${t('方向')}</th><th class="ql-num">${t('入场 / 离场价')}</th><th>${t('退出原因')}</th><th class="ql-num">${t('净盈亏 (R)')}</th></tr></thead>
                            <tbody id="eql-trades-body"></tbody>
                        </table>
                    </div>
                </details>
            </section>

            <section class="ql-section" aria-labelledby="eql-history-heading">
                <div class="ql-section-head">
                    <h3 id="eql-history-heading" class="ql-subtitle">${t('历史美股回测记录')}</h3>
                    <div class="ql-result-actions">
                        <select id="eql-history-filter" class="cyber-input" style="height:30px;padding:0 10px;width:auto;min-width:140px;font-size:12px;">
                            <option value="all">${t('全部策略')}</option>
                            <option value="xsec_momentum">${t('含横截面动量 (L3/S3)')}</option>
                            <option value="ibs_rsi2_daily">${t('含蓝筹恐慌回归 (IBS+RSI2)')}</option>
                            <option value="crypto_proxy_zscore">${t('含 BTC 跨市场残差')}</option>
                            <option value="gtx">${t('Post-Only GTX 挂单')}</option>
                        </select>
                        <button type="button" id="eql-prune-btn" class="cyber-btn ql-mini-btn">${t('清理旧记录')}</button>
                    </div>
                </div>
                <div id="eql-history-list" class="ql-history-list"></div>
                <div id="eql-history-pager" class="ql-pager" hidden></div>
            </section>

            <dialog id="eql-apply-dialog" class="ql-apply-dialog" aria-labelledby="eql-apply-modal-title">
                <div class="ql-dialog-inner">
                    <div class="ql-dialog-head">
                        <h3 id="eql-apply-modal-title">${t('预览并确认应用美股回测参数')}</h3>
                        <button type="button" id="eql-apply-close-btn" class="cyber-btn ql-mini-btn">${t('关闭')}</button>
                    </div>
                    <div id="eql-apply-modal-body"></div>
                </div>
            </dialog>
        `;

        // Render preset pills
        const presetWrap = el('eql-presets');
        PRESETS.forEach((p) => {
            const btn = make('button', 'cyber-btn ql-preset-btn', t(p.name));
            btn.type = 'button';
            btn.addEventListener('click', () => {
                if (el('eql-prompt')) el('eql-prompt').value = p.prompt;
                writeForm(p.params);
                setStatus(`${t('已载入预设')}：${t(p.name)}`, 'ok');
            });
            presetWrap.append(btn);
        });

        el('eql-parse-btn').addEventListener('click', handleParsePrompt);
        el('eql-run-btn').addEventListener('click', () => handleRun(false));
        el('eql-run-ai-btn').addEventListener('click', () => handleRun(true));
        el('eql-verify-btn').addEventListener('click', handleVerifyCurrent);
        el('eql-diagnose-btn').addEventListener('click', handleDiagnoseOnly);
        el('eql-apply-btn').addEventListener('click', handleOpenApplyPreview);
        el('eql-set-baseline-btn').addEventListener('click', () => {
            if (!currentResult) return;
            baselineResult = currentResult;
            renderCompare();
            renderHistory();
            updateStepIndicator();
            setStatus(`${t('已将当前结果设为 A/B 对比基准')}（${currentResult.params.label || currentResult.id.slice(-6)}）。`, 'ok');
        });
        el('eql-export-csv-btn').addEventListener('click', exportTradesCsv);
        el('eql-export-json-btn').addEventListener('click', exportReportJson);
        el('eql-apply-close-btn').addEventListener('click', closeApplyModal);
        el('eql-apply-dialog').addEventListener('click', (e) => {
            if (e.target === el('eql-apply-dialog')) closeApplyModal();
        });
        el('eql-history-filter').addEventListener('change', (e) => {
            historyFilterStrategy = e.target.value || 'all';
            historyPage = 1;
            renderHistory();
        });
        el('eql-prune-btn').addEventListener('click', handlePruneRuns);
        el('eql-async-dismiss')?.addEventListener('click', () => {
            if (el('eql-async-job-bar')) el('eql-async-job-bar').hidden = true;
        });
    }

    function stopActiveJobTimers() {
        if (activeJobPollTimer) { clearTimeout(activeJobPollTimer); activeJobPollTimer = null; }
        if (activeJobElapsedTimer) { clearInterval(activeJobElapsedTimer); activeJobElapsedTimer = null; }
    }

    function renderAsyncJobBar(job) {
        const bar = el('eql-async-job-bar');
        if (!bar) return;
        if (!job) {
            bar.hidden = true;
            return;
        }
        bar.hidden = false;
        const state = job.status === 'done' ? 'done' : job.status === 'error' ? 'error' : 'running';
        bar.dataset.state = state;
        const pct = Math.max(0, Math.min(100, Math.round(Number(job.progressPct ?? (state === 'done' ? 100 : 10)))));
        if (el('eql-async-title')) el('eql-async-title').textContent = t(job.title || '后台异步任务');
        const badge = el('eql-async-badge');
        if (badge) {
            badge.textContent = state === 'done' ? t('已完成') : state === 'error' ? t('执行失败') : t('后台异步执行中');
            badge.dataset.tone = state === 'done' ? 'ok' : state === 'error' ? 'error' : 'warn';
        }
        if (el('eql-async-pct')) el('eql-async-pct').textContent = `${pct}%`;
        if (el('eql-async-fill')) el('eql-async-fill').style.width = `${pct}%`;
        if (el('eql-async-stage')) el('eql-async-stage').textContent = state === 'error' ? (job.message || t('任务执行失败')) : t(job.stage || '执行中…');
        if (el('eql-async-hint')) {
            el('eql-async-hint').textContent = state === 'running'
                ? t('可自由切换页签查看持仓/行情或浏览历史记录，完成后自动刷新并通知')
                : state === 'done'
                    ? t('结果已自动载入下方报告区')
                    : t('请检查参数或稍后重试');
        }
        if (el('eql-async-dismiss')) el('eql-async-dismiss').hidden = state === 'running';
        const elapsedMs = Number.isFinite(Number(job.elapsedMs)) ? Number(job.elapsedMs) : (Date.now() - (job.startedAt || Date.now()));
        if (el('eql-async-elapsed')) el('eql-async-elapsed').textContent = `${t('已耗时')} ${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s`;
    }

    function applyCompletedAsyncJob(job) {
        if (job.kind === 'run' && job.result) {
            currentResult = job.result;
            currentDiagnosis = job.aiDiagnosis || null;
            currentAppliedAt = job.appliedAt || null;
            currentVerification = null;
            renderResult();
            renderVerification();
            void loadHistory();
            setStatus(
                `${t('回测完成')}（${(currentResult.durationMs / 1000).toFixed(1)}s · ${currentResult.summary.totalTrades} ${t('笔交易')} · ${t('缓存命中')} ${currentResult.dataWindow.cachedSymbols}/${currentResult.params.symbols.length}）。`,
                'ok',
            );
            window.monitor?.showToast?.(t('美股永续回测'), `${t('回测完成')} · ${currentResult.summary.totalTrades} ${t('笔交易')}`, 'success');
        } else if (job.kind === 'verify' && job.verification) {
            currentVerification = job.verification;
            renderVerification();
            const lh = currentVerification?.lookahead;
            const cs = currentVerification?.costSensitivity;
            const lhText = lh?.status === 'clean' ? t('防前视通过') : lh?.status === 'mismatch' ? t('发现前视偏移') : t('样本不足');
            setStatus(`${t('严谨度验证完成')}：${lhText} · 2x ${cs?.survivesStress20x ? t('存活') : t('承压')}。`, lh?.status === 'mismatch' ? 'error' : 'ok');
            window.monitor?.showToast?.(t('严谨度验证'), `${lhText} · 2x ${cs?.survivesStress20x ? t('存活') : t('承压')}`, lh?.status === 'mismatch' ? 'warning' : 'success');
        } else if (job.kind === 'diagnose' && job.aiDiagnosis) {
            currentDiagnosis = job.aiDiagnosis;
            renderDiagnosis();
            updateStepIndicator();
            void loadHistory();
            setStatus(t('已完成 AI 量化诊断。'), 'ok');
            window.monitor?.showToast?.(t('AI 诊断'), job.aiDiagnosis?.headline || t('已完成 AI 量化诊断。'), 'success');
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
            const node = el('eql-async-elapsed');
            if (node) node.textContent = `${t('已耗时')} ${((Date.now() - startedAtLocal) / 1000).toFixed(1)}s`;
        }, 250);

        const poll = async () => {
            if (!activeJob) return;
            try {
                const data = await api(`/api/tokenized-stock-contracts/backtest/jobs/${encodeURIComponent(activeJob.jobId)}`);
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
                    const errMsg = data.message || t('任务执行失败');
                    setStatus(`${t('任务执行失败')}：${errMsg}`, 'error');
                    window.monitor?.showToast?.(t('美股永续回测'), errMsg, 'error');
                    return;
                }
            } catch (err) {
                stopActiveJobTimers();
                setBusy(false);
                activeJob = { ...activeJob, status: 'error', message: err.message };
                renderAsyncJobBar(activeJob);
                setStatus(`${t('轮询任务状态失败')}：${err.message}`, 'error');
                return;
            }
            activeJobPollTimer = setTimeout(() => void poll(), 700);
        };
        activeJobPollTimer = setTimeout(() => void poll(), 600);
    }

    async function syncActiveJob() {
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest/jobs');
            if (data.activeJob && data.activeJob.status === 'running') {
                if (!activeJob || activeJob.jobId !== data.activeJob.jobId || !activeJobPollTimer) {
                    trackAsyncJob(data.activeJob);
                }
            }
        } catch {
            // Ignore when unauthenticated or endpoint unavailable
        }
    }

    function readForm() {
        const enabledStrategies = [];
        if (el('eql-strat-xsec')?.checked) enabledStrategies.push('xsec_momentum');
        if (el('eql-strat-ibs')?.checked) enabledStrategies.push('ibs_rsi2_daily');
        if (el('eql-strat-cross')?.checked) enabledStrategies.push('crypto_proxy_zscore');
        if (!enabledStrategies.length) enabledStrategies.push('xsec_momentum', 'ibs_rsi2_daily', 'crypto_proxy_zscore');

        const rawSyms = String(el('eql-symbols')?.value || '')
            .split(/[,;\s]+/)
            .map((s) => s.trim().toUpperCase())
            .filter(Boolean);

        return {
            symbols: rawSyms,
            enabledStrategies,
            days: Number(el('eql-days')?.value || 45),
            budgetUsdt: Number(el('eql-budget')?.value || 300),
            riskPercent: Number(el('eql-risk')?.value || 2.0),
            executionStyle: el('eql-exec')?.value === 'gtx' ? 'gtx' : 'market',
            stopAtrMult: Number(el('eql-slAtr')?.value || 1.8),
            takeProfitRMultiple: Number(el('eql-tpR')?.value || 2.2),
            breakevenRMultiple: Number(el('eql-beR')?.value || 1.2),
            weekendGuardMode: el('eql-weekend')?.value || 'allow',
            preMarketGateMode: el('eql-premarket-gate')?.value || 'balanced',
            maxConcurrentPositions: Number(el('eql-concurrent')?.value || 3),
            maxSectorPositions: Number(el('eql-sectorCap')?.value || 2),
            folds: Number(el('eql-folds')?.value || 3),
            maxHoldingHours: Number(el('eql-holdHours')?.value || 72),
            postSlCooldownMinutes: Number(el('eql-cooldown')?.value || 0),
            gtxTtlMinutes: Number(el('eql-gtxTtl')?.value || 90),
            require4hAlignment: Boolean(el('eql-align4h')?.checked),
            feeBpsPerSide: Number(el('eql-fee')?.value || 4),
            slippageBpsPerSide: Number(el('eql-slip')?.value || 2),
            allowOvernightEntries: Boolean(el('eql-overnight')?.checked),
            label: String(el('eql-label')?.value || '').trim(),
        };
    }

    function writeForm(p) {
        if (!p) return;
        if (el('eql-symbols') && Array.isArray(p.symbols)) el('eql-symbols').value = p.symbols.join(',');
        const strats = Array.isArray(p.enabledStrategies) ? p.enabledStrategies : ['xsec_momentum', 'ibs_rsi2_daily', 'crypto_proxy_zscore'];
        if (el('eql-strat-xsec')) el('eql-strat-xsec').checked = strats.includes('xsec_momentum');
        if (el('eql-strat-ibs')) el('eql-strat-ibs').checked = strats.includes('ibs_rsi2_daily');
        if (el('eql-strat-cross')) el('eql-strat-cross').checked = strats.includes('crypto_proxy_zscore');
        if (el('eql-strat-orb')) el('eql-strat-orb').checked = strats.includes('orb_30m_regular');
        if (el('eql-strat-4h')) el('eql-strat-4h').checked = strats.includes('midterm_4h_trend');
        if (el('eql-strat-pullback')) el('eql-strat-pullback').checked = strats.includes('trend_pullback');
        if (el('eql-strat-breakout')) el('eql-strat-breakout').checked = strats.includes('volatility_breakout');
        const map = {
            'eql-days': p.days,
            'eql-budget': p.budgetUsdt,
            'eql-risk': p.riskPercent,
            'eql-exec': p.executionStyle || 'market',
            'eql-slAtr': p.stopAtrMult,
            'eql-tpR': p.takeProfitRMultiple,
            'eql-beR': p.breakevenRMultiple,
            'eql-weekend': p.weekendGuardMode || 'allow',
            'eql-premarket-gate': p.preMarketGateMode || 'off',
            'eql-concurrent': p.maxConcurrentPositions,
            'eql-sectorCap': p.maxSectorPositions,
            'eql-folds': p.folds,
            'eql-holdHours': p.maxHoldingHours,
            'eql-cooldown': p.postSlCooldownMinutes,
            'eql-gtxTtl': p.gtxTtlMinutes,
            'eql-fee': p.feeBpsPerSide ?? 4,
            'eql-slip': p.slippageBpsPerSide ?? 2,
            'eql-label': p.label || '',
        };
        for (const [id, val] of Object.entries(map)) {
            if (el(id) && val !== undefined && val !== null) el(id).value = String(val);
        }
        if (el('eql-align4h')) el('eql-align4h').checked = Boolean(p.require4hAlignment);
        if (el('eql-overnight')) el('eql-overnight').checked = Boolean(p.allowOvernightEntries);
    }

    async function handleParsePrompt() {
        const prompt = String(el('eql-prompt')?.value || '').trim();
        if (!prompt) {
            setStatus(t('请先输入想要验证的美股策略或参数想法。'), 'warn');
            return;
        }
        setBusy(true);
        showBusyOverlay(t('正在解析美股回测想法…'), t('将自然语言转换为美股回测参数配置'));
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest/parse-prompt', {
                method: 'POST',
                body: JSON.stringify({ prompt, currentParams: readForm() }),
            });
            writeForm(data.params);
            const src = data.source === 'llm' ? `AI (${data.model || 'LLM'})` : t('规则引擎');
            setStatus(`${src}：${data.explanation || t('已生成参数')}`, 'ok');
        } catch (err) {
            setStatus(`${t('解析失败')}：${err.message}`, 'error');
        } finally {
            hideBusyOverlay();
            setBusy(false);
        }
    }

    async function handleRun(includeAiDiagnosis, overrideParams = null) {
        if (busy) return;
        const params = overrideParams ? { ...overrideParams } : readForm();
        if (overrideParams) writeForm(params);
        setBusy(true);
        setStatus(t('已提交后台异步美股回测任务，可自由切换页面…'));
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest', {
                method: 'POST',
                body: JSON.stringify({ ...params, includeAiDiagnosis, async: true }),
            });
            if (data.async && data.jobId) {
                trackAsyncJob(data);
                return;
            }
            applyCompletedAsyncJob({ kind: 'run', result: data.result, aiDiagnosis: data.aiDiagnosis, appliedAt: data.appliedAt || null });
            setBusy(false);
        } catch (err) {
            setStatus(`${t('美股回测失败')}：${err.message}`, 'error');
            window.monitor?.showToast?.(t('美股永续回测'), err.message, 'error');
            setBusy(false);
        }
    }

    async function handleVerifyCurrent() {
        if (!currentResult || busy) return;
        setBusy(true);
        setStatus(t('已提交后台异步美股严谨度检验任务，可自由切换页面…'));
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest/verify', {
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
            setStatus(`${t('严谨度验证失败')}：${err.message}`, 'error');
            window.monitor?.showToast?.(t('严谨度验证'), err.message, 'error');
            setBusy(false);
        }
    }

    function renderVerification() {
        const sec = el('eql-verify-section');
        const card = el('eql-verify-card');
        if (!sec || !card) return;
        if (!currentVerification) {
            sec.hidden = true;
            return;
        }
        sec.hidden = false;
        card.replaceChildren();
        const { lookahead: lh, costSensitivity: cs, checkedAt } = currentVerification;
        const lhMeta = {
            clean: { text: t('防前视截断：通过（零偏移）'), tone: 'ok' },
            mismatch: { text: `${t('防前视截断：发现偏移')}（${(lh?.mismatches || []).length}）`, tone: 'error' },
            inconclusive: { text: t('防前视截断：样本不足'), tone: 'warn' },
        }[lh?.status] || { text: t('防前视截断：未知'), tone: '' };

        const head = make('div', 'ql-section-head');
        const badges = make('div', 'ql-title-wrap');
        const b1 = make('span', 'ql-badge', lhMeta.text); b1.dataset.tone = lhMeta.tone;
        const b2 = make('span', 'ql-badge', cs?.survivesStress15x ? t('1.5x 成本压测：存活') : t('1.5x 成本压测：承压'));
        b2.dataset.tone = cs?.survivesStress15x ? 'ok' : 'warn';
        const b3 = make('span', 'ql-badge', cs?.survivesStress20x ? t('2.0x 成本压测：存活') : t('2.0x 成本压测：承压'));
        b3.dataset.tone = cs?.survivesStress20x ? 'ok' : 'warn';
        badges.append(b1, b2, b3);
        head.append(badges, make('span', 'ql-muted', fmtDate(checkedAt)));
        card.append(head);

        card.append(make(
            'p',
            'ql-muted',
            `${t('截断比例')} ${Math.round((lh?.cutFraction ?? 0.6) * 100)}%（${lh?.fullTradesBeforeCut ?? 0} / ${lh?.truncatedTradesBeforeCut ?? 0}）` +
                (cs?.degradationPct20x != null ? ` · 2.0x ${t('收益衰减')} ${cs.degradationPct20x}%` : ''),
        ));

        if (Array.isArray(lh?.mismatches) && lh.mismatches.length) {
            const ul = make('ul', 'ql-list');
            for (const m of lh.mismatches) ul.append(make('li', 'ql-neg', m.detail || JSON.stringify(m)));
            card.append(ul);
        }

        const wrap = make('div', 'ql-table-wrap');
        const table = make('table', 'ql-table');
        table.innerHTML = `<thead><tr><th>${t('成本乘数')}</th><th class="ql-num">${t('笔数')}</th><th class="ql-num">${t('胜率')}</th><th class="ql-num">${t('净收益')}</th><th class="ql-num">${t('收益率')}</th><th class="ql-num">PF</th><th class="ql-num">${t('最大回撤')}</th><th class="ql-num">${t('PSR 显著性')}</th></tr></thead>`;
        const tbody = make('tbody');
        for (const pt of cs?.points || []) {
            const tr = make('tr');
            tr.append(
                make('td', 'mono', `${Number(pt.costMultiplier).toFixed(1)}x`),
                make('td', 'ql-num mono', pt.trades),
                make('td', 'ql-num mono', `${Number(pt.winRatePct).toFixed(1)}%`),
                make('td', `ql-num mono ${pt.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(pt.netPnlUsdt, ' U')),
                make('td', `ql-num mono ${pt.returnPct >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(pt.returnPct, '%', 1)),
                make('td', 'ql-num mono', Number(pt.profitFactor).toFixed(2)),
                make('td', 'ql-num mono', `-${Number(pt.maxDrawdownPct).toFixed(1)}%`),
                make('td', `ql-num mono ${pt.psr >= 0.8 ? 'ql-pos' : pt.psr >= 0.5 ? '' : 'ql-neg'}`, `${(Number(pt.psr) * 100).toFixed(1)}%`),
            );
            tbody.append(tr);
        }
        table.append(tbody);
        wrap.append(table);
        card.append(wrap);
    }

    async function handleDiagnoseOnly() {
        if (!currentResult || busy) return;
        setBusy(true);
        setStatus(t('已提交后台异步 AI 诊断任务，可自由切换页面…'));
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest/diagnose', {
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
            setStatus(`${t('AI 诊断失败')}：${err.message}`, 'error');
            setBusy(false);
        }
    }

    async function handleOpenApplyPreview() {
        if (!currentResult) return;
        setBusy(true);
        showBusyOverlay(t('正在比对美股实盘配置差异…'));
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest/apply/preview', {
                method: 'POST',
                body: JSON.stringify({ runId: currentResult.id }),
            });
            currentApplyPreview = data.preview;
            renderApplyModal(data.preview);
            const dlg = el('eql-apply-dialog');
            if (dlg && typeof dlg.showModal === 'function') {
                if (!dlg.open) dlg.showModal();
            } else if (dlg) {
                dlg.setAttribute('open', '');
            }
        } catch (err) {
            setStatus(`${t('读取配置差异失败')}：${err.message}`, 'error');
        } finally {
            hideBusyOverlay();
            setBusy(false);
        }
    }

    function closeApplyModal() {
        const dlg = el('eql-apply-dialog');
        if (dlg && dlg.open && typeof dlg.close === 'function') dlg.close();
        else if (dlg) dlg.removeAttribute('open');
    }

    function renderApplyModal(preview) {
        const body = el('eql-apply-modal-body');
        if (!body) return;
        body.replaceChildren();

        const gateBox = make('div', 'ql-badge', preview.passedQualityGate ? t('通过稳健质量门禁') : t('未通过全部质量门禁（可人工确认覆盖）'));
        gateBox.dataset.tone = preview.passedQualityGate ? 'ok' : 'warn';
        body.append(gateBox);

        if (preview.warnings?.length) {
            const ul = make('ul', 'ql-list');
            for (const w of preview.warnings) ul.append(make('li', '', w));
            body.append(ul);
        }

        const tblWrap = make('div', 'ql-table-wrap');
        tblWrap.style.marginTop = '12px';
        const tbl = make('table', 'ql-table');
        tbl.innerHTML = `<thead><tr><th>${t('配置项')}</th><th>${t('当前实盘值')}</th><th>${t('回测新值')}</th><th>${t('状态')}</th></tr></thead>`;
        const tb = make('tbody');
        for (const d of preview.diffs || []) {
            const tr = make('tr');
            tr.append(
                make('td', '', t(d.label)),
                make('td', 'mono ql-muted', d.currentValue || '--'),
                make('td', d.changed ? 'mono ql-pos' : 'mono', d.nextValue || '--'),
                make('td', '', d.changed ? t('将更新') : t('一致')),
            );
            tb.append(tr);
        }
        tbl.append(tb);
        tblWrap.append(tbl);
        body.append(tblWrap);

        if (preview.protectedNotes?.length) {
            const noteBox = make('div', 'ql-muted');
            noteBox.style.marginTop = '10px';
            noteBox.style.fontSize = '12px';
            for (const n of preview.protectedNotes) {
                const p = make('p', '', `• ${n}`);
                p.style.margin = '4px 0';
                noteBox.append(p);
            }
            body.append(noteBox);
        }

        const actions = make('div', 'ql-actions');
        actions.style.marginTop = '14px';
        const confirmBtn = make(
            'button',
            'cyber-btn',
            preview.changedCount === 0
                ? t('无参数变化')
                : preview.passedQualityGate
                    ? t('确认应用到美股运行配置')
                    : t('我已了解风险，强制应用参数'),
        );
        confirmBtn.type = 'button';
        confirmBtn.disabled = preview.changedCount === 0;
        confirmBtn.addEventListener('click', () => handleConfirmApply(!preview.passedQualityGate));
        const cancelBtn = make('button', 'cyber-btn', t('取消'));
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', closeApplyModal);
        actions.append(confirmBtn, cancelBtn);
        body.append(actions);
    }

    async function handleConfirmApply(force) {
        if (!currentApplyPreview) return;
        closeApplyModal();
        setBusy(true);
        showBusyOverlay(t('正在安全写入美股运行配置…'));
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest/apply', {
                method: 'POST',
                body: JSON.stringify({ runId: currentApplyPreview.runId, force }),
            });
            currentAppliedAt = data.appliedAt;
            renderResult();
            await Promise.allSettled([
                loadHistory(),
                window.QuantUI?.refreshAfterConfigApply
                    ? window.QuantUI.refreshAfterConfigApply({ source: 'us_equity_lab', scopes: ['us_equity'] })
                    : window.UsEquityPerp?.refresh?.({ syncConfigForm: true }),
            ]);
            setStatus(data.message || t('已应用参数到美股运行配置。'), 'ok');
            window.monitor?.showToast?.(t('美股参数应用'), data.message || t('已应用到运行配置'), 'success');
        } catch (err) {
            setStatus(`${t('应用参数失败')}：${err.message}`, 'error');
            window.monitor?.showToast?.(t('美股参数应用'), err.message, 'error');
        } finally {
            hideBusyOverlay();
            setBusy(false);
        }
    }

    function exportTradesCsv() {
        if (!currentResult) return;
        const rows = [['entry_time', 'exit_time', 'symbol', 'sector', 'strategy', 'side', 'execution', 'entry_price', 'exit_price', 'stop_loss', 'take_profit', 'notional_usdt', 'fee_usdt', 'net_pnl_usdt', 'r_multiple', 'holding_hours', 'exit_reason', 'fold']];
        for (const tr of currentResult.trades || []) {
            rows.push([
                tr.entryTime, tr.exitTime, tr.symbol, tr.sector, tr.strategy, tr.side, tr.executionStyle,
                tr.entryPrice, tr.exitPrice, tr.stopLoss, tr.takeProfit, tr.notionalUsdt, tr.feeUsdt,
                tr.netPnlUsdt, tr.rMultiple, tr.holdingHours, tr.exitReason, tr.foldIndex + 1,
            ]);
        }
        const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
        const filename = `us-equity-lab-${currentResult.id}-trades.csv`;
        if (window.QuantUI?.downloadBlob) window.QuantUI.downloadBlob(csv, filename, 'text/csv;charset=utf-8');
        else {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
            a.download = filename; a.click();
        }
        window.monitor?.showToast?.(t('导出完成'), filename, 'success');
    }

    function exportReportJson() {
        if (!currentResult) return;
        const payload = JSON.stringify({ result: currentResult, aiDiagnosis: currentDiagnosis, appliedAt: currentAppliedAt }, null, 2);
        const filename = `us-equity-lab-${currentResult.id}-report.json`;
        if (window.QuantUI?.downloadBlob) window.QuantUI.downloadBlob(payload, filename, 'application/json;charset=utf-8');
        else {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([payload], { type: 'application/json;charset=utf-8' }));
            a.download = filename; a.click();
        }
        window.monitor?.showToast?.(t('导出完成'), filename, 'success');
    }

    function renderCompare() {
        const box = el('eql-compare-strip');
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
        const baseName = baselineResult.params.label || baselineResult.id.slice(-6);
        box.append(make('strong', '', `${t('对比基准')}「${baseName}」：`));
        const addItem = (label, text, good) => {
            const wrap = make('span', 'ql-compare-item');
            wrap.append(make('span', 'ql-muted', t(label)), make('span', good ? 'mono ql-pos' : 'mono ql-neg', text));
            box.append(wrap);
        };
        addItem('Δ净收益', fmtSigned(dPnl, ' U'), dPnl >= 0);
        addItem('ΔPF', fmtSigned(dPf, ''), dPf >= 0);
        addItem('Δ胜率', fmtSigned(dWr, '%', 1), dWr >= 0);
        addItem('Δ最大回撤', fmtSigned(dMdd, '%', 1), dMdd <= 0);
    }

    function renderEquityChart(curve, initialEquity, dw) {
        const svg = el('eql-chart-svg');
        if (!svg) return;
        svg.replaceChildren();
        if (!Array.isArray(curve) || curve.length < 2) {
            if (el('eql-chart-range')) el('eql-chart-range').textContent = t('暂无足够净值曲线样本');
            return;
        }
        const W = 900, H = 190, PAD_X = 12, PAD_Y = 16;
        const vals = curve.map((p) => Number(p.equity));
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

        const pts = curve.map((p, i) => `${toX(i).toFixed(1)},${toY(Number(p.equity)).toFixed(1)}`).join(' ');
        const isPos = vals[vals.length - 1] >= initialEquity;
        const area = document.createElementNS(ns, 'polygon');
        area.setAttribute('points', `${PAD_X},${H - PAD_Y} ${pts} ${W - PAD_X},${H - PAD_Y}`);
        area.setAttribute('fill', isPos ? 'rgba(0,243,255,0.12)' : 'rgba(255,68,102,0.12)');
        svg.append(area);

        const poly = document.createElementNS(ns, 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', isPos ? '#00f3ff' : '#ff4466');
        poly.setAttribute('stroke-width', '2');
        poly.setAttribute('points', pts);
        svg.append(poly);

        if (el('eql-chart-range')) {
            el('eql-chart-range').textContent =
                `${t('最低')} ${minV.toFixed(2)} U · ${t('最高')} ${maxV.toFixed(2)} U · ${t('期末')} ${vals[vals.length - 1].toFixed(2)} U · SPY ${fmtSigned(dw?.spyReturnPct, '%', 1)} / QQQ ${fmtSigned(dw?.qqqReturnPct, '%', 1)}`;
        }
    }

    function renderGroupTable(tbodyId, rows, emptyMsg) {
        const tb = el(tbodyId);
        if (!tb) return;
        tb.replaceChildren();
        if (!Array.isArray(rows) || !rows.length) {
            const tr = make('tr');
            const td = make('td', 'ql-muted', t(emptyMsg));
            td.colSpan = 6;
            tr.append(td);
            tb.append(tr);
            return;
        }
        for (const r of rows) {
            const tr = make('tr');
            tr.append(
                make('td', '', t(r.label)),
                make('td', 'ql-num mono', r.trades),
                make('td', 'ql-num mono', `${Number(r.winRatePct).toFixed(1)}%`),
                make('td', 'ql-num mono', Number(r.profitFactor).toFixed(2)),
                make('td', `ql-num mono ${r.avgR >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(r.avgR, 'R')),
                make('td', `ql-num mono ${r.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(r.netPnlUsdt, ' U')),
            );
            tb.append(tr);
        }
    }

    function renderDiagnosis() {
        const sec = el('eql-ai-section');
        const card = el('eql-ai-card');
        if (!sec || !card) return;
        if (!currentDiagnosis) {
            sec.hidden = true;
            return;
        }
        sec.hidden = false;
        card.replaceChildren();
        const d = currentDiagnosis;
        const verdictMeta = {
            pass: { text: t('通过稳健初筛'), tone: 'ok' },
            caution: { text: t('中性偏谨慎'), tone: 'warn' },
            reject: { text: t('不建议上线'), tone: 'error' },
        }[d.verdict] || { text: t('待评估'), tone: '' };
        const riskMeta = {
            low: { text: t('过拟合风险：低'), tone: 'ok' },
            medium: { text: t('过拟合风险：中'), tone: 'warn' },
            high: { text: t('过拟合风险：高'), tone: 'error' },
        }[d.overfitRisk] || { text: t('过拟合风险：未知'), tone: '' };

        const head = make('div', 'ql-section-head');
        const badges = make('div', 'ql-title-wrap');
        const b1 = make('span', 'ql-badge', verdictMeta.text); b1.dataset.tone = verdictMeta.tone;
        const b2 = make('span', 'ql-badge', riskMeta.text); b2.dataset.tone = riskMeta.tone;
        const b3 = make('span', 'ql-badge', d.source === 'llm' ? `LLM · ${d.model || 'AI'}` : t('确定性规则诊断'));
        badges.append(b1, b2, b3);
        head.append(badges, make('span', 'ql-muted', fmtDate(d.generatedAt)));
        card.append(head);

        card.append(make('strong', '', d.headline));
        card.append(make('p', 'ql-muted', d.overfitReason));

        const cols = make('div', 'ql-two-col');
        const mkList = (title, items) => {
            const box = make('div');
            box.append(make('h5', 'ql-subtitle', t(title)));
            const ul = make('ul', 'ql-list');
            for (const x of items || []) ul.append(make('li', '', x));
            box.append(ul);
            return box;
        };
        cols.append(mkList('核心优势', d.strengths), mkList('风险与短板', d.weaknesses));
        card.append(cols);

        if (Array.isArray(d.experiments) && d.experiments.length) {
            const expWrap = make('div');
            expWrap.style.marginTop = '12px';
            expWrap.append(make('h5', 'ql-subtitle', t('推荐对照实验（一键套用重跑）')));
            const grid = make('div', 'ql-exp-grid');
            for (const exp of d.experiments) {
                const ec = make('div', 'ql-exp-card');
                ec.append(make('strong', '', exp.title), make('p', 'ql-muted', exp.hypothesis));
                const btn = make('button', 'cyber-btn ql-mini-btn', t('套用并重跑'));
                btn.type = 'button';
                btn.addEventListener('click', () => {
                    if (!baselineResult && currentResult) baselineResult = currentResult;
                    handleRun(false, exp.resolvedParams);
                });
                ec.append(btn);
                grid.append(ec);
            }
            expWrap.append(grid);
            card.append(expWrap);
        }
    }

    function renderResult() {
        const sec = el('eql-result-section');
        if (!sec || !currentResult) {
            if (sec) sec.hidden = true;
            return;
        }
        sec.hidden = false;
        const r = currentResult;
        const s = r.summary;
        const dw = r.dataWindow || {};
        el('eql-result-title').textContent = r.params.label || `${t('美股组合回测')} (${r.params.days}d)`;
        if (el('eql-applied-badge')) el('eql-applied-badge').hidden = !currentAppliedAt;
        el('eql-result-meta').textContent = `${fmtDay(dw.startAt)} ~ ${fmtDay(dw.endAt)} · ${dw.interval || '1h'} · ${r.params.executionStyle === 'gtx' ? 'GTX' : t('市价')} · ${(r.durationMs / 1000).toFixed(1)}s`;

        renderCompare();

        const kpi = el('eql-kpi-grid');
        kpi.replaceChildren();
        const addKpi = (label, value, sub, tone = '') => {
            const box = make('div', 'ql-kpi');
            box.append(make('span', 'ql-kpi-label', t(label)));
            const v = make('strong', `ql-kpi-val mono ${tone}`, value);
            box.append(v, make('span', 'ql-kpi-sub', sub));
            kpi.append(box);
        };
        addKpi('净盈亏 / 收益率', fmtSigned(s.netPnlUsdt, ' U'), `${fmtSigned(s.returnPct, '%')} · ${t('期末')} ${s.finalEquity} U`, s.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg');
        addKpi('盈亏比 (PF)', Number(s.profitFactor).toFixed(2), `${t('单笔期望')} ${fmtSigned(s.expectancyR, 'R')} · Calmar ${s.calmarRatio}`, s.profitFactor >= 1.2 ? 'ql-pos' : s.profitFactor < 1 ? 'ql-neg' : '');
        addKpi('模拟交易 / 胜率', `${s.totalTrades} (${s.winRatePct}%)`, `${t('多')} ${s.longTrades}(${fmtSigned(s.longPnlUsdt, 'U', 1)}) / ${t('空')} ${s.shortTrades}(${fmtSigned(s.shortPnlUsdt, 'U', 1)})`);
        addKpi('最大回撤 / 连亏', `-${Number(s.maxDrawdownPct).toFixed(2)}%`, `-${Number(s.maxDrawdownUsdt).toFixed(2)} U · ${t('最大连亏')} ${s.maxConsecutiveLosses}`);
        addKpi('Walk-Forward 一致性', `${s.positiveFolds} / ${s.totalFolds}`, `${t('均盈')} +${s.avgWinUsdt} / ${t('均亏')} ${s.avgLossUsdt} U`, s.positiveFolds >= Math.ceil(s.totalFolds / 2) ? 'ql-pos' : 'ql-neg');
        addKpi(
            r.params.executionStyle === 'gtx' ? 'GTX 成交率 / 费滑' : '总费率与滑点',
            r.params.executionStyle === 'gtx' ? `${s.gtxFillRatePct}%` : `${s.totalFeesUsdt} U`,
            r.params.executionStyle === 'gtx'
                ? `${s.gtxFilled}/${s.gtxPlaced} ${t('成交')} ${s.gtxIndeterminate ? t('无法判定') + ' ' + s.gtxIndeterminate : ''} · ${t('费滑')} ${s.totalFeesUsdt} U`
                : `${t('评估')} ${s.barsEvaluated} ${t('根 K 线')} · ${t('均持仓')} ${s.avgHoldingHours}h`,
        );

        renderEquityChart(r.equityCurve, s.initialEquity, dw);

        // 美股回测可视化交易日历（全量 r.trades）
        const eqlCalHost = el('eql-calendar-mount');
        if (eqlCalHost && window.QuantUI?.TradingCalendar) {
            const calTrades = (r.trades || []).map((tr) => ({
                symbol: tr.symbol,
                assetClass: 'us_equity',
                side: tr.side,
                strategy: tr.strategy,
                exitReason: tr.exitReason,
                entryTime: tr.entryTime,
                exitTime: tr.exitTime,
                entryPrice: tr.entryPrice,
                exitPrice: tr.exitPrice,
                pnl: tr.netPnlUsdt,
                fee: tr.feeUsdt,
                rMultiple: tr.rMultiple,
                holdingHours: tr.holdingHours,
            }));
            const noteNode = el('eql-calendar-note');
            if (noteNode) {
                noteNode.textContent = `${t('共')} ${calTrades.length} ${t('笔模拟平仓 · 点击月份可切换逐日明细')}`;
            }
            if (!eqlCalHost.__tcalInstance) {
                eqlCalHost.__tcalInstance = window.QuantUI.TradingCalendar.mount(eqlCalHost, {
                    defaultView: 'year',
                    trades: calTrades,
                });
            } else {
                eqlCalHost.__tcalInstance.update({
                    defaultView: 'year',
                    trades: calTrades,
                });
            }
        }

        // Walk-Forward folds
        const foldsBody = el('eql-folds-body');
        foldsBody.replaceChildren();
        const regimeMap = { bull: t('偏多'), range: t('震荡'), bear: t('偏空') };
        for (const f of r.folds || []) {
            const tr = make('tr');
            tr.append(
                make('td', 'mono', `F${f.fold}`),
                make('td', 'mono', `${fmtDay(f.startAt).slice(5)}~${fmtDay(f.endAt).slice(5)}`),
                make('td', 'mono', `${regimeMap[f.marketRegime] || ''} (${fmtSigned(f.spyReturnPct, '%', 1)}/${fmtSigned(f.qqqReturnPct, '%', 1)})`),
                make('td', 'ql-num mono', f.trades),
                make('td', 'ql-num mono', `${f.winRatePct}%`),
                make('td', `ql-num mono ${f.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(f.netPnlUsdt, ' U')),
                make('td', 'ql-num mono', Number(f.profitFactor).toFixed(2)),
            );
            foldsBody.append(tr);
        }

        renderGroupTable('eql-strategies-body', r.byStrategy, '本次窗口内暂无成交');
        renderGroupTable('eql-symbols-body', r.bySymbol, '本次窗口内暂无成交');
        renderGroupTable('eql-sectors-body', r.bySector, '本次窗口内暂无成交');

        // Trades
        const trBody = el('eql-trades-body');
        trBody.replaceChildren();
        if (!r.trades?.length) {
            const tr = make('tr');
            const td = make('td', 'ql-muted', t('暂无模拟成交记录'));
            td.colSpan = 7;
            tr.append(td);
            trBody.append(tr);
        } else {
            for (const tr of r.trades) {
                const row = make('tr');
                row.append(
                    make('td', 'mono', `${fmtDate(tr.entryTime)} → ${fmtDate(tr.exitTime)}`),
                    make('td', 'mono', tr.symbol),
                    make('td', '', `${t(STRAT_LABELS[tr.strategy] || tr.strategy)} · ${tr.executionStyle === 'gtx' ? 'GTX' : t('市价')}`),
                    make('td', tr.side === 'long' ? 'ql-pos' : 'ql-neg', tr.side === 'long' ? t('做多') : t('做空')),
                    make('td', 'ql-num mono', `${tr.entryPrice} → ${tr.exitPrice}`),
                    make('td', '', t(EXIT_LABELS[tr.exitReason] || tr.exitReason)),
                    make('td', `ql-num mono ${tr.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, `${fmtSigned(tr.netPnlUsdt, ' U')} (${fmtSigned(tr.rMultiple, 'R')})`),
                );
                trBody.append(row);
            }
        }

        renderDiagnosis();
        setBusy(false);
        updateStepIndicator();
    }

    async function loadHistory() {
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest/runs?limit=50');
            historyRuns = data.runs || [];
            renderHistory();
        } catch {
            // ignore before auth
        }
    }

    async function loadRunById(id, asBaseline = false) {
        if (busy) return;
        setBusy(true);
        try {
            const data = await api(`/api/tokenized-stock-contracts/backtest/runs/${encodeURIComponent(id)}`);
            if (asBaseline) {
                baselineResult = data.result;
                renderCompare();
                renderHistory();
                updateStepIndicator();
                setStatus(`${t('已将历史记录设为 A/B 对比基准')}（${data.result.params.label || id.slice(-6)}）。`, 'ok');
            } else {
                currentResult = data.result;
                currentDiagnosis = data.aiDiagnosis || null;
                currentAppliedAt = data.appliedAt || null;
                writeForm(data.result.params);
                renderResult();
                renderHistory();
            }
        } catch (err) {
            setStatus(`${t('加载历史记录失败')}：${err.message}`, 'error');
        } finally {
            setBusy(false);
        }
    }

    async function deleteRun(id, e) {
        e?.stopPropagation?.();
        if (busy) return;
        setBusy(true);
        try {
            await api(`/api/tokenized-stock-contracts/backtest/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });
            if (currentResult?.id === id) {
                currentResult = null;
                currentDiagnosis = null;
                currentAppliedAt = null;
                if (el('eql-result-section')) el('eql-result-section').hidden = true;
            }
            if (baselineResult?.id === id) baselineResult = null;
            await loadHistory();
        } catch (err) {
            setStatus(`${t('删除失败')}：${err.message}`, 'error');
        } finally {
            setBusy(false);
        }
    }

    async function handlePruneRuns() {
        if (busy) return;
        setBusy(true);
        try {
            const data = await api('/api/tokenized-stock-contracts/backtest/runs/prune', {
                method: 'POST',
                body: JSON.stringify({ keep: 20 }),
            });
            await loadHistory();
            setStatus(`${t('已清理旧回测记录')}（${data.deletedCount || 0} ${t('条')}，${t('已应用记录保留')}）。`, 'ok');
        } catch (err) {
            setStatus(`${t('清理失败')}：${err.message}`, 'error');
        } finally {
            setBusy(false);
        }
    }

    function renderHistory() {
        const list = el('eql-history-list');
        const pager = el('eql-history-pager');
        if (!list) return;
        list.replaceChildren();
        const filtered = historyRuns.filter((r) => {
            if (historyFilterStrategy === 'all') return true;
            if (historyFilterStrategy === 'gtx') return r.executionStyle === 'gtx';
            return (r.strategies || []).includes(historyFilterStrategy);
        });
        if (!filtered.length) {
            list.append(make('p', 'ql-muted', t('暂无美股历史回测记录。')));
            if (pager) pager.hidden = true;
            return;
        }
        const totalPages = Math.max(1, Math.ceil(filtered.length / HISTORY_PAGE_SIZE));
        historyPage = Math.min(historyPage, totalPages);
        const pageItems = filtered.slice((historyPage - 1) * HISTORY_PAGE_SIZE, historyPage * HISTORY_PAGE_SIZE);

        for (const run of pageItems) {
            const item = make('div', `ql-history-item${currentResult?.id === run.id ? ' is-current' : ''}`);
            item.addEventListener('click', () => loadRunById(run.id, false));
            const left = make('div', 'ql-history-main');
            const titleLine = make('div', 'ql-title-wrap');
            titleLine.append(make('strong', '', run.label || `${run.params.days}d · ${(run.strategies || []).map((s) => t(STRAT_LABELS[s] || s)).join('+')}`));
            if (run.appliedAt) {
                const b = make('span', 'ql-badge', t('已应用'));
                b.dataset.tone = 'ok';
                titleLine.append(b);
            }
            if (baselineResult?.id === run.id) {
                const b = make('span', 'ql-badge', t('A/B 基准'));
                b.dataset.tone = 'warn';
                titleLine.append(b);
            }
            left.append(titleLine, make('small', 'ql-muted', `${fmtDate(run.createdAt)} · ${summarizeParams(run.params)}`));

            const right = make('div', 'ql-history-metrics');
            const s = run.summary || {};
            right.append(
                make('span', `mono ${s.netPnlUsdt >= 0 ? 'ql-pos' : 'ql-neg'}`, fmtSigned(s.netPnlUsdt, ' U')),
                make('span', 'mono ql-muted', `PF ${Number(s.profitFactor || 0).toFixed(2)}`),
                make('span', 'mono ql-muted', `${s.totalTrades || 0}${t('笔')}`),
            );
            const baseBtn = make('button', 'cyber-btn ql-mini-btn', t('设为基准'));
            baseBtn.type = 'button';
            baseBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                loadRunById(run.id, true);
            });
            const delBtn = make('button', 'cyber-btn ql-mini-btn', t('删除'));
            delBtn.type = 'button';
            delBtn.addEventListener('click', (e) => deleteRun(run.id, e));
            right.append(baseBtn, delBtn);

            item.append(left, right);
            list.append(item);
        }

        if (pager) {
            pager.hidden = totalPages <= 1;
            pager.replaceChildren();
            if (totalPages > 1) {
                const prev = make('button', 'cyber-btn ql-mini-btn', t('上一页'));
                prev.type = 'button'; prev.disabled = historyPage <= 1;
                prev.addEventListener('click', () => { historyPage -= 1; renderHistory(); });
                const next = make('button', 'cyber-btn ql-mini-btn', t('下一页'));
                next.type = 'button'; next.disabled = historyPage >= totalPages;
                next.addEventListener('click', () => { historyPage += 1; renderHistory(); });
                pager.append(prev, make('span', 'ql-muted mono', `${historyPage} / ${totalPages}`), next);
            }
        }
    }

    function activate(opts = {}) {
        if (!initialized) {
            buildShell();
            initialized = true;
        }
        const preserveHandoff = Boolean(window.QuantUI?.LabHandoff?.shouldPreserveDraft?.('us_equity'));
        if (opts.watchlist && !preserveHandoff && !initialWatchlistSynced && !currentResult && el('eql-symbols')) {
            el('eql-symbols').value = opts.watchlist;
            initialWatchlistSynced = true;
        }
        void syncActiveJob();
        void loadHistory();
        void window.QuantUI?.LabHandoff?.presentPendingForLab?.('us_equity');
    }

    document.addEventListener('quant:locale', () => {
        if (!initialized) return;
        const draft = readForm();
        const promptVal = el('eql-prompt')?.value || '';
        buildShell();
        writeForm(draft);
        if (el('eql-prompt')) el('eql-prompt').value = promptVal;
        if (activeJob) renderAsyncJobBar(activeJob);
        if (currentResult) renderResult();
        renderHistory();
    });

    window.usEquityBacktestLab = { activate, loadHistory };
})();
