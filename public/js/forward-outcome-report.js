(() => {
  'use strict';
  const root = document.getElementById('scanner-strict-forward-report');
  if (!root) return;
  const panel = root.closest('details');
  const status = root.querySelector('[data-forward-status]');
  const result = root.querySelector('[data-forward-result]');
  const button = root.querySelector('[data-forward-load]');
  const group = root.querySelector('[data-forward-group]');
  let report = null, requestId = 0, controller;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  const unknownText = () => document.documentElement.lang.startsWith('en') ? 'Unknown' : '未知';
  const number = (value, digits = 0) => typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : unknownText();
  const rate = value => typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : unknownText();
  const percent = value => typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(3)}%` : unknownText();
  const date = value => Number.isFinite(value) ? new Date(value).toLocaleString(document.documentElement.lang, { hour12: false }) : unknownText();
  const labels = { pass: '通过', wait: '等待', block: '拒绝', long: '多', short: '空' };
  const versionLabel=(key,en)=>String(key).replace(/^previous(?= · |$)/,en?'Legacy':'旧版');
  function researchPanel(research, metric) {
    const en = document.documentElement.lang.startsWith('en');
    const t = (zh, english) => en ? english : zh;
    if (!research) return '<p class="sd-note">'+t('研究数据暂不可用','Research data unavailable')+'</p>';
    const { events, samples: s } = research;
    const names = {
      structure_unconfirmed:t('入场结构缺少确认','Entry setup lacks confirmation'),
      opposing_direction_evidence:t('多空方向冲突','Conflicting directions'),
      below_aggregator_min_grade:t('评分未达标','Below grade threshold'),
      insufficient_direction_evidence:t('方向证据不足','Insufficient direction'),
      aggregator_insufficient_signal_layer:t('信号层级不足','Insufficient signal layers'),
      signal_deduplicated:t('重复信号','Duplicate signal'),
      forward_block:t('前瞻评估拦截','Forward evaluation blocked'),
    };
    const total = research.terminal.reduce((sum,r)=>sum+r.n,0);
    const blocked = research.terminal.filter(r=>r.reason_code!=='signal_emitted');
    const unreachable = events.reduce((sum,r)=>sum+r.unreachable,0);
    const emitted = total-blocked.reduce((sum,r)=>sum+r.n,0);
    const reasons = new Map();
    for (const row of blocked) {
      const label = names[row.reason_code] || t('其他原因','Other reasons');
      reasons.set(label,(reasons.get(label)||0)+row.n);
    }
    const grade = events.find(r=>r.reason_code==='below_aggregator_min_grade');
    const limit = grade && grade.low===grade.high && grade.minimum===grade.maximum && grade.high<grade.minimum
      ? t(`未达标组最高可得 ${grade.high} 分，门槛为 ${grade.minimum} 分。`,`Below-grade group ceiling ${grade.high}, required score ${grade.minimum}.`)
      : unreachable ? t('评分上限已计入市值系数。上限低于门槛的候选也可能先因方向冲突被拦截。','The ceiling includes the market cap adjustment. A candidate below the ceiling requirement may be rejected earlier for conflicting directions.') : '';
    const titles = { structure_unconfirmed:names.structure_unconfirmed, emitted:t('已发信号','Sent signals'), B:t('拦截 · B 级','Rejected · B'), C:t('拦截 · C 级','Rejected · C'),
      unscaled:t('去市值折扣后分数达标','Meets score without cap discount'), v2:t('按 V2 确定方向','Direction resolved by V2') };
    const a = research.scenario;
    const pct = x => Number.isFinite(x) ? percent(x) : '—';
    const assumptions = a ? t(
      `每笔 ${a.notionalUsdt} USDT，单边手续费 / 滑点 ${a.feeBpsPerSide} / ${a.slippageBpsPerSide} bp，价差 ${a.spreadBps} bp，资金费 ${a.fundingCostBps ?? '—'} bp，模型费 ${a.modelCostUsdt ?? '—'} USDT。`,
      `${a.notionalUsdt} USDT per trade, fee / slippage per side ${a.feeBpsPerSide} / ${a.slippageBpsPerSide} bp, spread ${a.spreadBps} bp, funding ${a.fundingCostBps ?? '—'} bp, model ${a.modelCostUsdt ?? '—'} USDT.`)
      : t('无有效成本假设，暂不计算净收益。','Net returns need valid cost assumptions.');
    const cell = (label,value) => `<span><small>${label}</small><b>${value}</b></span>`;
    return `<section class="sd-research" translate="no">
      <h3>${t('候选筛选结果','Candidate screening')}</h3>
      <div class="sd-metrics">
        ${metric(t('聚合记录','Decisions'),total)}
        ${metric(t('发出信号','Signals sent'),emitted)}
        ${metric(t('评分上限低于门槛','Ceiling below threshold'),unreachable)}
        ${metric(t('拦截后采样','Rejected samples'),s.total)}
      </div>
      <div class="sd-columns"><div>
        <h3>${t('未发出原因','Why signals were held')}</h3>
        ${Array.from(reasons,([name,n])=>`<div class="sd-reason"><span>${escape(name)}</span><b>${n}</b><progress max="${total}" value="${n}" aria-label="${escape(name)}"></progress></div>`).join('') || '—'}
        ${grade && grade.reachable != null ? `<p class="sd-limit">${t('最低评级拦截中，理论不可达 / 可达但未通过 / 缺少证据','Grade rejections, unreachable / reachable but rejected / unknown')} · ${grade.unreachable} / ${grade.reachable} / ${grade.n-grade.unreachable-grade.reachable}</p>` : ''}
        ${limit ? `<p class="sd-limit">${escape(limit)}</p>` : ''}
      </div><div>
        <h3>${t('拦截后表现 · 30 分钟','After rejection · 30 min')}</h3>
        <div><span>${t('已结算 / 等待 / 不可用','Settled / Pending / Unavailable')}</span><b>${s.settled} / ${s.pending} / ${s.total-s.pending-s.settled}</b></div>
        <div><span>${t('方向不明确（含双向模拟）','Unclear direction (incl. paired trials)')}</span><b>${s.ambiguous}</b></div>
        <div><span>${t('方向明确且已结算','Settled with clear direction')}</span><b>${s.measured}</b></div>
        <div><span>${t('明确方向平均收益（费前）','Mean gross directional return')}</span><b>${s.measured ? percent(s.meanReturn) : '—'}</b></div>
        <p class="sd-note">${t('按冷却间隔抽样，方向冲突或不明的样本单独计数。研究结果不触发交易，也不计入下方命中率。','Cooldown sampling separates conflicting or unclear directions. Research never triggers trades or affects the hit rate below.')}</p>
      </div></div>
      ${research.comparison?.length ? `<div class="sd-trials">
        <h3>${t('规则对照 · 30 分钟','Rule comparison · 30 min')}</h3>
        <p class="sd-note">${t('每组按行情源和品种排除重叠窗口。各组可能包含相同样本，不能相加。V2 只看当时选定的方向。','Each group excludes overlapping windows per source and symbol. Groups can overlap. V2 uses only the direction chosen at observation time.')}</p>
        ${research.comparison.map(r=>`<div class="sd-trial"><strong>${escape(titles[r.key] || r.key)}</strong>
          ${cell(t('结算 / 窗口','Settled / windows'),r.settled+' / '+r.windows)}
          ${cell(t('排除重叠','Overlaps excluded'),r.excluded)}
          ${cell(t('方向命中率','Hit rate'),r.settled ? rate(r.hitRate) : '—')}
          ${cell(t('平均费前','Mean gross'),pct(r.gross))}
          ${cell(t('模拟净收益（样本）','Mean net (n)'),r.netSamples ? pct(r.net)+' ('+r.netSamples+')' : '—')}</div>`).join('')}
        <p class="sd-note">${t('按当前假设回算，仅供研究。','Retrospective simulation only. ')}${escape(assumptions)}</p>
      </div>` : ''}
    </section>`;
  }
  function qualityPanel(report,en) {
    const m=report.effective, g=report.entryComparison || report.gradeComparison, scenario=report.retrospective;
    if(!m.observations || !g)return '';
    const t=(zh,english)=>en?english:zh;
    const pct=v=>Number.isFinite(v)?percent(v):'—';
    const ratio=v=>Number.isFinite(v)?rate(v):'—';
    const cell=(title,value)=>`<span><small>${title}</small>${escape(value)}</span>`;
    return `<section class="sd-trials sd-quality" translate="no">
      <h3>${t('有效窗口 · 样本质量','Sample quality · Non-overlapping windows')}</h3>
      ${Number.isFinite(report.raw.indicatorVerified) && report.raw.observations ? `<p>${t('前瞻采集时 ATR 核验率','Verified ATR at capture')} · ${ratio(report.raw.indicatorVerified/report.raw.observations)} (${report.raw.indicatorVerified} / ${report.raw.observations}) · ${t('全部候选，含未到期','All candidates including pending')}</p>` : ''}
      ${(report.groups.scoringVersion||[]).map(({key,raw,effective})=>{
        const reasons=raw.indicatorReasons||{};
        const missing=reasons.missing_indicators||0, waiting=reasons.awaiting_closed_snapshot||0;
        const other=Math.max(0,raw.observations-raw.indicatorVerified-missing-waiting);
        return `<div class="sd-trial" data-scoring-version><strong>${escape(versionLabel(key,en))}</strong>
          ${cell(t('已核验 ATR','Verified ATR'),raw.indicatorVerified+' / '+raw.observations)}
          ${cell(t('有效窗口','Effective windows'),effective.observations)}
          ${cell(t('缺少指标','Missing indicators'),missing)}
          ${cell(t('等待收盘快照','Awaiting snapshot'),waiting)}
          ${cell(t('其他未核验','Other unverified'),other)}</div>`;
      }).join('')}
      <p>${t('含首分钟的平均最大有利 / 不利波动','Mean favorable / adverse excursion including opening trades')} · ${m.mfeAvailable} / ${m.resolved} · ${pct(m.meanMfePct)} / ${pct(m.meanMaePct)}</p>
      <p>${t('采集时估算成本覆盖率（非实付）','Estimated cost coverage at capture (not actual fees)')} · ${ratio(m.costCoverage)} (${m.simulatedNetSamples} / ${m.resolved})</p>
      ${scenario?.samples ? `<p class="sd-note">${t('按当前成本回算','Current-cost scenario')} · ${escape(scenario.assumption)} · ${pct(scenario.meanNetPct)} (n=${scenario.samples}) · ${t('仅供研究，不计入正式净收益','Research only, excluded from formal net returns')}</p>` : ''}
      ${report.entryComparison ? `<p>${g.version==='G2'?t('下方仅比较 G2 评级','G2 grades only below'):t('下方仅比较 G1 评级','G1 grades only below')} · ${t('有效窗口','Windows')} ${escape(g.observations)} · ${t('追价限制仅观察','Extension blocks')} ${escape(g.blocked)}</p>` : ''}
      ${g.version==='previous' ? `<p>${t('下方仅比较旧版评级','Legacy grades only below')}</p>` : ''}
      ${g.grades.map(a=>`<div class="sd-trial"><strong>${escape(a.grade)} · n=${a.n}</strong>
        ${cell(t('方向命中率','Hit rate'),ratio(a.hit))}
        ${cell(t('平均费前','Mean gross'),pct(a.gross))}
        ${cell(t('模拟净收益','Mean net'),pct(a.net)+' (n='+a.netSamples+')')}
        ${cell(t('同组样本','Matched'),a.matched)}
        ${cell(t('最多样本','Top symbol'),a.topSymbol ? a.topSymbol+' × '+a.topCount : '—')}</div>`).join('')}
      <p class="sd-note">${t('按行情来源、标的、方向、周期和市场状态匹配，各组等权。','Equal weights across matching source, symbol, direction, horizon and regime.')}
        ${g.sharedStrata && Number.isFinite(g.matchedHitGap) && Number.isFinite(g.matchedGrossGapPct) ? t('共同组数','Shared groups')+' '+g.sharedStrata+' · S − A · '+t('命中率差','Hit gap')+' '+(100*g.matchedHitGap).toFixed(1)+t(' 个百分点 · ',' pp · ')+t('费前收益差','Gross gap')+' '+g.matchedGrossGapPct.toFixed(3)+t(' 个百分点',' pp') : t('暂无可比组','No shared groups yet')}
        · ${t('描述性统计，不自动调整评级','Descriptive only. Grades stay unchanged.')}</p>
    </section>`;
  }
  function comparisonPanel(f,c,en) {
    const t=(zh,english)=>en?english:zh;
    const cell=(label,v)=>`<span><small>${label}</small>${escape(v)}</span>`;
    const stages={direction:t('方向与结构','Direction and setup'),dependencies:t('依赖条件','Dependencies'),
      scoring:t('评分计算','Scoring'),coverage:t('信号层覆盖','Coverage'),temporal:t('时序','Timing'),
      conflicts:t('冲突','Conflict'),s_veto:t('S 级限制','S veto'),anti_chase:t('防追价','Extension'),
      grade:t('最低评级','Minimum grade'),forward:t('前瞻与成本','Forward and cost'),
      cooldown:t('冷却与去重','Cooldown'),emit:t('信号发布','Emission'),unverified:t('未核验','Unverified')};
    const names={formal:t('正式评级','Current grades'),shadow:t('影子评级','Shadow grades'),
      added:t('仅影子达标','Shadow only'),removed:t('仅正式达标','Current only'),
      both:t('两者均达标','Both qualify'),neither:t('均未达标','Neither qualifies')};
    const qualities={liquid:t('流动性达标','Liquid'),thin:t('流动性偏低','Thin liquidity'),unknown:t('待核验','Unverified')};
    const row=(a,g)=>`<div class="sd-trial"><strong>${escape(names[a.arm])}${g.quality==='all'?'':' · '+escape(qualities[g.quality])}</strong>
      ${cell(t('样本','Samples'),number(g.total))}
      ${cell(t('净收益样本','Priced outcomes'),number(g.netSamples))}
      ${cell(t('净收益为正','Net positive'),number(g.positive))}
      ${cell(t('正收益率','Positive share'),g.netSamples?rate(g.hitRate):'—')}
      ${cell(t('平均模拟净收益','Mean simulated net'),g.netSamples?percent(g.meanNetPct):'—')}</div>`;
    return `<section class="sd-trials sd-grade-compare" translate="no">
      <h3>${t('扫描漏斗 · 30 分钟去重','Scanner funnel · 30 min windows')}</h3>
      ${!f?`<p>${t('漏斗暂不可用，请缩短时段','Funnel unavailable. Try a shorter window.')}</p>`:
      `<div class="sd-trial"><strong>${t('独立候选','Independent candidates')} · ${number(f.observations)}</strong>
        ${cell(t('原始记录','Raw rows'),f.raw)}
        ${cell(t('重复记录','Duplicate rows'),f.duplicates)}
        ${cell(t('窗口内重复','Within window'),f.repeats)}
        ${cell(t('信息不全','Missing data'),f.invalid)}
        ${cell(t('首条即发布','First seen and emitted'),f.emitted)}</div>
      <p class="sd-note">${t('同来源、同标的只跟踪窗口内首条候选。含后续触发时，实际发布信号','First candidate per source and symbol. Signals emitted including later triggers')} · ${number(f.signals)}</p>
      <details><summary>${t('各阶段损耗','Losses by stage')}</summary>
        ${f.steps.filter(s=>s.lost).map(s=>`<div class="sd-trial"><strong>${escape(stages[s.stage] || s.stage)}</strong>
        ${cell(t('阶段前','Before'),s.entered)}${cell(t('流失','Lost'),s.lost)}
        ${cell(t('剩余','Left'),s.remaining)}${cell(t('阶段损耗','Loss share'),rate(s.lost/s.entered))}
        ${cell(t('累计保留','Retained'),rate(s.remaining/f.observations))}</div>`).join('')||t('暂无损耗','No losses')}</details>`}
      <h3>${t('正式与影子评级对照','Current vs shadow grades')}</h3>
      ${!c?.compared?`<p class="sd-note">${!c?t('对照数据暂不可用','Comparison unavailable'):t('等待首个同期样本，旧版仅拦截样本不参与对照','Waiting for paired observations. Earlier rejection-only samples are excluded.')}</p>`:
      `<p>${t('同期样本','Paired')} ${c.compared} · ${t('待结算','Pending')} ${c.pending} · ${t('异常','Invalid')} ${c.invalid} · ${t('旧样本已排除','Legacy excluded')} ${c.legacy}</p>
       ${c.arms.slice(0,4).map(a=>row(a,a.groups[0])).join('')}
       <details><summary>${t('按流动性查看','By liquidity')}</summary>
       ${c.arms.flatMap(a=>a.groups.slice(1).filter(g=>g.total).map(g=>row(a,g))).join('')}</details>
       <p class="sd-note">${t('两组使用相同候选、最低评级及 ATR 限制，可能重叠。按冻结成本模拟 30 分钟收益，未模拟后续风控或成交。','Both groups use the same candidates, grade threshold and ATR limit and may overlap. Returns use frozen costs over 30 minutes, before later checks or fills.')}</p>`}
    </section>`;
  }

  function gradePanel(study,en) {
    const t = (zh,english) => en ? english : zh;
    const cell = (name,value) => `<span><small>${name}</small>${escape(value)}</span>`;
    const labels = {liquid:t('流动性达标','Liquid'),thin:t('流动性偏低','Thin liquidity'),unknown:t('待核验','Unverified')};
    const title = t('评分拦截后走势 · 30 分钟','After a grade rejection · 30 min');
    return `<section class="sd-trials sd-grade-shadow" translate="no">
      <h3>${title}</h3>
      ${!study?.observations ? `<p class="sd-note">${study ? t('暂无结构已确认的独立观察','No independent observations with a confirmed setup') : t('评分观察暂不可用','Grade study unavailable')}</p>` :
      `<p>${t('独立观察','Observed')} ${number(study.observations)} · ${t('待结算','Pending')} ${number(study.pending)} · ${t('证据异常','Invalid')} ${number(study.unavailable)}</p>
      ${study.groups.filter(g=>g.total).map(g=>`<div class="sd-trial"><strong>${escape(labels[g.quality])} · ${number(g.total)}</strong>
        ${cell(t('正式 / 影子均分','Live / shadow mean'),number(g.formalMean,1)+' / '+number(g.shadowMean,1))}
        ${cell(t('影子评级达标','Grade met'),number(g.above))}
        ${cell(t('同时通过防追价','Also within ATR limit'),number(g.withinAtr))}
        ${cell(t('已结算 / 有成本','Settled / priced'),g.resolved+' / '+g.netSamples)}
        ${cell(t('全组平均模拟净收益','Group mean simulated net'),g.netSamples ? percent(g.meanNetPct) : '—')}</div>`).join('')}
      <p class="sd-note">${t('影子分只计算独立方向证据，不使用市值系数。流动性按 24 小时成交额、双边深度、价差及 100 USDT 模拟滑点评估。收益包含组内所有成本可核验的样本。仅观察，不触发交易。','Shadow scores use independent directional evidence without a market cap multiplier. Liquidity uses 24h turnover, two-sided depth, spread and estimated slippage for 100 USDT. Returns cover all priced samples in each group. Observation only.')}</p>`}
    </section>`;
  }

  function costPanel(study,en) {
    const t = (zh,english) => en ? english : zh;
    const title = t('入场空间与策略净收益','Entry room and simulated returns');
    const cell = (name,value) => `<span><small>${name}</small>${escape(value)}</span>`;
    const names = {trend:t('趋势延续','Trend continuation'),breakout:t('突破','Breakout'),reversal:t('反转','Reversal')};
    const regimes = {trend_up:t('上涨','Uptrend'),trend_down:t('下跌','Downtrend'),range:t('震荡','Range'),
      high_volatility:t('高波动','High volatility'),low_liquidity:t('流动性低','Low liquidity'),
      breakout:t('突破','Breakout'),fake_breakout_risk:t('假突破风险','False breakout risk')};
    const atr = v => Number.isFinite(v) ? number(v,2)+' ATR' : '—';
    const pct = v => Number.isFinite(v) ? percent(v) : '—';
    return `<section class="sd-trials sd-cost" translate="no">
      <h3>${title}</h3>
      ${!study?.observations ? `<p class="sd-note">${t('本时段暂无启用成本检查的新样本','No new observations with cost checks in this window')}</p>` :
      `<div class="sd-trial"><strong>${t('独立观察','Observations')} · ${number(study.observations)}</strong>
        ${cell(t('平均预期空间','Mean room'),atr(study.averageGrossAtr))}
        ${cell(t('平均成本','Mean cost'),atr(study.averageCostAtr))}
        ${cell(t('平均净空间','Mean net room'),atr(study.averageNetAtr))}
        ${cell(t('未覆盖成本','Below cost'),number(study.uncovered))}
        ${cell(t('无法核验','Unverified'),number(study.unverified))}</div>
      ${study.groups.map(g=>`<div class="sd-trial"><strong>${escape(names[g.family] || g.family)} · ${escape(g.grade)} · ${regimes[g.regime] || t('不明','Unclear')}<br><small>${escape(String(g.source || '').split(':').slice(0,2).join(' · '))} · ${escape(g.horizon)} min</small></strong>
        ${cell(t('已结算 / 观察','Settled / observed'),g.resolved+' / '+g.observations)}
        ${cell(t('净收益样本','Net samples'),number(g.netSamples))}
        ${cell(t('净收益为正','Net positive'),g.netSamples ? rate(g.netHitRate) : '—')}
        ${cell(t('平均净收益','Mean net'),pct(g.meanNetPct))}
        ${cell(t('通过组均值（样本）','Passed mean (n)'),pct(g.passMeanNetPct)+' ('+g.passSamples+')')}</div>`).join('')}
      <p class="sd-note">${t('净收益按观察时冻结的成本模拟，包含等待和拦截样本。通过组仅统计前瞻放行的样本，均非实际成交。','Simulated returns use frozen costs and include waits and blocks. The passed subset includes only forward approvals. Neither measures actual fills.')}</p>`}
    </section>`;
  }

  function conflictPanel(study,en) {
    const t = (zh,english) => en ? english : zh;
    const title = t('RSI 拦截后走势 · 30 分钟','After an RSI veto · 30 min');
    const cell = (name,value) => `<span><small>${name}</small>${escape(value)}</span>`;
    const names = {trend:t('趋势延续','Trend continuation'),breakout:t('突破','Breakout'),reversal:t('反转','Reversal')};
    const ratio = (n,d) => d ? rate(n/d)+' ('+n+'/'+d+')' : '—';
    return `<section class="sd-trials sd-conflicts" translate="no">
      <h3>${title}</h3>
      ${!study || !study.observations ? `<p class="sd-note">${study ? t('本时段暂无独立观察','No independent observations in this window') : t('观察数据暂不可用','Observation data unavailable')}</p>` :
      `<p>${t('独立观察','Observed')} ${number(study.observations)} · ${t('缺少结构确认','Unconfirmed')} ${number(study.unconfirmed)} · ${t('待结算','Pending')} ${number(study.pending)} · ${t('无法核验','Unverified')} ${number(study.unavailable)}</p>
      ${study.groups.map(g=>`<div class="sd-trial"><strong>${escape(names[g.family])}</strong>
        ${cell(t('结构确认','Confirmed'),number(g.total))}
        ${cell(t('已结算','Settled'),number(g.resolved))}
        ${cell(t('方向正确','Direction hit'),ratio(g.positive,g.resolved))}
        ${cell(t('扣费后为正','Net positive'),ratio(g.netPositive,g.netSamples))}
        ${cell(t('平均模拟净收益','Mean simulated net'),Number.isFinite(g.meanNetPct)?percent(g.meanNetPct):'—')}</div>`).join('')}
      <p class="sd-note">${t('只跟踪与 RSI 冲突的结构方向。扣费后为正的比例用于估计可能错过的机会，仅统计成本可核验的样本，不代表实际成交。','Tracks the setup direction opposed by RSI. Net positive estimates missed opportunities using samples with verified costs. These are simulations, not fills.')}</p>`}
    </section>`;
  }
  function render() {
    if (!report) return;
    const en = document.documentElement.lang.startsWith('en');
    const raw = report.raw, effective = report.effective;
    const rows = report.groups[group.value] || [];
    const reasons = Object.entries(raw.reasons || {}).map(([key, count]) => `<li>${escape(key)}：${number(count)}</li>`).join('');
    const missing = {cost_model_unconfigured:en?'No model at capture':'采集时未配置成本',cost_model_invalid:en?'Invalid cost model':'成本配置无效'};
    const costReasons = Object.entries(raw.costReasons || {}).map(([key, count]) => `<li translate="no">${escape(missing[key] || key)} · ${number(count)}</li>`).join('');
    const costModels = (report.costModels || []).map(model => {
      const a = model.assumptions;
      return `<li>${escape(a.assumption)}（${escape(model.identity.slice(0, 12))}）：名义金额 ${number(a.notionalUsdt, 2)} USDT；单边手续费 ${number(a.feeBpsPerSide, 2)} bps；单边滑点 ${number(a.slippageBpsPerSide, 2)} bps；价差 ${number(a.spreadBps, 2)} bps；资金费成本 ${number(a.fundingCostBps, 2)} bps；模型成本 ${number(a.modelCostUsdt, 4)} USDT。</li>`;
    }).join('');
    const metric = (label, value) => `<div><span>${label}</span><strong>${escape(value)}</strong></div>`;
    const expanded = result.querySelector('.sd-method')?.open;
    const grouped = result.querySelector('.sd-groups')?.open;
    result.innerHTML = `
      ${Number.isFinite(report.window.to) ? `<p class="sd-note" data-forward-cutoff translate="no">${en ? 'Window ends at' : '窗口截至'} ${escape(date(report.window.to))} · ${en ? 'Refresh for the latest data' : '点击刷新报告获取最新数据'}</p>` : ''}
      ${researchPanel(report.research, metric)}
      <h3 translate="no">${document.documentElement.lang.startsWith('en') ? 'Formal forward evaluation' : '正式前瞻评估'}</h3>
      <div class="sd-metrics">
        ${metric('有效窗口数', number(effective.observations))}
        ${metric('已结算窗口', number(effective.resolved))}
        ${metric('方向命中率', effective.resolved ? rate(effective.directionHitRate) : '—')}
        ${metric('模拟净收益', effective.simulatedNetSamples ? percent(effective.simulatedNetReturnPct) : '—')}
      </div>
      ${effective.fullBarSamples ? `<p class="sd-note" translate="no">${en ? 'Mean favorable / adverse excursion · complete minutes only, excluding any partial first minute' : '平均最大有利 / 不利波动 · 仅完整分钟，不含首分钟残段'} (${effective.fullBarSamples}) · ${percent(effective.fullBarMfePct)} / ${percent(effective.fullBarMaePct)}</p>` : ''}
      ${qualityPanel(report,en)}
      ${comparisonPanel(report.funnel,report.gradeStudy?.comparison,en)}
      ${gradePanel(report.gradeStudy,en)}
      ${costPanel(report.strategyPerformance,en)}
      ${conflictPanel(report.conflicts,en)}
      ${!effective.resolved ? '<p class="sd-empty">暂无已结算的有效样本。</p>' : ''}
      <p class="sd-note">${Number.isFinite(effective.actualTradeNetReturnPct) ? '实盘净收益' : '无法核验实盘收益'}${Number.isFinite(effective.actualTradeNetReturnPct) ? ' ' + percent(effective.actualTradeNetReturnPct) : ''}</p>
      <p>候选窗口：${escape(date(report.window.from))} — ${escape(date(report.window.to))}（不含结束时刻）<br>结果读取截止：${escape(date(report.window.asOf))}</p>
      <details class="sd-method" ${expanded ? "open" : ""}><summary>样本覆盖与成本口径</summary>
      <p>前瞻观察 ${number(raw.observations)} 条 · 有效窗口 ${number(effective.observations)} 个 · 排除重叠 ${number(report.overlapExcluded)} 条</p>
      <p>原始观察：已结算 ${number(raw.resolved)} · 未到期 ${number(raw.notDue)} · 待结算 ${number(raw.pending)} · 未核验 ${number(raw.unverified)} · 非法证据 ${number(raw.invalid)}</p>
      <p>有效窗口到期 ${number(effective.due)} 个 · 已结算 ${number(effective.resolved)} 个 · 到期缺失率 ${rate(effective.dueMissingRate)} · 方向命中率 ${rate(effective.directionHitRate)}</p>
      <p>有效窗口平均方向收益（扣费前）：${percent(effective.meanDirectionReturnPct)} · Brier（越低越好）：${number(effective.brier, 4)} · 50% 基线：${number(effective.brierConstantHalf, 4)} · 有评分样本 ${number(effective.scoredPredictions)}</p>
      <p>登记单元保留率：${rate(report.captureRetentionRate)} · 模拟净收益：${percent(effective.simulatedNetReturnPct)} · 实盘净收益：${number(effective.actualTradeNetReturnPct, 3)}</p>
      <p>模拟净收益成本齐备样本 ${number(effective.simulatedNetSamples)} 条；成本不完整 ${number(effective.simulatedCostMissingSamples)} 条。固定名义金额情景不验证成交、盘口容量或数量精度，不能当作实盘收益。</p>
      <p>已登记尝试 ${number(report.capture?.registeredAttempts)} 次：首次保存 ${number(report.capture?.insertedAttempts)} · 重复 ${number(report.capture?.duplicateAttempts)} · 失败 ${number(report.capture?.failedAttempts)} · 未完成 ${number(report.capture?.unfinishedAttempts)}。登记单元 ${number(report.capture?.registeredUnits)} 个，仍保留 ${number(report.capture?.retainedUnits)} 个。未登记尝试：未知。</p>
      <p class="text-dim">登记启用：${escape(date(report.capture?.recordingStartedAt))}${report.capture?.windowPredatesLedger ? '；本窗口含启用前历史，不能据此核算整个窗口的采集完整率。' : ''}</p>
      ${raw.observations === 0 ? '<p>该窗口没有前瞻观察记录。</p>' : ''}
      </details>
      <details class="sd-groups" ${grouped ? 'open' : ''}><summary>分组统计</summary>
      <div style="overflow-x:auto; max-width:100%;" tabindex="0" aria-label="分组统计表，可横向滚动"><table class="cyber-table"><thead><tr><th>分组</th><th>原始数</th><th>有效窗口</th><th>到期</th><th>结算</th><th>缺失率</th><th>方向命中率</th><th>扣费前收益%</th><th>模拟净收益%（样本）</th><th>MFE%（可用数）</th><th>MAE%（可用数）</th></tr></thead><tbody>${rows.map(row => {
        const m = row.effective;
        return `<tr><td>${escape(Object.hasOwn(labels, row.key) ? labels[row.key] : ['grade','scoringVersion'].includes(group.value) ? versionLabel(row.key,en) : row.key)}</td><td>${number(row.raw.observations)}</td><td>${number(m.observations)}</td><td>${number(m.due)}</td><td>${number(m.resolved)}</td><td>${rate(m.dueMissingRate)}</td><td>${rate(m.directionHitRate)}</td><td>${number(m.meanDirectionReturnPct, 3)}</td><td>${number(m.simulatedNetReturnPct, 3)}（${number(m.simulatedNetSamples)}）</td><td>${number(m.meanMfePct, 3)}（${number(m.mfeAvailable)}）</td><td>${number(m.meanMaePct, 3)}（${number(m.maeAvailable)}）</td></tr>`;
      }).join('')}</tbody></table></div></details>
      ${reasons ? `<details><summary>缺失与核验原因</summary><ul>${reasons}</ul></details>` : ''}
      ${raw.costEvidence ? `<p class="sd-note" translate="no">${en?'Settled costs, unconfigured / estimated / incomplete or invalid':'已结算样本成本，未配置 / 估算 / 缺失或无效'} · ${number(raw.costEvidence.unconfigured)} / ${number(raw.costEvidence.estimated)} / ${number(raw.costEvidence.incompleteOrInvalid)} · ${en?'Actual fees unavailable':'未关联实际成交费用'}</p>` : ''}
      ${costModels || costReasons ? `<details><summary>成本假设与缺失</summary><ul>${costModels}${costReasons}</ul></details>` : ''}
      <details><summary>核验范围与限制</summary>
      <p class="text-dim">库中最早记录：${escape(date(report.coverage?.earliestStoredAt))}；最新记录：${escape(date(report.coverage?.latestStoredAt))}。完整读取不证明历史未清理。登记单元保留率不覆盖登记失败或进程中断；重复尝试可能对应窗口外的首次观察。成本和实单归属不足时显示未知，不自动调整阈值。</p>
      <p class="text-dim">有效窗口从报告前置区间开始选取；改变窗口可能改变选择。此报告读取当前结果，不重建过去时点状态。</p></details>`;
    result.hidden = false;
  }
  group.addEventListener('change', () => {
    render();
    const groups = result.querySelector('.sd-groups');
    if (groups) groups.open = true;
  });
  document.addEventListener('quant:locale', render);
  const reload = async (manual = false) => {
    if (root.closest('details:not([open])')) return;
    const current = ++requestId;
    controller?.abort(); controller = new AbortController();
    report = null; result.innerHTML = ''; result.hidden = true;
    root.setAttribute('aria-busy', 'true'); status.textContent = '正在读取并核验报告…';
    const hours = Number(root.querySelector('[data-forward-window]').value);
    const end = Math.floor(Date.now() / 30000) * 30000;
    const params = hours === 24 && !manual ? new URLSearchParams({ preset: '24h' })
      : new URLSearchParams({ from: new Date(end - hours * 3600000).toISOString(), to: new Date(end).toISOString() });
    try {
      const token = sessionStorage.getItem('auth_token');
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const response = await fetch(`/api/scanner/forward-outcome-report?${params}`, { signal: controller.signal, headers, cache: 'no-store' });
      const data = await response.json();
      if (current !== requestId) return;
      if (!response.ok || !data.success) {
        const friendly = response.status === 413 ? '窗口数据超过在线核验上限，请缩短窗口；本次未返回部分统计。'
          : data.message === 'forward_report_busy' ? '报告正在核验，请稍后重新加载。'
          : response.status === 401 || response.status === 403 ? '请登录后重新加载报告。' : `报告读取失败：${data.message || response.status}`;
        throw new Error(friendly);
      }
      if (!data.report?.completeStoredWindow || !data.report.raw || !data.report.effective || !data.report.groups || !data.report.window) throw new Error('报告数据不完整，请重试。');
      report = data.report; render(); status.textContent = '';
    } catch (error) {
      if (current !== requestId) return;
      report = null; result.innerHTML = ''; result.hidden = true;
      status.textContent = error.name === 'AbortError' ? '请求已取消。' : error.message;
    } finally { if (current === requestId) root.removeAttribute('aria-busy'); }
  };
  button.addEventListener('click', () => reload(true));
  root.querySelector('[data-forward-window]').addEventListener('change', () => reload());
  panel?.addEventListener('toggle', () => {
    if (panel.open) return reload();
    requestId++;
    controller?.abort();
    report = null;
    result.replaceChildren();
    result.hidden = true;
    status.textContent = '';
    root.removeAttribute('aria-busy');
  });
})();
