(() => {
    let metadata, states;
    const get = id => document.getElementById(id);
    const format = value => Number(value).toFixed(2);
    const selected = () => metadata?.profiles?.find(p => p.id === get('global-risk-profile')?.value);
    function render() {
        const profile = selected(), body = get('global-risk-preview-body');
        if (!profile || !body) return;
        body.replaceChildren();
        const margin = Number(get('global-risk-margin').value), cost = Number(get('global-risk-cost').value);
        const note = get('global-risk-preview-note');
        if (!Number.isFinite(margin) || margin <= 0 || !Number.isFinite(cost) || cost < 0) {
            note.textContent = '请输入有效保证金和非负费用估算。'; return;
        }
        const stopKeys = ['LOW', 'MID', 'HIGH'].map(tier => `GLOBAL_STOP_LOSS_${tier}`);
        const groupEdited = stopKeys.some(key => Number(get(`cfg-${key}`)?.value) !== Number(states?.[key]?.displayed));
        const draft = Object.fromEntries(stopKeys.map(key => [key,
            Number(groupEdited ? get(`cfg-${key}`)?.value : (states?.[key]?.raw || 0))]));
        const enabled = get('cfg-GLOBAL_RISK_OVERRIDE_ENABLED')?.checked && stopKeys.some(key => draft[key] !== 0);
        let tooTight = false;
        for (const band of profile.leverageBands) {
            const raw = enabled ? draft[`GLOBAL_STOP_LOSS_${band.tier}`] : band.roiPercent;
            const roi = raw === 0 ? metadata.stopFallbacks[band.tier.toLowerCase()] : raw;
            if (!Number.isFinite(roi) || roi >= 0) { note.textContent = '止损 ROI 必须是负数。'; body.replaceChildren(); return; }
            const feeRoi = cost / 100 * band.leverage;
            tooTight ||= Math.abs(roi) <= feeRoi;
            const row = document.createElement('tr');
            for (const value of [`${band.leverage}x`, `${format(roi)}%`, `${format(Math.abs(roi) / band.leverage)}%`,
                `${format(margin * (Math.abs(roi) + feeRoi) / 100)} USDT`, `${format(feeRoi)}%`]) {
                const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
            }
            body.append(row);
        }
        note.textContent = `${profile.label}杠杆上限 ${profile.maxLeverage}x；档案极端保护 ${profile.extremeRoiPercent}% ROI（全局更严格时优先）。` +
            (tooTight ? ' 部分档位的估算成本已达到止损幅度，应降低杠杆或等待更合适的机会，不应为覆盖成本而放宽硬止损。' : ' 阈值是风险参考，并非收益保证；实际触发还受价格止损、ATR、时间衰减及仓位独立规则影响。');
    }
    window.GlobalRiskPreview = { init(form, formStates) {
        metadata = form; states = formStates;
        const select = get('global-risk-profile');
        if (!select || !form?.profiles) return;
        select.replaceChildren();
        for (const profile of form.profiles) {
            const option = document.createElement('option'); option.value = profile.id; option.textContent = profile.label; select.append(option);
        }
        select.value = form.profile;
        for (const id of ['global-risk-profile', 'global-risk-margin', 'global-risk-cost', 'cfg-GLOBAL_RISK_OVERRIDE_ENABLED',
            'cfg-GLOBAL_STOP_LOSS_LOW', 'cfg-GLOBAL_STOP_LOSS_MID', 'cfg-GLOBAL_STOP_LOSS_HIGH']) {
            const node = get(id); if (!node || node.dataset.riskPreviewBound) continue;
            node.dataset.riskPreviewBound = 'true'; node.addEventListener('input', render); node.addEventListener('change', render);
        }
        const button = get('global-risk-load-defaults');
        if (button && !button.dataset.riskPreviewBound) {
            button.dataset.riskPreviewBound = 'true'; button.addEventListener('click', () => {
                if (!get('cfg-GLOBAL_RISK_OVERRIDE_ENABLED')?.checked || get('cfg-GLOBAL_STOP_LOSS_LOW')?.disabled) return;
                const profile = selected(); if (!profile) return;
                for (const [key, value] of Object.entries(profile.defaults)) {
                    const input = get(`cfg-${key}`); if (!input) continue;
                    input.value = String(value);
                    if (states[key]) states[key].displayed = null; // Explicit loading persists every selected default, even if unchanged visually.
                    input.dispatchEvent(new Event('input', {bubbles:true}));
                }
                get('cfg-global-risk-default-hint').textContent = `已载入${profile.label}默认值，尚未保存；保存后作为全局覆盖使用。`;
                render();
            });
        }
        render();
    } };
})();
