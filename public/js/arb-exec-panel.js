/**
 * Isolated Cross-Exchange Arbitrage Execution & Operator Takeover Panel (M2.2b — #tab-arb-exec).
 *
 * Follows existing Quant.AI config-tab design patterns (.config-field-section, .cfg-grid, .cfg-item,
 * .cyber-table, .qs-badge, QuantUI.Modal.confirm with verbatim Chinese phrases, QuantUI.ActionGuard).
 *
 * Security Invariants:
 * - Zero plaintext API keys ever displayed or persisted in browser storage.
 * - Step-up admin password is collected ephemerally in-memory only when issuing a 60s single-action token.
 * - Never exposes a browser toggle to enable `live` execution mode (server deployment manifest only).
 */
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const t = (key, params) => (window.QuantI18n ? window.QuantI18n.t(key, params) : key);
    const esc = (v) => (window.QuantUI?.escapeHtml ? window.QuantUI.escapeHtml(v) : String(v ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

    const MODE_META = {
        off: { text: '已关闭（安全默认）', tone: 'warn' },
        paper: { text: '纯纸面模式', tone: 'ok' },
        testnet: { text: '隔离模拟盘 (Testnet)', tone: 'ok' },
        live: { text: '隔离实盘（独立清单授权）', tone: 'error' },
    };

    const ADMISSION_META = {
        ADMITTED: { text: '已核验准入', tone: 'ok' },
        UNVERIFIED: { text: '未通过核验', tone: 'error' },
        RESTRICTED_NO_NEW_RISK: { text: '受限（禁增险）', tone: 'warn' },
        HALTED: { text: '已熔断', tone: 'error' },
    };

    const POS_STATUS_META = {
        RESERVED: { text: '已预留额度', tone: 'warn' },
        OPENING: { text: '开仓外发中', tone: 'warn' },
        RECONCILING_UNKNOWN: { text: '未知结果核验中', tone: 'error' },
        CANCELLED_VERIFIED: { text: '已证实零成交撤单', tone: 'ok' },
        IMBALANCED: { text: '双腿失衡待减险', tone: 'error' },
        HEDGED_ACTIVE: { text: '对冲持仓中', tone: 'ok' },
        REDUCING: { text: '超额减险中', tone: 'warn' },
        CLOSING: { text: '全额平仓中', tone: 'warn' },
        FLAT_PENDING_ACCOUNTING: { text: '仓位归零待核账', tone: 'warn' },
        CLOSED_RECONCILED: { text: '账实核清结案', tone: 'ok' },
    };

    const ACC_STATUS_META = {
        NOT_STARTED: { text: '未开始', tone: 'warn' },
        ACTIVE: { text: '计账中', tone: 'ok' },
        PENDING_LATE_FILLS: { text: '等待迟到账单', tone: 'warn' },
        CONFLICT_REVIEW_REQUIRED: { text: '账单冲突待复核', tone: 'error' },
        RECONCILED: { text: '账实完整', tone: 'ok' },
    };

    const PHRASES = {
        open: '确认隔离套利开仓',
        reduce: '确认套利超额减险',
        close: '确认套利全额平仓',
        halt: '确认冻结套利新增风险',
        recovery_confirm: '确认完成核账并解除熔断',
        binding_save: '确认保存隔离账户绑定',
        conflict_resolve: '确认人工复核账单冲突',
        auto_kill: '确认紧急冻结自动套利策略',
        auto_config: '确认更新自动套利策略规则',
        auto_principal_issue: '确认签发自动套利独立主体',
        auto_principal_revoke: '确认吊销自动套利独立主体',
        auto_recovery_monitor: '确认仅恢复自动套利只读监控',
        auto_recovery_manual_derisk: '确认开启人工减险通道授权',
        auto_recovery_new_risk: '确认重新开放自动套利新增风险',
    };

    const AUTO_MODE_META = {
        off: { text: '已关闭 (OFF)', tone: 'warn' },
        shadow: { text: '影子模拟 (Shadow)', tone: 'ok' },
        active: { text: '自动执行 (Active)', tone: 'error' },
    };

    const EXIT_TIER_META = {
        tier1_untrusted_state: { text: '一级不可信冻结', tone: 'error' },
        tier2_emergency_derisk: { text: '二级紧急减险', tone: 'error' },
        tier3_routine_exit: { text: '三级常规离场', tone: 'warn' },
        tier4_wait_or_rotate: { text: '四级等待或换仓', tone: 'ok' },
    };

    const DECISION_KIND_MAP = {
        entry_evaluation: '入口准入评估',
        exit_arbitration: '离场仲裁',
        governance_kill: '策略冻结',
        governance_recovery_auth: '恢复授权',
        governance_config: '配置更新',
        governance_principal_issue: '主体签发',
        governance_principal_revoke: '主体吊销',
    };

    const DECISION_OUTCOME_MAP = {
        shadow_admitted: '影子模拟通过（未发单）',
        dispatched_open: '已下发自动开仓',
        dispatch_failed: '操作失败',
        rejected: '已拒绝准入',
        frozen: '已冻结自动增险',
        config_updated: '已更新策略配置',
        principal_issued: '已签发自动主体',
        principal_revoked: '已吊销自动主体',
        freeze_and_reconcile: '冻结并核验',
        emergency_reduce_excess: '紧急超额减险',
        emergency_close_all: '紧急全额平仓',
        escalate_manual_takeover: '升级人工接管',
        routine_close_exit: '常规平仓离场',
        hold_wait_release_before_rotate: '等待旧仓释放后换仓',
        eligible_for_independent_recheck: '可独立复核新候选',
        hold_wait_settlement: '继续持有待结算',
        resume_monitor: '一级：恢复只读监控',
        allow_manual_derisk: '二级：授权人工减险',
        allow_auto_new_risk: '三级：开放自动增险',
    };

    const state = {
        initialized: false,
        loading: false,
        status: null,
        bindings: [],
        positions: [],
        conflicts: [],
        autoStatus: null,
        autoDecisions: [],
        lastRecoveryVerify: null,
        error: '',
    };

    function getAuthHeaders(extra = {}) {
        const token = sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || '';
        return {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...extra,
        };
    }

    function showToast(title, message, type = 'info') {
        if (window.monitor?.showToast) {
            window.monitor.showToast(title, message, type);
        }
    }

    function makeIdempotencyKey(prefix) {
        const rand = (window.crypto && window.crypto.randomUUID)
            ? window.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
            : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
        return `arb_${prefix}_${rand}`;
    }

    function isConfigReadOnly() {
        const panel = $('tab-config');
        return !panel || panel.dataset.configReadonly === '1';
    }

    function parsePositiveLimit(raw) {
        const s = String(raw ?? '').trim();
        if (!s || !/^\d+(?:\.\d+)?$/.test(s)) return null;
        const n = Number(s);
        if (!Number.isFinite(n) || n <= 0) return null;
        return s;
    }

    function runGuarded(key, buttonEl, task) {
        if (window.QuantUI?.ActionGuard?.run) {
            return window.QuantUI.ActionGuard.run({ key, overlay: false, button: buttonEl || null }, task);
        }
        return task();
    }

    function translateReason(raw) {
        const s = String(raw || '');
        if (!s) return '';
        const map = {
            isolated_exec_service_offline_mode_off: '隔离执行进程未启动（默认安全关闭 mode=off）',
            execution_mode_is_off: '执行模式当前为关闭状态',
            paper_mode_disallows_signed_account_binding: '纸面模式禁止绑定真实签名账户',
            testnet_mainnet_mix_forbidden: '禁止混配测试网与主网账户',
            live_requires_mainnet_network: '实盘模式仅允许绑定主网隔离账户',
            main_account_registry_missing_for_live: '实盘模式缺少主账户登记表（无法自证零冲突）',
            binance_live_requires_signed_offline_manifest: 'Binance 实盘须提供离线签名主账户 UID 隔离清单',
            missing_or_weak_key_fingerprint: '缺少或过短的 API Key 脱敏指纹',
            missing_trading_uid: '缺少隔离交易账户 UID',
            missing_margin_domain: '缺少独立保证金抵押域',
            key_fingerprint_collision_with_main: 'API Key 指纹与主交易系统冲突',
            trading_uid_collision_with_main: '交易账户 UID 与主交易系统冲突',
            margin_domain_collision_with_main: '保证金抵押域与主交易系统冲突',
            shared_collateral_pool_with_main_forbidden: '禁止与主账户共享担保抵押池',
            withdraw_permission_must_be_disabled: '必须关闭提币权限',
            internal_transfer_permission_must_be_disabled: '必须关闭内部划转权限',
            futures_trade_permission_missing: '缺少合约交易权限',
            read_only_key_cannot_trade: '只读 API 密钥无法用于隔离套利执行',
            account_proof_expired: '账户身份核验证明已过期（禁止新增风险）',
            account_proof_expired_or_invalid_clock: '账户身份核验证明已过期或时钟异常',
            ws_disconnected: '私有流未连接',
            awaiting_rest_snapshot_verification: '重连后等待 REST 快照互证',
            ws_sequence_gap_requires_rest_reconcile: '检测到私有流序列缺口，须先 REST 对账',
            subscription_unconfirmed: '私有流频道订阅尚未确认',
            ws_heartbeat_stale: '私有流心跳超时',
            stream_not_registered: '隔离账户私有事件流未注册',
            stream_not_connected: '私有流未连接',
            operator_manual_halt: '操作员手动触发紧急熔断',
            default_disabled_on_boot: '默认启动关闭（仅影子观察）',
            operator_auto_kill: '操作员手动冻结自动策略',
            frozen_rule_hash_mismatch: '策略规则冻结指纹校验失败',
            effective_hard_limits_zero: '策略或硬风控有效上限为零',
            same_venue_not_allowed: '多空交易所不可相同',
            venue_not_in_allowlist: '交易所不在策略白名单中',
            contract_delisting_risk_blocked: '合约存在退市下架风险（拦截）',
            contract_not_trading: '合约当前非正常交易状态',
            market_data_stale_or_clock_skew: '行情数据过期或时钟异常',
            data_continuity_below_minimum: '行情连续时长低于策略门槛',
            data_gap_exceeds_limit: '行情数据缺口超过上限',
            private_streams_unhealthy: '隔离账户私有流状态不健康',
            requested_notional_non_positive: '目标名义金额必须为正数',
            long_depth_insufficient: '做多交易所深度不足',
            short_depth_insufficient: '做空交易所深度不足',
            long_spread_too_wide: '做多交易所点差过宽',
            short_spread_too_wide: '做空交易所点差过宽',
            round_trip_fee_exceeds_cap: '双边往返手续费超上限',
            missing_discrete_settlement_schedule: '缺少离散资金费结算日历',
            long_venue_separate_margin_insufficient: '做多交易所独立可用保证金不足',
            short_venue_separate_margin_insufficient: '做空交易所独立可用保证金不足',
            long_venue_margin_usage_cap_exceeded: '做多交易所保证金占用超上限',
            short_venue_margin_usage_cap_exceeded: '做空交易所保证金占用超上限',
            effective_max_active_positions_reached: '活跃套利组合数已达有效上限',
            asset_group_concentration_cap_exceeded: '同资产组集中度敞口超上限',
            effective_daily_loss_cap_reached: '当日累计亏损已达有效止损上限',
            egress_headroom_below_protection_floor: '出口限频余量低于保护底线',
            ai_veto_rejected: 'AI 否决建议拒绝新增风险',
            ai_attempted_loosening_blocked: '拦截 AI 越权放宽或放大仓位尝试',
            account_identity_untrusted: '账户身份证据不可信',
            position_reconciling_unknown: '组合存在未知委托结果待核验',
            private_stream_gap_or_stale: '私有流存在缺口或过期',
            risk_metrics_stale_or_unknown: '风控风险指标过期或不可信',
            adl_or_leg_imbalance: '发生异常减仓或双腿失衡',
            liquidation_or_margin_risk_critical: '触及强平或高危保证金风险',
            daily_loss_cap_exceeded: '触发单日亏损上限',
            exposure_cap_exceeded: '触发组合敞口上限',
            contract_delisting_emergency: '触发合约退市紧急离场',
            auto_derisk_infeasible_escalate: '无法安全自动减险，升级人工接管',
            unrealized_price_loss_breached_funding_mask_forbidden: '未平价差亏损破线（严禁已赚资金费掩盖）',
            basis_divergence_exceeds_threshold: '双腿基差发散超过阈值',
            net_funding_edge_decayed_or_inverted: '预期净资金费边际衰减或倒挂',
            exit_net_pnl_target_reached: '已达到常规离场净收益目标',
            cannot_stack_unverified_rotation_quota: '旧仓未核清释放，严禁滚动叠加换仓额度',
            old_position_reconciled_slot_released: '旧仓已核清且额度已释放',
            healthy_hold_wait_next_settlement: '各层风控正常，继续持有待结算',
            no_active_auto_principal: '无有效独立自动主体（自动降回影子模式）',
            auto_principal_issued: '已签发自动主体',
            auto_principal_revoked: '已吊销自动主体',
            strategy_config_updated: '已更新策略配置',
            rule_version_updated_level_c_reset: '已更新策略配置',
            resume_monitor: '一级：恢复只读监控',
            allow_manual_derisk: '二级：授权人工减险',
            allow_auto_new_risk: '三级：开放自动增险',
            admitted: '策略准入评估通过',
            sizing_candidate_mismatch: '下单对齐参数与候选标的不匹配',
            missing_automated_principal: '缺少自动执行独立主体凭据',
            missing_sizing_input_for_dispatch: '缺少自动下单对齐参数',
            auto_new_risk_not_authorized: '尚未完成第三级恢复授权（自动新增风险未开放）',
            dispatch_failed: '自动开仓下发失败',
            repreview_required: '服务端合约规则、账户或盘口已变化，请重新试算',
            server_sizing_unavailable: '缺少有效的服务端合约、账户或深度数据，禁止新增风险',
            invalid_plan_request: '执行计划只接受标的、双腿交易所和单腿预算',
            invalid_risk_cap: '隔离风险限额无效，禁止新增风险',
            daily_loss_unavailable: '当日损失读数不可用，禁止新增风险',
            invalid_reconciliation_window: '核账时间范围无效',
            position_not_found: '套利组合不存在',
            first_leg_intent_missing: '无法核实首腿委托记录',
            invalid_fill_evidence: '成交记录无效，等待核验',
            invalid_bill_evidence: '资金费账单无效，等待核验',
            invalid_order_evidence: '交易所订单回报无效，等待核验',
            invalid_query_evidence: '交易所订单回报无效，等待核验',
            hedge_not_authorized: '首腿成交或风控条件未通过核验，第二腿未发送',
        };
        if (map[s]) return t(map[s]);
        if (s.startsWith('non_official_testnet_endpoint:')) return t('非官方测试网交易端点');
        if (s.startsWith('non_official_mainnet_endpoint:')) return t('非官方主网交易端点');
        if (s.startsWith('offline_manifest_')) return t('离线签名主账户清单校验未通过');
        if (s.startsWith('daily_loss_limit_exceeded:')) return t('已触及隔离套利单日亏损上限并自动熔断');
        if (s.startsWith('position_mode_must_be_hedge:')) return t('必须启用双向持仓模式');
        if (s.startsWith('margin_mode_must_be_cross:')) return t('必须启用全仓保证金模式');
        if (s.startsWith('reconciling_unknown_positions:')) return t('存在未知结果待核验组合');
        if (s.startsWith('imbalanced_positions_unresolved:')) return t('存在未处理双腿失衡组合');
        if (s.startsWith('open_ledger_conflicts:')) return t('存在未复核账单冲突');
        if (s.startsWith('bindings_not_admitted:')) return t('存在未通过准入核验的账户绑定');
        if (s.startsWith('private_streams_not_reconciled:')) return t('存在未完成 REST 互证的私有事件流');
        if (s.startsWith('symbol_not_in_allowlist:')) return t('标的不在策略白名单中');
        if (s.startsWith('expected_net_edge_below_min:')) return t('预期净边际低于策略门槛');
        if (s.startsWith('upfront_funding_outflow_exceeds_budget:')) return t('单所最坏垫资流出超出预算');
        if (s.startsWith('stress_loss_exceeds_cap:')) return t('六情景压力测试亏损超上限');
        if (s.startsWith('ai_veto_missing_rejected:')) return t('AI 复核缺失或超时（按保守规则拒绝）');
        if (s.startsWith('tier1_untrusted_state:')) return t('一级不可信冻结');
        if (s.startsWith('tier2_emergency_derisk:')) return t('二级紧急减险');
        if (s.startsWith('strategy_mode_')) return t('默认启动关闭（仅影子观察）');
        return t(s);
    }

    /**
     * Collect ephemeral step-up admin password in-memory, exchange it for a 60s single-action token,
     * then require verbatim Chinese confirmation via `QuantUI.Modal.confirm`.
     */
    async function authorizeHighRiskAction({ action, targetScope = '*', title, message, detail, tone = 'warning' }) {
        const pwdEl = $('arb-step-up-password');
        const password = pwdEl ? pwdEl.value.trim() : '';
        if (!password) {
            showToast(t('隔离套利二次认证'), t('请先在下方输入隔离套利独立管理口令（仅内存瞬时校验，不落盘）'), 'warning');
            pwdEl?.focus();
            return null;
        }

        const phrase = PHRASES[action];
        const fullDetail = [detail, `${t('请逐字输入确认短语')}：${phrase}`].filter(Boolean).join('\n');
        const confirmed = await window.QuantUI?.Modal?.confirm?.({
            title,
            message,
            detail: fullDetail,
            confirmText: t('确认并验证二次口令'),
            cancelText: t('取消'),
            tone,
            phrase,
        });
        if (!confirmed) return null;

        try {
            const resp = await fetch('/api/arb/auth/step-up', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                body: JSON.stringify({ action, targetScope, password }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success || !data.data?.stepUpToken) {
                throw new Error(data.message || `HTTP ${resp.status}`);
            }
            return { stepUpToken: data.data.stepUpToken, confirmPhrase: phrase };
        } catch (err) {
            showToast(t('隔离套利二次认证'), t(err.message || '二次认证失败'), 'error');
            return null;
        } finally {
            if (pwdEl) pwdEl.value = '';
        }
    }

    function renderPanel() {
        const statusBox = $('arb-exec-status-summary');
        const egressBox = $('arb-exec-egress-strip');
        const bindingsBody = $('arb-exec-bindings-body');
        const positionsBody = $('arb-exec-positions-body');
        const conflictsBox = $('arb-exec-conflicts-box');
        const recoveryBox = $('arb-exec-recovery-status');
        const s = state.status;

        if (statusBox) {
            if (state.loading && !s) {
                statusBox.innerHTML = `<div class="text-dim" style="font-size:12px;">${esc(t('正在读取隔离执行服务状态…'))}</div>`;
            } else if (state.error && !s) {
                statusBox.innerHTML = `<div style="color:var(--neon-red); font-size:12px;">${esc(t(state.error))}</div>`;
            } else if (s) {
                const mm = MODE_META[s.mode] || MODE_META.off;
                const lossUnavailable = s.dailyLossUsdt === null;
                const haltTone = s.halt?.halted ? 'error' : lossUnavailable ? 'warn' : 'ok';
                const haltText = s.halt?.halted ? '熔断冻结（禁增险 · 保留减险与核账）'
                    : lossUnavailable ? '当日损失读数不可用，禁止新增风险' : '运行正常（受限额约束）';
                const lim = s.riskLimits || {};
                statusBox.innerHTML = `
                    <div class="arb-status-grid">
                        <div class="metric-tile">
                            <span class="stat-label">${esc(t('当前运行模式'))}</span>
                            <div style="margin-top:4px;"><span class="qs-badge" data-tone="${mm.tone}">${esc(t(mm.text))}</span></div>
                            <span class="text-dim" style="font-size:11px; margin-top:4px;">${esc(t('模式仅由服务端部署清单锁定，浏览器禁止切实盘'))}</span>
                        </div>
                        <div class="metric-tile">
                            <span class="stat-label">${esc(t('独立熔断状态'))}</span>
                            <div style="margin-top:4px;"><span class="qs-badge" data-tone="${haltTone}">${esc(t(haltText))}</span></div>
                            <span class="text-dim" style="font-size:11px; margin-top:4px;">${s.halt?.reason ? esc(translateReason(s.halt.reason)) : esc(t('无活跃熔断事件'))}</span>
                        </div>
                        <div class="metric-tile">
                            <span class="stat-label">${esc(t('硬风控上限 / 单写者代次'))}</span>
                            <div class="mono" style="font-size:13px; margin-top:4px;">
                                ${esc(lim.maxNotionalPerLegUsdt ?? 0)} USDT · ${esc(lim.maxActivePositions ?? 0)} ${esc(t('对组合'))} · epoch=${esc(s.writerEpoch ?? 0)}
                            </div>
                            <span class="text-dim" style="font-size:11px; margin-top:4px;">${esc(t('活跃组合'))}: ${esc(s.activePositionsCount ?? 0)} · ${esc(t('未知核验'))}: ${esc(s.reconcilingUnknownCount ?? 0)} · ${esc(t('账单冲突'))}: ${esc(s.openConflictsCount ?? 0)}</span>
                        </div>
                    </div>
                `;
            }
        }

        if (egressBox && s?.egressBudget) {
            const venues = ['binance', 'okx', 'gate'];
            egressBox.innerHTML = venues.map((ex) => {
                const b = s.egressBudget[ex] || { used: 0, limit: 0, coolingDown: false, sharedFuseActive: false };
                const tone = b.sharedFuseActive || b.coolingDown ? 'error' : (b.limit > 0 && b.used / b.limit > 0.8 ? 'warn' : 'ok');
                const note = b.sharedFuseActive ? t('主站429/418共享熔断') : (b.coolingDown ? t('本地限频冷却') : t('配额正常'));
                return `<span class="qs-badge" data-tone="${tone}"><span translate="no">${esc(ex.toUpperCase())}</span> ${esc(b.used)}/${esc(b.limit)} · ${esc(note)}</span>`;
            }).join('');
        }

        if (bindingsBody) {
            if (!state.bindings.length) {
                bindingsBody.innerHTML = `<tr><td colspan="6" class="text-dim" style="text-align:center;">${esc(t('暂无已登记的隔离交易子账户绑定（默认 mode=off）'))}</td></tr>`;
            } else {
                bindingsBody.innerHTML = state.bindings.map((b) => {
                    const am = ADMISSION_META[b.admissionStatus] || ADMISSION_META.UNVERIFIED;
                    const reasons = (b.admissionReasons || []).map((r) => translateReason(r)).join(' · ');
                    return `<tr>
                        <td class="mono" translate="no">${esc(b.exchange.toUpperCase())}</td>
                        <td>${esc(b.accountAlias)} <span class="text-dim mono" translate="no">(${esc(b.network)})</span></td>
                        <td class="mono" translate="no">${esc(b.tradingUid)} / ${esc(b.marginDomain)}</td>
                        <td class="mono" translate="no">${esc(String(b.keyFingerprint || '').slice(0, 10))}… (gen ${esc(b.credentialGeneration)})</td>
                        <td><span class="qs-badge" data-tone="${am.tone}">${esc(t(am.text))}</span></td>
                        <td class="text-dim" style="font-size:11.5px;">${esc(reasons || t('隔离身份与最小权限核验通过'))}</td>
                    </tr>`;
                }).join('');
            }
        }

        if (positionsBody) {
            if (!state.positions.length) {
                positionsBody.innerHTML = `<tr><td colspan="6" class="text-dim" style="text-align:center;">${esc(t('暂无隔离套利持仓或在途组合'))}</td></tr>`;
            } else {
                positionsBody.innerHTML = state.positions.map((p) => {
                    const pm = POS_STATUS_META[p.positionStatus] || POS_STATUS_META.RECONCILING_UNKNOWN;
                    const acm = ACC_STATUS_META[p.accountingStatus] || ACC_STATUS_META.ACTIVE;
                    const canDeRisk = !['CANCELLED_VERIFIED', 'CLOSED_RECONCILED'].includes(p.positionStatus);
                    return `<tr>
                        <td class="mono" translate="no"><strong>${esc(p.economicSymbol)}</strong><div class="text-dim" style="font-size:10.5px;">${esc(p.positionId)}</div></td>
                        <td class="mono" translate="no">L:${esc(p.longExchange.toUpperCase())} (${esc(p.longConfirmedBaseQty)})<br>S:${esc(p.shortExchange.toUpperCase())} (${esc(p.shortConfirmedBaseQty)})</td>
                        <td><span class="qs-badge" data-tone="${pm.tone}">${esc(t(pm.text))}</span></td>
                        <td><span class="qs-badge" data-tone="${acm.tone}">${esc(t(acm.text))}</span></td>
                        <td class="mono">${esc(p.worstReservedNotionalUsdt)} USDT</td>
                        <td>
                            <div style="display:flex; gap:6px; flex-wrap:wrap;">
                                <button type="button" class="cyber-btn btn-muted arb-table-btn" data-arb-reconcile="${esc(p.positionId)}" data-readonly-exempt="1">${esc(t('查证对账'))}</button>
                                ${canDeRisk ? `<button type="button" class="cyber-btn arb-table-btn" data-arb-reduce="${esc(p.positionId)}" data-readonly-exempt="1">${esc(t('超额减险'))}</button>` : ''}
                                ${canDeRisk ? `<button type="button" class="cyber-btn btn-danger arb-table-btn" data-arb-close="${esc(p.positionId)}" data-readonly-exempt="1">${esc(t('全额平仓'))}</button>` : ''}
                            </div>
                        </td>
                    </tr>`;
                }).join('');
            }
        }

        const readOnly = isConfigReadOnly();
        if (conflictsBox) {
            if (!state.conflicts.length) {
                conflictsBox.innerHTML = `<div class="text-dim" style="font-size:12px;">${esc(t('无未复核账单或成交冲突'))}</div>`;
            } else {
                conflictsBox.innerHTML = state.conflicts.map((c) => `
                    <div class="arb-conflict-item">
                        <div class="mono" translate="no">${esc(c.conflictId)} · ${esc(c.exchange.toUpperCase())} · ${esc(c.entityType)} #${esc(c.externalId)}</div>
                        <div class="text-dim" style="font-size:11px;">${esc(t('存在同 ID 异内容记录，自动核账已暂停等待人工复核'))}</div>
                        <button type="button" class="cyber-btn config-save-action arb-table-btn" data-arb-resolve-conflict="${esc(c.conflictId)}"${readOnly ? ' disabled' : ''}>${esc(t('标记人工已复核（保留原记录）'))}</button>
                    </div>
                `).join('');
            }
        }

        if (recoveryBox) {
            const rv = state.lastRecoveryVerify;
            if (!rv) {
                recoveryBox.innerHTML = `<span class="text-dim" style="font-size:11.5px;">${esc(t('解除熔断须先执行「恢复前核验」，全部安全项通过后方可二次认证确认解除。'))}</span>`;
            } else if (rv.eligible) {
                recoveryBox.innerHTML = `<span class="qs-badge" data-tone="ok">${esc(t('核验通过，可确认解除熔断'))}</span> <span class="mono text-dim" style="font-size:11px;" translate="no">${esc(rv.recoveryVerifyToken)}</span>`;
            } else {
                const reasons = (rv.blockingReasons || []).map((r) => translateReason(r)).join(' · ');
                recoveryBox.innerHTML = `<span class="qs-badge" data-tone="error">${esc(t('暂不可解除熔断'))}</span> <span class="text-dim" style="font-size:11.5px;">${esc(reasons)}</span>`;
            }
        }
        const confirmRecBtn = $('arb-recovery-confirm-btn');
        if (confirmRecBtn) {
            confirmRecBtn.disabled = readOnly || !state.lastRecoveryVerify?.eligible;
        }

        // === M3.2 Autonomous Arbitrage Strategy Governance Rendering ===
        const autoSummary = $('arb-auto-status-summary');
        const autoPrincipalsBox = $('arb-auto-principals-box');
        const autoDecBody = $('arb-auto-decisions-body');
        const as = state.autoStatus;

        if (autoSummary) {
            if (!as) {
                autoSummary.innerHTML = `<div class="text-dim" style="font-size:12px;">${esc(t('正在读取隔离执行服务状态…'))}</div>`;
            } else {
                const am = AUTO_MODE_META[as.strategyMode] || AUTO_MODE_META.off;
                const ra = as.recoveryAuth || {};
                const eff = as.effectiveLimits || {};
                autoSummary.innerHTML = `
                    <div class="arb-status-grid">
                        <div class="metric-tile">
                            <span class="stat-label">${esc(t('自动策略模式'))}</span>
                            <div style="margin-top:4px;"><span class="qs-badge" data-tone="${am.tone}">${esc(t(am.text))}</span></div>
                            <span class="text-dim" style="font-size:11px; margin-top:4px;">${esc(t('规则版本'))}: <span class="mono" translate="no">${esc(as.rule?.ruleVersion || '--')}</span></span>
                            <span class="text-dim" style="font-size:11px; margin-top:2px;">${as.frozenReason ? esc(translateReason(as.frozenReason)) : esc(t('无活跃熔断事件'))}</span>
                        </div>
                        <div class="metric-tile">
                            <span class="stat-label">${esc(t('三级独立恢复授权'))}</span>
                            <div class="arb-auto-badges">
                                <span class="qs-badge" data-tone="${ra.monitorAuthorized ? 'ok' : 'error'}">${esc(t(ra.monitorAuthorized ? '监控已授权' : '监控未授权'))}</span>
                                <span class="qs-badge" data-tone="${ra.manualDeriskAuthorized ? 'ok' : 'warn'}">${esc(t(ra.manualDeriskAuthorized ? '人工减险已授权' : '人工减险未授权'))}</span>
                                <span class="qs-badge" data-tone="${ra.autoNewRiskAuthorized ? 'error' : 'warn'}">${esc(t(ra.autoNewRiskAuthorized ? '自动增险已授权' : '自动增险冻结'))}</span>
                            </div>
                        </div>
                        <div class="metric-tile">
                            <span class="stat-label">${esc(t('策略生效上限（取策略与硬限额更严值）'))}</span>
                            <div class="mono" style="font-size:12.5px; margin-top:4px;">
                                ${esc(t('单腿上限'))} ${esc(eff.maxNotionalPerLegUsdt ?? 0)} USDT · ${esc(t('并发组上限'))} ${esc(eff.maxActivePositions ?? 0)}
                            </div>
                            <span class="text-dim" style="font-size:11px; margin-top:4px;">${esc(t('单日止损上限'))}: <span class="mono" translate="no">${esc(eff.maxDailyLossUsdt ?? 0)} USDT</span></span>
                        </div>
                    </div>
                `;
            }
        }

        for (const btnId of ['arb-auto-rec-monitor-btn', 'arb-auto-rec-derisk-btn', 'arb-auto-rec-newrisk-btn']) {
            const b = $(btnId);
            if (b) b.disabled = readOnly;
        }

        if (autoPrincipalsBox) {
            const list = as?.activePrincipals || [];
            if (!list.length) {
                autoPrincipalsBox.innerHTML = `<div class="text-dim" style="font-size:12px;">${esc(t('独立自动主体身份'))}: ${esc(t('无有效自动主体（安全默认）'))}</div>`;
            } else {
                autoPrincipalsBox.innerHTML = list.map((p) => {
                    const expStr = p.expiresAt
                        ? (window.QuantUI?.formatTime ? window.QuantUI.formatTime(p.expiresAt) : new Date(p.expiresAt).toISOString())
                        : '--';
                    return `<div class="arb-principal-row">
                        <div class="mono" style="font-size:11.5px;" translate="no"><strong>${esc(p.principalId)}</strong> · ${esc((p.allowedActions || []).join('/'))} · ${esc((p.allowedSymbols || []).join(','))} · exp ${esc(expStr)}</div>
                        <button type="button" class="cyber-btn btn-danger config-save-action arb-table-btn" data-arb-revoke-principal="${esc(p.principalId)}"${readOnly ? ' disabled' : ''}>${esc(t('吊销主体'))}</button>
                    </div>`;
                }).join('');
            }
        }

        if (autoDecBody) {
            if (!state.autoDecisions.length) {
                autoDecBody.innerHTML = `<tr><td colspan="5" class="text-dim" style="text-align:center;">${esc(t('暂无自动策略决策或离场仲裁记录'))}</td></tr>`;
            } else {
                autoDecBody.innerHTML = state.autoDecisions.map((d) => {
                    const ts = d.createdAt
                        ? (window.QuantUI?.formatTime ? window.QuantUI.formatTime(d.createdAt) : new Date(d.createdAt).toISOString())
                        : '--';
                    const kindLabel = t(DECISION_KIND_MAP[d.decisionKind] || d.decisionKind);
                    const tierBadge = d.exitTier && EXIT_TIER_META[d.exitTier]
                        ? ` <span class="qs-badge" data-tone="${EXIT_TIER_META[d.exitTier].tone}">${esc(t(EXIT_TIER_META[d.exitTier].text))}</span>`
                        : '';
                    const venues = [d.longExchange, d.shortExchange].filter(Boolean).map((x) => x.toUpperCase()).join(' / ');
                    const outLabel = t(DECISION_OUTCOME_MAP[d.decisionOutcome] || d.decisionOutcome);
                    const reasons = (d.reasonCodes || []).slice(0, 3).map((r) => translateReason(r)).join(' · ');
                    return `<tr>
                        <td class="mono" translate="no">${esc(ts)}</td>
                        <td>${esc(kindLabel)}${tierBadge}</td>
                        <td class="mono" translate="no">${esc(d.economicSymbol || '*')}${venues ? ` (${esc(venues)})` : ''}</td>
                        <td>${esc(outLabel)}</td>
                        <td class="text-dim" style="font-size:11.5px;">${esc(reasons || '--')}</td>
                    </tr>`;
                }).join('');
            }
        }
    }

    async function refresh() {
        if (state.loading) return;
        state.loading = true;
        state.error = '';
        renderPanel();
        try {
            const [sRes, bRes, pRes, cRes, asRes, adRes] = await Promise.all([
                fetch('/api/arb/status', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/arb/bindings', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/arb/positions', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/arb/conflicts?status=open', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/arb/auto/status', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/arb/auto/decisions?limit=25', { credentials: 'same-origin', headers: getAuthHeaders() }),
            ]);
            const sJson = await sRes.json().catch(() => ({}));
            const bJson = await bRes.json().catch(() => ({}));
            const pJson = await pRes.json().catch(() => ({}));
            const cJson = await cRes.json().catch(() => ({}));
            const asJson = await asRes.json().catch(() => ({}));
            const adJson = await adRes.json().catch(() => ({}));
            if (sRes.ok && sJson.success) state.status = sJson.data;
            else state.error = sJson.message || `HTTP ${sRes.status}`;
            state.bindings = bRes.ok && Array.isArray(bJson.data) ? bJson.data : [];
            state.positions = pRes.ok && Array.isArray(pJson.data) ? pJson.data : [];
            state.conflicts = cRes.ok && Array.isArray(cJson.data) ? cJson.data : [];
            state.autoStatus = asRes.ok && asJson.success ? asJson.data : null;
            state.autoDecisions = adRes.ok && Array.isArray(adJson.data) ? adJson.data : [];
        } catch (err) {
            state.error = err?.message || '读取隔离执行服务状态失败';
        } finally {
            state.loading = false;
            renderPanel();
        }
    }

    async function handleTriggerHalt() {
        const reason = $('arb-halt-reason-input')?.value?.trim() || 'operator_manual_halt';
        const auth = await authorizeHighRiskAction({
            action: 'halt',
            title: t('紧急冻结套利新增风险'),
            message: t('触发独立熔断后将立即禁止所有新开仓，但保留已有持仓的查证对账、超额减险与人工平仓通道。'),
            detail: `${t('熔断原因')}: ${reason}`,
            tone: 'danger',
        });
        if (!auth) return;
        const resp = await fetch('/api/arb/halt', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ reason, ...auth }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.success) {
            showToast(t('独立熔断'), t(data.message || `HTTP ${resp.status}`), 'error');
            return;
        }
        state.lastRecoveryVerify = null;
        showToast(t('独立熔断'), t('隔离套利已进入熔断冻结态'), 'warning');
        await refresh();
    }

    async function handleVerifyRecovery() {
        return runGuarded('arb:recovery-verify', $('arb-recovery-verify-btn'), async () => {
            const resp = await fetch('/api/arb/recovery/verify', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                body: JSON.stringify({}),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) {
                showToast(t('恢复前核验'), t(data.message || `HTTP ${resp.status}`), 'error');
                return;
            }
            state.lastRecoveryVerify = data.data;
            renderPanel();
        });
    }

    async function handleConfirmRecovery() {
        const rv = state.lastRecoveryVerify;
        if (!rv?.eligible || !rv.recoveryVerifyToken) return;
        const auth = await authorizeHighRiskAction({
            action: 'recovery_confirm',
            title: t('确认解除隔离套利熔断'),
            message: t('请确认所有未知委托、失衡仓位与账单冲突已全部处理完成且根因已消除。'),
            detail: `Token: ${rv.recoveryVerifyToken}`,
            tone: 'warning',
        });
        if (!auth) return;
        const resp = await fetch('/api/arb/recovery/confirm', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                recoveryVerifyToken: rv.recoveryVerifyToken,
                rootCauseNote: $('arb-halt-reason-input')?.value?.trim() || 'operator_verified_recovery',
                ...auth,
            }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.success) {
            showToast(t('解除熔断'), t(data.message || `HTTP ${resp.status}`), 'error');
            return;
        }
        state.lastRecoveryVerify = null;
        showToast(t('解除熔断'), t('隔离套利熔断已解除'), 'success');
        await refresh();
    }

    async function handleSaveBinding() {
        const exchange = $('arb-bind-exchange')?.value || 'binance';
        const network = $('arb-bind-network')?.value || 'testnet';
        if (network === 'mainnet') {
            showToast(t('隔离账户绑定'), t('主网绑定须通过服务端探活或离线签名清单核验，前端无法直接签发主网证明'), 'warning');
            return;
        }
        const accountAlias = $('arb-bind-alias')?.value?.trim() || `${exchange}-isolated`;
        const tradingUid = $('arb-bind-uid')?.value?.trim() || '';
        const marginDomain = $('arb-bind-margin-domain')?.value?.trim() || '';
        const keyFingerprint = $('arb-bind-fingerprint')?.value?.trim() || '';
        const endpointUrl = $('arb-bind-endpoint')?.value?.trim() || '';
        const auth = await authorizeHighRiskAction({
            action: 'binding_save',
            targetScope: exchange,
            title: t('保存隔离交易子账户绑定'),
            message: t('仅提交脱敏身份标识与隔离证明元数据，绝不向前端或数据库存储明文 API 密钥。'),
            detail: `${exchange.toUpperCase()} (${network}) · UID=${tradingUid || '--'} · Domain=${marginDomain || '--'}`,
            tone: 'warning',
        });
        if (!auth) return;
        const resp = await fetch('/api/arb/bindings', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                ...auth,
                proof: {
                    exchange,
                    network,
                    accountAlias,
                    keyFingerprint,
                    tradingUid,
                    marginDomain,
                    endpointUrl,
                    isSimulatedHeader: exchange === 'okx' && network === 'testnet',
                    permissions: {
                        futuresTrade: true,
                        readOnly: false,
                        enableWithdrawals: false,
                        enableInternalTransfer: false,
                    },
                    positionMode: 'hedge',
                    marginMode: 'cross',
                    sharesCollateralWithMain: false,
                    proofSource: 'testnet_endpoint_check',
                    credentialGeneration: 1,
                    verifiedAt: Date.now(),
                },
            }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.success) {
            showToast(t('隔离账户绑定'), t(data.message || `HTTP ${resp.status}`), 'error');
            return;
        }
        showToast(t('隔离账户绑定'), data.data?.admitted ? t('隔离身份核验通过并已保存') : t('已记录绑定但未获准入，请查看原因'), data.data?.admitted ? 'success' : 'warning');
        await refresh();
    }

    async function handlePositionAction(type, positionId, triggerBtn) {
        if (type === 'reconcile') {
            return runGuarded(`arb:reconcile:${positionId}`, triggerBtn, async () => {
                const resp = await fetch(`/api/arb/positions/${encodeURIComponent(positionId)}/reconcile`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                    body: JSON.stringify({ finalizeAccountingIfClean: true }),
                });
                const data = await resp.json().catch(() => ({}));
                const pos = data.data;
                if (!resp.ok || !data.success || !pos) {
                    showToast(t('查证对账'), t(data.message || '对账失败'), 'error');
                } else if (pos.accountingStatus === 'RECONCILED' && ['CLOSED_RECONCILED', 'CANCELLED_VERIFIED'].includes(pos.positionStatus)) {
                    showToast(t('查证对账'), t(POS_STATUS_META[pos.positionStatus].text), 'success');
                } else {
                    const labels = {
                        positions: '仓位归零核验', orders: '挂单清零核验', fills: '成交记录覆盖',
                        fees: '手续费核验', funding: '资金费结清核验', conflictFree: '账单冲突复核',
                    };
                    const gaps = Object.keys(labels).filter(k => pos.accountingCoverage?.[k] === false).map(k => t(labels[k]));
                    const status = POS_STATUS_META[pos.positionStatus] || POS_STATUS_META.RECONCILING_UNKNOWN;
                    const message = pos.positionStatus === 'CLOSED_RECONCILED' ? t('等待迟到账单') : t(status.text);
                    showToast(t('查证对账'), [message, ...gaps].join(' · '), gaps.length || status.tone !== 'ok' ? 'warning' : 'info');
                }
                await refresh();
            });
        }
        const longLimitEl = $('arb-derisk-long-limit-price');
        const shortLimitEl = $('arb-derisk-short-limit-price');
        const longLimit = parsePositiveLimit(longLimitEl?.value);
        const shortLimit = parsePositiveLimit(shortLimitEl?.value);
        const isClose = type === 'close';

        if (isClose) {
            if (!longLimit || !shortLimit) {
                showToast(t('全额平仓'), t('全额平仓须同时填写有效的平多卖底价与平空买顶价'), 'warning');
                (!longLimit ? longLimitEl : shortLimitEl)?.focus();
                return;
            }
        }
        // P2-R2-1: Never cross-fallback opposite side's protective limit price on single-leg excess reduction!
        const pos = state.positions.find((p) => p.positionId === positionId);
        const shortExcess = pos && Number(pos.shortConfirmedBaseQty) > Number(pos.longConfirmedBaseQty);
        const reduceLimit = shortExcess ? shortLimit : longLimit;
        if (!isClose && !reduceLimit) {
            showToast(t('超额减险'), t(shortExcess ? '空腿超额减险须填写平空保护买顶价' : '多腿超额减险须填写平多保护卖底价'), 'warning');
            (shortExcess ? shortLimitEl : longLimitEl)?.focus();
            return;
        }

        const auth = await authorizeHighRiskAction({
            action: isClose ? 'close' : 'reduce',
            targetScope: positionId,
            title: isClose ? t('人工接管全额平仓') : t('人工触发超额腿单边减险'),
            message: isClose
                ? t('将以保护限价 IOC 对双腿已证实持仓发起全额平仓，平后进入待核账阶段。')
                : t('仅对已证实超额的一侧发起保护限价 IOC 减仓，绝不双腿同减或盲目补开缺口腿。'),
            detail: isClose
                ? `${positionId} · L=${longLimit} / S=${shortLimit}`
                : `${positionId} · ${t('保护限价')}=${reduceLimit}`,
            tone: 'danger',
        });
        if (!auth) return;
        const body = isClose
            ? { longCloseLimitPrice: longLimit, shortCloseLimitPrice: shortLimit, ...auth }
            : { protectiveLimitPrice: reduceLimit, ...auth };
        const resp = await fetch(`/api/arb/positions/${encodeURIComponent(positionId)}/${type}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({
                'Content-Type': 'application/json',
                'Idempotency-Key': makeIdempotencyKey(type),
            }),
            body: JSON.stringify(body),
        });
        const data = await resp.json().catch(() => ({}));
        showToast(isClose ? t('全额平仓') : t('超额减险'), data.success ? t('指令已受理，请核对后续状态') : t(data.message || '操作失败'), data.success ? 'info' : 'error');
        await refresh();
    }

    async function handleResolveConflict(conflictId) {
        const auth = await authorizeHighRiskAction({
            action: 'conflict_resolve',
            targetScope: conflictId,
            title: t('人工复核账单冲突'),
            message: t('确认已在线下核对交易所原始账单并保留现有不可变记录？'),
            detail: conflictId,
            tone: 'warning',
        });
        if (!auth) return;
        const resp = await fetch(`/api/arb/conflicts/${encodeURIComponent(conflictId)}/resolve`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ resolution: 'resolved_keep_existing', note: 'operator_reviewed', ...auth }),
        });
        const data = await resp.json().catch(() => ({}));
        showToast(t('账单冲突复核'), data.success ? t('冲突已标记人工复核完成') : t(data.message || '冲突复核失败'), data.success ? 'success' : 'error');
        await refresh();
    }

    async function handleAutoKill() {
        const reason = $('arb-halt-reason-input')?.value?.trim() || 'operator_auto_kill';
        const auth = await authorizeHighRiskAction({
            action: 'auto_kill',
            title: t('紧急冻结自主套利策略'),
            message: t('将立即关闭自动开仓并将策略降回影子模式（保留只读监控与人工减险通道）。'),
            detail: `${t('熔断原因')}: ${reason}`,
            tone: 'danger',
        });
        if (!auth) return;
        const resp = await fetch('/api/arb/auto/kill', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ reason, ...auth }),
        });
        const data = await resp.json().catch(() => ({}));
        showToast(t('自动策略治理'), data.success ? t('自动策略已紧急冻结并降回影子模式') : t(data.message || '操作失败'), data.success ? 'warning' : 'error');
        await refresh();
    }

    async function handleAutoRecoveryLevel(level) {
        const meta = {
            resume_monitor: {
                action: 'auto_recovery_monitor',
                title: t('一级：恢复只读监控'),
                message: t('将单独开启第一级「只读监控」授权（仍禁止自动新增风险）。'),
                tone: 'warning',
            },
            allow_manual_derisk: {
                action: 'auto_recovery_manual_derisk',
                title: t('二级：授权人工减险'),
                message: t('将单独开启第二级「人工减险通道」授权（仍禁止自动新增风险）。'),
                tone: 'warning',
            },
            allow_auto_new_risk: {
                action: 'auto_recovery_new_risk',
                title: t('三级：开放自动增险'),
                message: t('须底层 M2.2b 全部核验通过、具备有效自动主体且非零限额，方可开启第三级「自动新增风险」授权。'),
                tone: 'danger',
            },
        }[level];
        if (!meta) return;
        const auth = await authorizeHighRiskAction({
            action: meta.action,
            title: meta.title,
            message: meta.message,
            detail: level,
            tone: meta.tone,
        });
        if (!auth) return;
        const resp = await fetch('/api/arb/auto/recovery/authorize', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                level,
                rootCauseNote: $('arb-halt-reason-input')?.value?.trim() || level,
                ...auth,
            }),
        });
        const data = await resp.json().catch(() => ({}));
        showToast(t('分级恢复授权'), data.success ? t('分级恢复授权已更新') : t(data.message || '操作失败'), data.success ? 'success' : 'error');
        await refresh();
    }

    async function handleRevokePrincipal(principalId) {
        const auth = await authorizeHighRiskAction({
            action: 'auto_principal_revoke',
            targetScope: principalId,
            title: t('吊销独立自动主体身份'),
            message: t('吊销后该自动主体令牌立即失效，无法再提交任何自动委托。'),
            detail: principalId,
            tone: 'danger',
        });
        if (!auth) return;
        const resp = await fetch('/api/arb/auto/principal/revoke', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ principalId, ...auth }),
        });
        const data = await resp.json().catch(() => ({}));
        showToast(t('自动策略治理'), data.success ? t('自动主体已吊销') : t(data.message || '操作失败'), data.success ? 'warning' : 'error');
        await refresh();
    }

    function init() {
        if (state.initialized) return;
        const pane = $('tab-arb-exec');
        if (!pane) return;
        state.initialized = true;

        $('arb-exec-refresh-btn')?.addEventListener('click', () => void refresh());
        $('arb-halt-trigger-btn')?.addEventListener('click', () => void handleTriggerHalt());
        $('arb-recovery-verify-btn')?.addEventListener('click', () => void handleVerifyRecovery());
        $('arb-recovery-confirm-btn')?.addEventListener('click', () => void handleConfirmRecovery());
        $('arb-binding-save-btn')?.addEventListener('click', () => void handleSaveBinding());
        $('arb-auto-kill-btn')?.addEventListener('click', () => void handleAutoKill());

        pane.addEventListener('click', (e) => {
            const recBtn = e.target.closest('[data-arb-reconcile]');
            if (recBtn) { void handlePositionAction('reconcile', recBtn.dataset.arbReconcile, recBtn); return; }
            const redBtn = e.target.closest('[data-arb-reduce]');
            if (redBtn) { void handlePositionAction('reduce', redBtn.dataset.arbReduce, redBtn); return; }
            const clsBtn = e.target.closest('[data-arb-close]');
            if (clsBtn) { void handlePositionAction('close', clsBtn.dataset.arbClose, clsBtn); return; }
            const cnfBtn = e.target.closest('[data-arb-resolve-conflict]');
            if (cnfBtn) { void handleResolveConflict(cnfBtn.dataset.arbResolveConflict); return; }
            const autoRecBtn = e.target.closest('[data-arb-auto-recovery]');
            if (autoRecBtn) { void handleAutoRecoveryLevel(autoRecBtn.dataset.arbAutoRecovery); return; }
            const revBtn = e.target.closest('[data-arb-revoke-principal]');
            if (revBtn) { void handleRevokePrincipal(revBtn.dataset.arbRevokePrincipal); return; }
        });

        document.addEventListener('quant:locale', () => {
            renderPanel();
        });
        window.addEventListener('quant:config-readonly-change', () => {
            renderPanel();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.ArbExecPanel = { init, refresh, getState: () => ({ ...state }) };
})();
