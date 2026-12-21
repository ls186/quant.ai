/* Schema-driven startup settings. Values never enter the hot-apply form collector. */
(() => {
    let revision = '', loading = false, saving = false, editable = false;
    const fields = new Map();
    const sections = new Map();
    const element = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text) el.textContent = text; return el; };
    function syncDisabled() {
        for (const { control } of fields.values()) control.disabled = !editable || loading || saving;
        for (const { button, reload, edit } of sections.values()) { edit.disabled = document.documentElement.dataset.configLocked === '1'; button.disabled = !editable || loading || saving; reload.disabled = !editable || loading || saving; }
    }
    function status(group, message, error = false) {
        const el = sections.get(group)?.status;
        if (el) { el.textContent = message; el.classList.toggle('error', error); }
    }
    const DEFAULT_OPEN_GROUPS = new Set([
        'quantTuning', 'midterm4h', 'execution', 'exitTuning', 'arbiter', 'circuit', 'scanner', 'exchange', 'retention', 'stock'
    ]);
    const aiLimitKey = 'AI_LOOP_MAX_POSITIONS';
    const aiLinks = document.querySelectorAll('[data-ai-slot-link]');
    function updateAiLimit() {
        const field = fields.get(aiLimitKey);
        if (!field) return;
        for (const link of aiLinks) {
            link.hidden = false;
            const key = field.setting.pendingRestart
                ? 'AI 持仓上限 {active} · 已保存 {saved}，待重载'
                : 'AI 持仓上限 {active}';
            window.QuantI18n.bind(link.querySelector('[data-ai-slot-value]'), key, {
                active: field.setting.activeValue ?? '—', saved: field.saved,
            });
        }
    }
    for (const link of aiLinks) {
        link.querySelector('[data-ai-slot-jump]').addEventListener('click', () => {
            const field = fields.get(aiLimitKey);
            if (!field) return;
            const {section} = sections.get(field.setting.group);
            const pane = section.closest('.tab-pane');
            document.querySelector('#config-categories [data-tab="' + pane.id + '"]')?.click();
            section.open = true;
            const label = field.control.closest('label');
            label.tabIndex = -1;
            (field.control.disabled ? label : field.control).focus({preventScroll:true});
            label.scrollIntoView({block:'center'});
        });
    }
    function refreshGroup(group) {
        const rows = [...fields.values()].filter(f => f.setting.group === group);
        const dirty = rows.filter(f => f.control.value !== f.saved).length;
        const pending = rows.filter(f => f.setting.pendingRestart && f.setting.effect !== 'reload').length;
        const reloadable = rows.filter(f => f.setting.pendingRestart && f.setting.effect === 'reload').length;
        const sec = sections.get(group);
        if (sec?.countBadge) sec.countBadge.textContent = `${rows.length} 项`;
        const summaryText = dirty ? `${dirty} 项未保存` : pending || reloadable ? `${pending} 项待重启，${reloadable} 项待线上重载` : '已加载';
        if (sec?.summaryStatus) sec.summaryStatus.textContent = summaryText;
        if (sec?.section && (dirty > 0 || pending > 0 || reloadable > 0)) sec.section.open = true;
        status(group, summaryText);
    }
    function makeSection(group, info) {
        const pane = document.getElementById(info.tab);
        if (!pane) return;
        const section = element('details', 'config-field-section advanced-settings-section');
        section.dataset.advancedGroup = group;
        section.open = DEFAULT_OPEN_GROUPS.has(group);
        const summary = element('summary', 'advanced-section-summary');
        const heading = element('span', 'advanced-section-title', info.label);
        const countBadge = element('span', 'advanced-section-count', '0 项');
        const summaryStatus = element('span', 'advanced-section-state', '加载中');
        summary.append(heading, countBadge, summaryStatus);
        section.append(summary);
        const body = element('div', 'advanced-section-body');
        body.append(element('p', 'cfg-group-note', '各项注明生效方式。先保存，再重载支持的项目；需重启项保持待生效，正在执行的任务不强行中断。'));
        const grid = element('div', 'cfg-grid'); body.append(grid);
        const footer = element('div', 'config-section-save');
        const state = element('span', 'advanced-save-status'); state.setAttribute('role', 'status');
        const button = element('button', 'cyber-btn advanced-save', '保存本组'); button.type = 'button';
        button.addEventListener('click', () => save(group));
        const edit = element('button', 'cyber-btn', '编辑'); edit.type = 'button'; edit.dataset.readonlyExempt = '1';
        edit.addEventListener('click', () => { if (!editable) document.getElementById('cfg-edit')?.click(); });
        const reload = element('button', 'cyber-btn advanced-reload', '重载已保存项'); reload.type = 'button'; reload.hidden = true;
        reload.addEventListener('click', () => reloadGroup(group));
        footer.append(state, edit, button, reload); body.append(footer); section.append(body); pane.append(section);
        sections.set(group, { section, grid, status: state, button, reload, edit, countBadge, summaryStatus });
    }
    function render(data, reset = false, savedGroup = null) {
        revision = data.revision;
        for (const [group, info] of Object.entries(data.groups)) if (!sections.has(group)) makeSection(group, info);
        // 若某个配置分类下仅有 1 个高级分组，强制默认展开（避免孤立折叠栏）
        const groupsPerTab = new Map();
        for (const [group, info] of Object.entries(data.groups)) {
            if (!groupsPerTab.has(info.tab)) groupsPerTab.set(info.tab, []);
            groupsPerTab.get(info.tab).push(group);
        }
        for (const groupList of groupsPerTab.values()) {
            if (groupList.length === 1) {
                const onlySec = sections.get(groupList[0])?.section;
                if (onlySec) onlySec.open = true;
            }
        }
        for (const setting of data.settings) {
            if (!sections.has(setting.group)) continue;
            let field = fields.get(setting.key);
            if (!field) {
                const label = element('label', 'cfg-item');
                const caption = element('span', 'stat-label', setting.label);
                const control = element(setting.type === 'boolean' || setting.type === 'select' ? 'select' : setting.type === 'json' ? 'textarea' : 'input', 'cyber-input');
                if (setting.key === aiLimitKey) {
                    label.classList.add('ai-slot-target');
                }
                control.id = `advanced-${setting.key}`;
                if (control.tagName === 'SELECT') {
                    for (const value of setting.type === 'boolean' ? ['true', 'false'] : setting.options) {
                        const option = element('option', '', setting.optionLabels?.[value] || (value === 'true' ? '开启' : value === 'false' ? '关闭' : value)); option.value = value; control.append(option);
                    }
                } else {
                    if (setting.type === 'json') control.rows = 6;
                    else control.type = setting.type === 'number' ? 'number' : 'text';
                    if (setting.type === 'number') { control.min = setting.min; control.max = setting.max; control.step = (setting.integer || setting.key === aiLimitKey) ? '1' : 'any'; }
                    control.placeholder = setting.defaultValue === '' ? '留空继承默认行为' : setting.defaultValue;
                }
                label.title = `${setting.help} 生效方式：${setting.effect === 'reload' ? '保存后可线上重载' : '保存后需重启服务'}。${setting.effectNote || ''}。配置键：${setting.key}。`;
                const effect = element('small', 'advanced-setting-effect');
                label.append(caption, control, effect); sections.get(setting.group).grid.append(label);
                field = { control, effect, setting, saved: setting.value }; fields.set(setting.key, field);
                control.addEventListener('input', () => refreshGroup(setting.group));
                control.addEventListener('change', () => refreshGroup(setting.group));
                control.value = setting.value;
            }
            // A response for one group must preserve unsaved edits in every other group.
            if (reset || savedGroup === setting.group || field.control.value === field.saved) field.control.value = setting.value;
            field.saved = setting.value; field.setting = setting;
            const action = setting.effect === 'reload' ? '线上重载' : '重启服务';
            field.effect.textContent = setting.pendingRestart ? `待${action} · 当前加载：${setting.activeValue || '自动 / 继承'}` : `保存后需${action}`;
            if(setting.key==='MARKET_DISCOVERY_QUALITY'){
                const note=element('small','advanced-setting-effect','质量优先需要共享采集、开放发现和分层扫描。');
                if (!field.note){field.control.parentElement.append(note);field.note=note;}
            }
            if (setting.key === 'MARKET_DISCOVERY_MODE') {
                const modeLabelsEn = { legacy: 'Legacy', shadow: 'Shadow', shared: 'Shared feeds' };
                const showEffect = () => {
                    const current = field.setting.activeValue || 'legacy';
                    const en = document.documentElement.lang.startsWith('en');
                    const restart = [current, field.control.value].includes('shared');
                    const label = en
                        ? (modeLabelsEn[current] || current)
                        : (field.setting.optionLabels?.[current] || current);
                    const hint = restart ? (en ? 'Restart required' : '需重启服务') : (en ? 'Reload required' : '需线上重载');
                    field.effect.textContent = (en ? 'Active · ' : '当前生效 · ') + label +
                        (current === field.control.value ? '' : '　' + hint);
                };
                field.control.onchange = showEffect;
                if (!field.localeBound) {
                    window.addEventListener('quant:locale', showEffect);
                    field.localeBound = true;
                }
                showEffect();
            }
            if (setting.effect === 'reload') sections.get(setting.group).reload.hidden = false;
        }
        updateAiLimit();
        for (const group of sections.keys()) refreshGroup(group);
        syncDisabled();
    }
    async function request(options, suffix = "") {
        const token = sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token');
        if (!token) throw new Error('请先登录');
        const response = await fetch('/api/config/advanced' + suffix, { ...options, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.message || '配置请求失败');
        return data;
    }
    async function load() {
        const token = sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token');
        if (loading || saving || !token) return;
        loading = true; syncDisabled();
        try { render(await request(), true); }
        catch (error) { window.monitor?.showToast('CONFIG', `启动配置加载失败：${error.message}`, 'error'); for (const group of sections.keys()) status(group, error.message, true); }
        finally { loading = false; syncDisabled(); }
    }
    async function save(group) {
        if (!editable || saving || loading) return;
        const updates = {};
        for (const [key, field] of fields) {
            if (field.setting.group !== group || field.control.value === field.saved) continue;
            if (!field.control.reportValidity()) return;
            updates[key] = field.control.value;
        }
        if (!Object.keys(updates).length) { refreshGroup(group); return; }
        saving = true; syncDisabled(); status(group, '正在保存…');
        try {
            const data = await request({ method: 'POST', body: JSON.stringify({ updates, revision }) });
            render(data, false, group);
            window.monitor?.showToast('CONFIG', '已保存，请按标注重载或重启生效', 'success');
        } catch (error) { status(group, `保存失败：${error.message}`, true); }
        finally { saving = false; syncDisabled(); }
    }
    async function reloadGroup(group) {
        if (!editable || saving || loading) return;
        saving = true; syncDisabled(); status(group, '重载中…');
        try {
            render(await request({method: 'POST', body: JSON.stringify({revision, group})}, '/reload'));
            window.dispatchEvent(new CustomEvent('quant:config-updated', { detail: { source: 'advanced-reload', group } }));
        }
        catch (error) { status(group, `重载失败：${error.message}`, true); }
        finally { saving = false; syncDisabled(); }
    }
    window.addEventListener('quant:config-updated', (ev) => {
        if (ev?.detail?.source === 'advanced-reload') return;
        if (sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token')) void load();
    });
    window.AdvancedSettings = { load, setEditable(value) { editable = value; syncDisabled(); } };
})();
