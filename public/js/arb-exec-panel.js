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
    };

    const state = {
        initialized: false,
        loading: false,
        status: null,
        bindings: [],
        positions: [],
        conflicts: [],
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
                const haltTone = s.halt?.halted ? 'error' : 'ok';
                const haltText = s.halt?.halted ? '熔断冻结（禁增险 · 保留减险与核账）' : '运行正常（受限额约束）';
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
    }

    async function refresh() {
        if (state.loading) return;
        state.loading = true;
        state.error = '';
        renderPanel();
        try {
            const [sRes, bRes, pRes, cRes] = await Promise.all([
                fetch('/api/arb/status', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/arb/bindings', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/arb/positions', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/arb/conflicts?status=open', { credentials: 'same-origin', headers: getAuthHeaders() }),
            ]);
            const sJson = await sRes.json().catch(() => ({}));
            const bJson = await bRes.json().catch(() => ({}));
            const pJson = await pRes.json().catch(() => ({}));
            const cJson = await cRes.json().catch(() => ({}));
            if (sRes.ok && sJson.success) state.status = sJson.data;
            else state.error = sJson.message || `HTTP ${sRes.status}`;
            state.bindings = bRes.ok && Array.isArray(bJson.data) ? bJson.data : [];
            state.positions = pRes.ok && Array.isArray(pJson.data) ? pJson.data : [];
            state.conflicts = cRes.ok && Array.isArray(cJson.data) ? cJson.data : [];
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
                showToast(t('查证对账'), data.success ? t('已完成查证对账') : t(data.message || '对账失败'), data.success ? 'success' : 'error');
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

        pane.addEventListener('click', (e) => {
            const recBtn = e.target.closest('[data-arb-reconcile]');
            if (recBtn) { void handlePositionAction('reconcile', recBtn.dataset.arbReconcile, recBtn); return; }
            const redBtn = e.target.closest('[data-arb-reduce]');
            if (redBtn) { void handlePositionAction('reduce', redBtn.dataset.arbReduce, redBtn); return; }
            const clsBtn = e.target.closest('[data-arb-close]');
            if (clsBtn) { void handlePositionAction('close', clsBtn.dataset.arbClose, clsBtn); return; }
            const cnfBtn = e.target.closest('[data-arb-resolve-conflict]');
            if (cnfBtn) { void handleResolveConflict(cnfBtn.dataset.arbResolveConflict); return; }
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
