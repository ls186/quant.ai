(() => {
	const el = (id) => document.getElementById("portfolio-" + id);
	if (!el("panel")) return;
	const bind = (...args) => window.QuantI18n.bind(...args);
	const labels = {
		riskPercent: "组合单笔风险（%）",
		costBps: "往返费用与滑点（基点）",
		maxSpreadBps: "最大点差（基点）",
		tradeLoss: "单笔损失上限 (USDT)",
		accountLoss: "账户风险预算 (USDT)",
		aiLoss: "AI 风险预算 (USDT)",
		dailyLoss: "日内损失预算 (USDT)",
		groupLoss: "相关组风险预算 (USDT)",
		strategyLoss: "组合策略风险预算 (USDT)",
		grossLimit: "总名义敞口上限 (USDT)",
		sideLimit: "单方向名义敞口上限 (USDT)",
		symbolLimit: "单币名义敞口上限 (USDT)",
		marginLimit: "单笔保证金上限 (USDT)",
		leverage: "组合杠杆上限（1–3 倍）",
		ttlSeconds: "组合计划有效期（秒）",
	};
	const fields = {};
	const budgetKeys=["riskPercent","tradeLoss","accountLoss","aiLoss","dailyLoss","groupLoss","strategyLoss","marginLimit"];
	let saved=null;
	const node = (tag, key, values) => {
		const n = document.createElement(tag);
		if (key) bind(n, key, values);
		return n;
	};
	const fieldBounds = {
		riskPercent: { min: "0.01", max: "2", step: "0.01" },
		costBps: { min: "1", max: "200", step: "0.5" },
		maxSpreadBps: { min: "0.1", max: "100", step: "0.1" },
		tradeLoss: { min: "0.01", max: "1000000000", step: "any" },
		accountLoss: { min: "0.01", max: "1000000000", step: "any" },
		aiLoss: { min: "0.01", max: "1000000000", step: "any" },
		dailyLoss: { min: "0.01", max: "1000000000", step: "any" },
		groupLoss: { min: "0.01", max: "1000000000", step: "any" },
		strategyLoss: { min: "0.01", max: "1000000000", step: "any" },
		grossLimit: { min: "0.01", max: "1000000000", step: "any" },
		sideLimit: { min: "0.01", max: "1000000000", step: "any" },
		symbolLimit: { min: "0.01", max: "1000000000", step: "any" },
		marginLimit: { min: "0.01", max: "1000000000", step: "any" },
		leverage: { min: "1", max: "3", step: "1" },
		ttlSeconds: { min: "15", max: "300", step: "1" },
	};
	for (const [key, label] of Object.entries(labels)) {
		const item = node("label"),
			title = node("span"),
			titleText = node("span", label),
			input = node("input");
		const bounds = fieldBounds[key] || { min: "0.01", step: "any" };
		item.className = "cfg-item";
		title.className = "stat-label";
		title.append(titleText);
		input.className = "cyber-input";
		input.id = "portfolio-" + key;
		input.type = "number";
		input.min = bounds.min;
		if (bounds.max) input.max = bounds.max;
		input.step = bounds.step;
		input.required = true;
		fields[key] = input;
		item.append(title, input);
		el(budgetKeys.includes(key)?"budgets":"fields").append(item);
	}
	let epoch = null,
		busy = false,
		executionAvailable = false,
		executionNetwork = "testnet",
		executionPhrase = "确认启用组合测试网执行",
		lastCycles = null;
	const cycleCache = new Map();
	const modeLabels = { execute: "组合执行", shadow: "影子模式", legacy: "传统模式" };
	const statusLabels = {
		planning: "评估中", validated: "已校验", reserved: "已预留", sending: "发单中",
		settled: "已结清", released: "已释放", uncertain: "待核验", rejected: "已拒绝",
		reviewed: "已评估", shadow: "影子模式", reviewing: "评估中", check_required: "待核验", expired: "已过期",
	};
	const readonly = () =>
		document.getElementById("tab-config")?.dataset?.configReadonly === "1";
	let adaptBusy = false, adaptation = null;
	let expBusy = false, experience = null;
	const expToken = () => sessionStorage.getItem("auth_token") || localStorage.getItem("auth_token") || "";
	function renderExperience() {
		if (!el("exp-title")) return;
		if (!experience) return;
		const t = window.QuantI18n.t;
		const cap = experience.hardCap || 12;
		const standing = experience.standing || [];
		const pending = experience.pendingApproval || [];
		const backups = experience.backups || [];
		const ledger = experience.recentLedger || [];
		const modeText = { off: "关闭", ask: "需审批", auto: "自动晋升" }[experience.mode] || "关闭";

		const badge = el("exp-cap-badge");
		if (badge) {
			badge.textContent = `${standing.length} / ${cap}`;
			badge.dataset.tone = standing.length >= cap ? "warn" : "ok";
		}
		if (el("exp-mode")) el("exp-mode").value = experience.mode || "off";
		bind(el("exp-status"), "当前模式：{mode} · 常驻 {s}/{cap} · 待审批 {p} · 候选 {c} · 事实账本 {l} 条", {
			mode: t(modeText),
			s: standing.length,
			cap,
			p: pending.length,
			c: (experience.candidates || []).length,
			l: ledger.length,
		});

		const rbRow = el("exp-rollback-row");
		const rbSel = el("exp-backup-select");
		if (rbRow && rbSel) {
			rbSel.replaceChildren();
			if (backups.length) {
				rbRow.hidden = false;
				for (const b of backups) {
					const opt = document.createElement("option");
					opt.value = b.id;
					const ts = new Date(b.createdAt).toLocaleString(document.documentElement.lang || "zh-CN", { hour12: false });
					opt.textContent = `${ts} · ${b.lessonCount} ${t("条教训")} (${b.id.slice(-6)})`;
					rbSel.append(opt);
				}
			} else {
				rbRow.hidden = true;
			}
		}

		const renderLessonGroup = (hostId, heading, items, allowApprove) => {
			const host = el(hostId);
			if (!host) return;
			host.replaceChildren();
			if (!items.length) {
				host.hidden = true;
				return;
			}
			host.hidden = false;
			host.append(node("strong", heading));
			for (const item of items) {
				const row = document.createElement("div");
				row.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;margin-top:6px;border:1px solid rgba(148,163,184,0.22);border-radius:6px;";
				const info = document.createElement("div");
				info.style.cssText = "flex:1 1 240px;min-width:0;";
				const ttl = document.createElement("div");
				ttl.style.fontWeight = "600";
				ttl.textContent = `${item.title} (${item.occurrenceCount30d}/${item.distinctTasks30d})`;
				const rule = document.createElement("small");
				rule.style.opacity = "0.85";
				rule.textContent = `${item.ruleText} [${item.applicability}]`;
				info.append(ttl, rule);
				const acts = document.createElement("div");
				acts.style.cssText = "display:flex;gap:6px;flex-shrink:0;";
				if (allowApprove) {
					const okBtn = node("button", "审批晋升");
					okBtn.type = "button";
					okBtn.dataset.expAction = "approve";
					okBtn.className = "cyber-btn";
					okBtn.style.cssText = "margin:0;height:32px;padding:0 10px;";
					okBtn.disabled = busy || expBusy || readonly() || standing.length >= cap;
					okBtn.onclick = () => void mutateExperience("approve", item.id, item.title);
					acts.append(okBtn);
				}
				const archBtn = node("button", "归档");
				archBtn.type = "button";
				archBtn.className = "cyber-btn btn-muted";
				archBtn.style.cssText = "margin:0;height:32px;padding:0 10px;";
				archBtn.disabled = busy || expBusy || readonly();
				archBtn.onclick = () => void mutateExperience("archive", item.id, item.title);
				acts.append(archBtn);
				row.append(info, acts);
				host.append(row);
			}
		};

		renderLessonGroup("exp-pending", "待审批晋升教训", pending, true);
		renderLessonGroup("exp-standing", "已生效常驻经验指令", standing, false);

		const ledWrap = el("exp-ledger-wrap");
		const ledHost = el("exp-ledger");
		if (ledWrap && ledHost) {
			ledHost.replaceChildren();
			if (!ledger.length) {
				ledWrap.hidden = true;
			} else {
				ledWrap.hidden = false;
				for (const entry of ledger.slice(0, 8)) {
					const p = document.createElement("div");
					p.style.cssText = "font-size:12px;padding:4px 0;border-bottom:1px dashed rgba(148,163,184,0.18);";
					const dR = entry.deltaR != null ? ` (${entry.deltaR >= 0 ? "+" : ""}${Number(entry.deltaR).toFixed(2)}R)` : "";
					p.textContent = `${entry.symbol || "--"} · ${entry.action || "--"}${dR} · ${entry.outcome}`;
					ledHost.append(p);
				}
			}
		}
		if (window.QuantI18n?.apply && el("experience-box")) window.QuantI18n.apply(el("experience-box"));
	}

	async function loadExperience(token) {
		if (expBusy || !el("experience-box")) return;
		expBusy = true;
		lock();
		try {
			const tk = token || expToken();
			const r = await fetch("/api/decision-dispatch/portfolio/experience", {
				headers: tk ? { Authorization: "Bearer " + tk } : {},
			});
			const data = await r.json();
			if (!r.ok || !data.success) throw Error(data.message || "load_failed");
			experience = data;
			renderExperience();
		} catch {
			if (el("exp-status")) bind(el("exp-status"), "经验自进化状态暂不可用，请点击刷新重试。");
		} finally {
			expBusy = false;
			lock();
		}
	}

	async function mutateExperience(action, idOrValue, titleHint = "") {
		if (expBusy || readonly()) return;
		const t = window.QuantI18n.t;
		if (action === "approve") {
			const ok = await window.QuantUI?.Modal?.confirm?.({
				title: t("确认晋升常驻经验指令"),
				message: `${t("确认将以下教训晋升为 AI 组合常驻指令？")}「${titleHint}」`,
				tone: "warning",
			});
			if (!ok || readonly()) return;
		} else if (action === "rollback") {
			const ok = await window.QuantUI?.Modal?.confirm?.({
				title: t("确认回滚经验教训库"),
				message: t("将恢复教训库至所选历史备份快照（不可变事实账本不受影响），是否继续？"),
				tone: "warning",
			});
			if (!ok || readonly()) return;
		} else if (action === "consolidate") {
			const ok = await window.QuantUI?.Modal?.confirm?.({
				title: t("整理并备份经验库"),
				message: t("整理前将自动创建完整备份快照，并归档超过 60 天未复现的陈旧候选，是否继续？"),
				tone: "default",
			});
			if (!ok || readonly()) return;
		}
		expBusy = true;
		lock();
		try {
			const tk = expToken();
			let url = "/api/decision-dispatch/portfolio/experience";
			let method = "POST";
			let body;
			if (action === "mode") {
				url += "/mode";
				method = "PUT";
				body = JSON.stringify({ mode: idOrValue });
			} else if (action === "approve") {
				url += `/lessons/${encodeURIComponent(idOrValue)}/approve`;
			} else if (action === "archive") {
				url += `/lessons/${encodeURIComponent(idOrValue)}/archive`;
			} else if (action === "distill") {
				url += "/distill";
			} else if (action === "consolidate") {
				url += "/consolidate";
			} else if (action === "rollback") {
				url += "/rollback";
				body = JSON.stringify({ backupId: idOrValue });
			}
			const r = await fetch(url, {
				method,
				headers: {
					...(tk ? { Authorization: "Bearer " + tk } : {}),
					...(body ? { "Content-Type": "application/json" } : {}),
				},
				body,
			});
			const data = await r.json().catch(() => ({}));
			if (!r.ok || !data.success) throw Error(data.message || t("经验治理操作失败"));
			experience = data;
			renderExperience();
			if (action === "distill" && data.distill) {
				window.monitor?.showToast?.(
					t("AI 经验治理"),
					t("扫描账本 {n} 条 · 命中聚类 {c} 组 · 新增观测 {a} 条", {
						n: data.distill.scannedLedgerCount ?? 0,
						c: data.distill.clustersMatched ?? 0,
						a: data.distill.observationsAdded ?? 0,
					}),
					"success",
				);
			} else {
				window.monitor?.showToast?.(t("AI 经验治理"), t("操作已完成并刷新经验库"), "success");
			}
		} catch (e) {
			window.monitor?.showToast?.(t("AI 经验治理"), e.message || t("操作失败"), "error");
			if (el("exp-status")) el("exp-status").textContent = e.message || t("操作失败");
		} finally {
			expBusy = false;
			lock();
		}
	}

	if (el("exp-save-mode")) el("exp-save-mode").onclick = () => void mutateExperience("mode", el("exp-mode")?.value || "off");
	if (el("exp-distill")) el("exp-distill").onclick = () => void mutateExperience("distill");
	if (el("exp-consolidate")) el("exp-consolidate").onclick = () => void mutateExperience("consolidate");
	if (el("exp-rollback")) el("exp-rollback").onclick = () => void mutateExperience("rollback", el("exp-backup-select")?.value || "");
	if (el("exp-refresh")) el("exp-refresh").onclick = () => void loadExperience();
	function renderAdaptation() {
		if (!adaptation) return;
		const {state:st, recentPerformance:perf={}} = adaptation;
		const k = st.championKnobs, ch = st.challenger;
		const t = window.QuantI18n.t;
		const bias = {balanced:"均衡执行",prefer_gtx:"优先 GTX 挂单",prefer_ioc:"优先 IOC 成交"};
		bind(el("adapt-title"),tr=>tr("策略调整 v{v}",{v:st.championVersion})+" · "+tr(st.autoPromote?"自动切换已开启":"仅观察"));
		el("adapt-knobs").textContent = t("风险系数 {scale} · {bias} · 兜底止盈 {tp}R",{
			scale:num(k.riskScale,2),bias:t(bias[k.executionBias] || "均衡执行"),tp:k.fallbackTpR
		})+" · "+t("保本 {be}R · 减仓 {reduce}R · 全平 {close}R · 加仓 {add}",{
			be:k.breakevenMinR,reduce:k.profitReduceMinR,close:k.profitCloseMinR,add:k.pyramidAddEnabled?k.pyramidAddMinR+"R":t("不加仓")
		});
		el("adapt-shadow").textContent = ch
			? t("影子验证 {n}/{min} · 候选策略 {next}R · 当前策略 {current}R · 差值 {delta}R",{
				n:ch.shadowEvaluations,min:ch.minShadowSamples,next:num(ch.challengerShadowR,2),current:num(ch.championShadowR,2),
				delta:num(ch.challengerShadowR-ch.championShadowR,2)})
			: t(perf.sampleSufficient?"近 14 天样本 {n}/{min} · 等待新方案":"近 14 天样本 {n}/{min} · 样本不足，保持当前参数",
				{n:perf.totalEvidence??0,min:perf.minRequiredSamples??20});
		const reason=ch?.rationale || adaptation.events?.[0]?.reason;
		el("adapt-audit").hidden=!reason;
		el("adapt-reason").textContent=reason || "";
		el("adapt-toggle").hidden=false;
		el("adapt-toggle").textContent=t(st.autoPromote?"关闭自动切换":"开启自动切换");
		el("adapt-rollback").hidden=!st.previousChampionKnobs;
	}
	async function loadAdaptation(token, action) {
		if (adaptBusy || (action && (readonly() || !adaptation || busy || !epoch))) return;
		adaptBusy=true;
		lock();
		try {
			const toggle=action==="config";
			if (action && (!toggle || !adaptation.state.autoPromote)) {
				const message=text(toggle?"影子验证通过后，允许系统自动切换策略参数？":"确认恢复上一版策略参数？");
				if (!await window.QuantUI?.Modal?.confirm?.({message,tone:"warning"}) || readonly() || busy || !epoch) return;
			}
			const r=await fetch("/api/decision-dispatch/portfolio/adaptation"+(action?"/"+action:""),{
				method:toggle?"PUT":action?"POST":"GET",
				headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
				body:toggle?JSON.stringify({autoPromote:!adaptation.state.autoPromote}):undefined
			});
			const data=await r.json();
			if (!r.ok || !data.success || !data.state?.championKnobs) throw Error();
			adaptation=data;
			renderAdaptation();
			el("adapt-toggle").onclick=()=>loadAdaptation(localStorage.getItem("auth_token") || token,"config");
			el("adapt-rollback").onclick=()=>loadAdaptation(localStorage.getItem("auth_token") || token,"rollback");
		} catch {
			adaptation=null;
			bind(el("adapt-title"),action?"策略设置更新失败，请重新读取。":"策略设置暂不可用，请重新读取。");
			el("adapt-knobs").replaceChildren();
			el("adapt-shadow").replaceChildren();
			el("adapt-audit").hidden=el("adapt-toggle").hidden=el("adapt-rollback").hidden=true;
		} finally { adaptBusy=false; lock(); }
	}
	function lock() {
		for (const button of [el("adapt-toggle"),el("adapt-rollback")])
			button.disabled=busy || adaptBusy || !adaptation || !epoch || readonly();
		for (const item of [el("exp-mode"), el("exp-save-mode"), el("exp-distill"), el("exp-consolidate"), el("exp-backup-select"), el("exp-rollback")].filter(Boolean))
			item.disabled = busy || expBusy || readonly();
		if (el("exp-refresh")) el("exp-refresh").disabled = expBusy;
		const standingFull = Boolean(experience && (experience.standing || []).length >= (experience.hardCap || 12));
		for (const btn of document.querySelectorAll("#portfolio-exp-pending button, #portfolio-exp-standing button")) {
			const isApprove = btn.dataset.expAction === "approve";
			btn.disabled = busy || expBusy || readonly() || (isApprove && standingFull);
		}
		for (const item of [...Object.values(fields), el("mode"), el("save-budget"), el("save"), el("resting"), el("controlledA"), el("waitRecheck"), el("counterfactualRecall")].filter(Boolean))
			item.disabled = busy || !epoch || readonly();
		if(readonly())bind(el("budget-status"),"请先点击配置页的编辑按钮。");
		el("trigger").disabled = busy || !epoch || readonly() || el("mode").value === "legacy";
		el("mode").querySelector('[value="execute"]').disabled =
			!executionAvailable;
		el("load").disabled = el("reload").disabled = busy;
	}
	const text = key => window.QuantI18n.t(key);
	const sourceLabels = { periodic:"周期评估", scanner:"扫描触发", review:"持仓复核", recheck:"重评触发" };
	const codes = {
		...statusLabels, ...sourceLabels,
		unfilled:"委托未成交", cross_engine_positions_read_failed:"跨引擎持仓读取失败",
		position_read_failed:"持仓读取失败", position_valuation_failed:"持仓估值失败",
		review_only:"本轮仅复核已有仓位，开仓权限以其他轮次为准", event_risk:"市场事件限制", group:"相关组预算不足",
		group_data_missing:"相关性样本不足，保守合组", wait_scope:"超出重评范围",
		open:"挂单中", resting:"挂单中", cancelled:"已撤单", partially_filled:"部分成交", filled:"已成交", failed:"失败",
		portfolio_execution_unavailable:"组合执行不可用或执行前校验未通过",
		portfolio_audit_failed:"组合审计写入失败", portfolio_shadow:"影子模式已记录",
		portfolio_resting:"组合限价挂单已提交", portfolio_review:"持仓复核已完成",
		portfolio_unbound_evidence:"快照或证据编号不匹配，计划未通过校验",
		portfolio_invalid_plan:"模型返回的计划格式无效", portfolio_provider_failed:"模型请求失败",
		portfolio_output_truncated:"模型输出被截断", portfolio_entry_blocked:"开仓受组合规则限制",
		portfolio_review_scope:"持仓复核范围不匹配", portfolio_candidate_scope:"候选范围不匹配",
		portfolio_order_scope:"挂单复核范围不匹配", portfolio_entry_method:"挂单价格或权限无效",
		portfolio_entry_method_disabled:"组合挂单方式未启用", portfolio_entry_limit_invalid:"挂单入场价无效",
		portfolio_entry_budget:"开仓超出风控预算", portfolio_exit_evidence:"平仓依据不满足要求",
		portfolio_invalid_wait:"等待复评参数无效", portfolio_invalid_review_rule:"持仓复核规则无效",
		portfolio_selection_conflict:"候选选择冲突", portfolio_stale_plan:"组合计划已过期",
		portfolio_changed:"组合配置已变更", portfolio_exit_changed:"平仓前持仓状态已变化",
		portfolio_inventory_changed:"账本与持仓已变化",
		no_eligible_entry:"无合格候选", no_actionable_review:"持仓正常免调模型", receipt_pending:"回执待核验", entry_denied:"开仓被拒绝",
		portfolio_cancel:"组合决定撤单", portfolio_reprice:"已撤单，等待重新报价", ttl_expired:"挂单到期",
		structure_invalidated:"入场结构失效", price_ran_away:"偏离挂单价格", portfolio_disabled:"组合挂单已停用",
		inventory_mismatch:"账本与交易所持仓不一致", quant_pending:"量化存在待确认委托",
		action_pending:"存在待确认仓位操作", daily_loss_unknown:"日内亏损数据暂不可用",
		stale_account:"账户快照已过期", account_blocked:"账户禁止开新仓",
		count_mismatch:"持仓数量校验不一致", unverified_order:"存在未核验挂单",
		paused:"已暂停开仓", invalid_budget:"预算配置无效", account_slots:"账户总持仓名额已满",
		ai_slots:"AI 持仓名额已满", symbol_occupied:"该标的已有持仓或挂单", occupied:"已有持仓或挂单",
		leverage:"可用杠杆不足", minimum_order:"低于最小下单量", rounding:"数量步长取整后无效",
		trade:"单笔损失预算不足", account:"账户风险预算不足", daily:"日内损失预算不足",
		strategy:"组合策略风险预算不足", safety:"安全亏损余量不足", available:"可用保证金不足",
		margin:"超出单笔保证金上限", gross:"总名义敞口预算不足", side:"同方向敞口预算不足",
		symbol:"单币敞口预算不足", market_unverified:"行情未核验", missing_market:"缺少行情数据",
		overextended:"短线过延防追单", htf_exhausted:"大周期顶底衰竭", index_symbol:"指数标的排除",
		adverse_funding:"资金费率严重不利", funding:"资金费率复核",
		portfolio_funding_bleed:"资金费率失血退出", portfolio_momentum_decay:"持仓动量衰退退出",
		signal_read_only:"仅读复核不触发开仓", shortlist:"未进入候选前列", check_failed:"风控校验未通过",
		book_changed:"下单前账户或盘口已变化", event_blocked:"市场事件窗口禁止下单",
		price_changed:"下单前行情偏离过大", budget_changed:"下单前风险预算已变化",
		strategy_changed:"下单前策略状态已变化", lease_required:"缺少执行锁租约",
		request_changed:"下单请求状态已变化", closed_after_fill:"成交后仓位已平仓",
		cycle_consumed:"该决策轮次已执行", exit_consumed:"平仓指令已执行",
		execution_scope_changed:"执行范围已变化", unbound_entry:"开仓计划与候选不匹配",
		risk_writer_busy:"风控写入锁正忙", risk_reservation_pending:"存在待结清风控预留",
		expired_before_send:"发单前计划已过期", pending_reconciliation:"待对账恢复",
		dispatch_required:"需要通过统一调度执行", periodic_disabled:"周期评估已关闭",
		invalid_portfolio_event:"扫描事件已过期或无效",
		keep:"保留", cancel:"撤单", reprice:"撤单后重新评估", hold:"持有", reduce:"减仓", close:"平仓",
		tighten_stop:"收紧止损", add:"浮盈加仓",
		add_profit_below_threshold:"浮盈低于策略门槛，已取消加仓", protection_pending:"持仓保护待核验", add_profit_below_1r:"浮盈不足 1R，已取消加仓",
		portfolio_position_changed:"持仓已变化，请重新评估",
		review_position_changed:"评估期间仓位已变化，已跳过执行",
		breakeven:"保本位", lock_0_5r:"锁+0.5R", lock_1r:"锁+1R",
		portfolio_profit_take:"浮盈分批止盈", portfolio_profit_close:"高浮盈主动全平",
		stop_not_tighter:"止损未收紧", stop_unverified:"止损未核验", execution_busy:"执行锁正忙",
		select:"选中", wait:"等待复评", reject:"跳过", relative_strength:"相对强度", spread:"价差",
		liquidity:"流动性", budget:"预算限制", no_slot:"无可用名额", same_risk_group:"相关风险集中",
		trend_conflict:"趋势冲突", insufficient_evidence:"证据不足", risk:"风险限制", structure:"价格结构", cost:"成本",
		normal:"正常", defensive:"防守", pause:"暂停开仓", account_halt:"账户熔断", market_coverage:"行情覆盖不足",
		resting_pending:"存在待核验挂单", pending_order:"存在未知挂单", unverified_position:"持仓保护待核验",
		quant:"量化", ai:"组合 AI", manual:"手动", equity_perp:"美股永续", unknown:"未知", long:"做多", short:"做空",
	};
	const label = key => {
		if (!key) return "—";
		if (Object.hasOwn(codes, key)) return text(codes[key]);
		if (typeof key === "string") {
			if (key.startsWith("portfolio_uncertain:")) return text("组合执行待核验");
			if (key.startsWith("portfolio_exit:")) return text("平仓待核验");
			const base = key.split(":")[0];
			if (base && Object.hasOwn(codes, base)) return text(codes[base]);
			if (key.startsWith("portfolio_entry_")) return window.QuantUI?.executionLabel?.(key) || text(codes.portfolio_entry_blocked);
		}
		return window.QuantUI?.executionLabel?.(key) || String(key);
	};
	const num = (v,d=4) => Number.isFinite(v) ? v.toLocaleString(document.documentElement.lang,{maximumFractionDigits:d,useGrouping:false}) : "—";
	const usd = (v) => {
		if (!Number.isFinite(v)) return "—";
		const abs = Math.abs(v);
		const d = abs > 0 && abs < 1 ? 3 : 2;
		return v.toLocaleString(document.documentElement.lang,{minimumFractionDigits:2,maximumFractionDigits:d,useGrouping:false});
	};
	const at = ms => Number.isFinite(ms) ? new Date(ms).toLocaleString(document.documentElement.lang,{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}) : "—";
	function part(tag, cls, value) {
		const n = node(tag);
		n.className = cls;
		n.textContent = value;
		n.setAttribute("translate","no");
		return n;
	}
		let study;
	function renderStudy(data) {
		const box=el("study"), counts=data.counts;
		const open=box.querySelector("details")?.open;
		box.replaceChildren(part("h4","",text("复盘时间")+" · "+at(data.now)),
			node("p","近 24 小时，最多 48 轮。仅统计有可用预算且允许开仓的执行轮次。"));
		function metrics(title,pairs) {
			const row=node("div");
			row.className="ph-stages";
			if(title) row.append(part("strong","",text(title)));
			for(const [name,value] of pairs){
				const cell=part("span","",text(name));
				cell.append(part("b","",num(value,2)));
				row.append(cell);
			}
			box.append(row);
		}
		metrics("",[["可开仓轮次",counts.eligible],["防守轮次",counts.defensive],["已选开仓轮次",counts.selected],
			["排除持仓复核",counts.review],["其他限制或无有效计划",counts.invalid+counts.blocked]]);
		const reasons=new Map();
		for(const row of data.rows)reasons.set(row.reason,(reasons.get(row.reason)||0)+1);
		if(reasons.size){
			const summary=[...reasons].sort((a,b)=>b[1]-a[1]).map(([k,v])=>label(k)+" × "+v);
			box.append(part("p","",text("模型未选原因")+" · "+summary.join("  /  ")));
			if(reasons.has("budget"))box.append(node("p","初始预算已通过，但模型仍以预算为由等待或拒绝。请核对防守姿态与最终定仓限制。"));
		}
		const observations=[...data.rows,...(data.picks||[])].sort((a,b)=>b.asOf-a.asOf);
		for(const [title,rows] of [
			["全部未选候选",data.rows],["规则首选未入场",data.rows.filter(x=>x.baseline)],
			["模型选中（不代表成交）",observations.filter(x=>x.action==="select")],
			["全部规则首选",observations.filter(x=>x.baseline)],
			["等待重评候选",observations.filter(x=>x.source==="recheck")],
		]) {
			const a=rows.map(x=>x.bps).filter(Number.isFinite).sort((a,b)=>a-b);
			const n=a.length;
			metrics(title,[["有效样本",n],["净变动为正",a.filter(x=>x>0).length],
				["均值（基点）",n?a.reduce((s,v)=>s+v,0)/n:null],
				["中位数（基点）",n?(a[Math.floor(n/2)]+a[Math.floor((n-1)/2)])/2:null],
				["尚未满一小时",rows.filter(x=>x.state==="pending").length],
				["行情不足或入场失效",rows.filter(x=>x.state==="missing").length]]);
		}
		box.append(node("p","决策完成后下一根 5 分钟 K 线开盘起算，观察 1 小时，计入原止损、点差与配置成本。未模拟撮合或资金费，不能视为实际收益。"),
			node("p","每轮最多一个规则首选。候选可能重复，样本少时无法判断是否过于保守。"));
		const details=node("details");
		details.open=!!open;
		details.append(node("summary","查看逐项结果"));
		for (const x of observations){
			const row=node("div");
			row.className="ph-result";
			row.append(part("span","",at(x.asOf)+" · "+label(x.source)),
				part("b","",x.symbol+" "+label(x.side)+(x.baseline?" · "+text("规则首选"):"")),
				part("span","",label(x.action)+" · "+label(x.reason)),
				part("span",x.bps>0?"positive":x.bps<0?"negative":"",
					x.state==="scored"?num(x.bps,2)+" "+text("基点"):text(x.state==="pending"?"尚未满一小时":"行情不足或入场失效")));
			details.append(row);
		}
		box.append(details);
	}
	el("assess").addEventListener("click",async()=>{
		const token=window.TradingAuditUI?.getAuthToken?.();
		if(!token)return;
		el("assess").disabled=true;
		study=null;
		el("study").replaceChildren(node("p","正在读取已收盘行情"));
		try{
			const r=await fetch("/api/decision-dispatch/portfolio/abstention",{headers:{Authorization:"Bearer "+token}});
			const data=await r.json();
			if(!r.ok || !data.success)throw Error();
			renderStudy(data);
			study=data;
		}catch{el("study").replaceChildren(node("p","复盘数据暂不可用"));}
		finally{el("assess").disabled=false;}
	});
	function budgetChanges() {
		return saved ? budgetKeys.filter(k=>Number.isFinite(fields[k].valueAsNumber) && saved[k]!==fields[k].valueAsNumber)
			.map(k=>text(labels[k])+"  "+num(saved[k])+" → "+num(fields[k].valueAsNumber)) : [];
	}
	function previewBudget() {
		const changes=budgetChanges();
		el("changes").replaceChildren();
		if(changes.length)el("changes").append(node("h4","当前配置 → 修改后"),...changes.map(v=>part("div","",v)));
	}
	el("budgets").addEventListener("input",()=>{el("budget-status").replaceChildren();previewBudget();});
	el("budget").addEventListener("click",()=>{
		window.TradingAuditUI.openConfigPanel("tab-ai-loop","portfolio-panel");
		if(!epoch && !busy)request("load");
		requestAnimationFrame(()=>el("budget-area").scrollIntoView({block:"start"}));
	});
	el("save-budget").addEventListener("click",()=>request("budget"));
	let lastAdmission;
	function renderAdmission(data) {
		lastAdmission = data;
		const box = el("admission");
		box.replaceChildren();
		if (!data) {
			box.append(part("span","",text("放行统计暂不可用")));
			return;
		}
		function stages(title,values,fields) {
			const row = node("div");
			row.className = "ph-stages";
			if (title) row.append(part("strong","",title));
			for (const [key,name] of Object.entries(fields)) {
				const cell = part("span","",text(name));
				cell.append(part("b","",num(values[key],0)));
				row.append(cell);
			}
			box.append(row);
		}
		box.append(part("h4","",text("近 24 小时 · 扫描事件（全策略）")));
		if (data.gates) stages(null,data.gates,{hits:"结构命中",emitted:"信号发出",gradeRejected:"等级拦截"});
		else box.append(part("span","",text("放行统计暂不可用")));
		box.append(part("h4","",text("组合执行 · 按开仓评估轮次统计")));
		for (const row of data.rows.filter(r=>r.source!=="review")) stages(label(row.source),row,{
			cycles:"评估轮次",calls:"模型调用",selected:"选择开仓",intents:"下单意图",receipts:"订单回执",fills:"确认成交"
		});
		const reviews=data.rows.find(r=>r.source==="review");
		if(reviews)box.append(part("p","",text("持仓复核独立统计，不计入开仓评估")+" · "+num(reviews.cycles,0)));
		if (!data.rows.some(r=>r.source!=="review")) box.append(part("span","",text("暂无组合执行轮次")));
	}
	const recheckStates = {
		wait_invalidated:"重评条件失效，已跳过", pending:"重评排队中", running:"重评运行中", completed:"重评任务已完成",
		expired:"重评任务已过期", failed:"重评任务失败，原因待核", interrupted:"重评任务中断",
		skipped:"重评任务已跳过", quote_blocked:"重评任务已结束（报价拦截）", unknown:"重评任务状态未核实",
	};
	function outcomeLabel(c) {
		const a = c.audit;
		if (!a) return label(c.blocks?.includes("daily_loss_unknown") ? "check_required" : c.status);
		const parts = [];
		if (a.issue) parts.push(text("异常待核"));
		if (a.duplicate) parts.push(text("重复开仓回执"));
		if (a.blocked) parts.push(text("风控拦截"));
		if (a.quoteRejection) parts.push(text("开仓未发单"));
		if (a.budgetRejection) parts.push(budgetReason(a.budgetRejection));
		if (a.filled) parts.push(text("开仓成交"));
		if (a.pending) parts.push(text("挂单中"));
		if (a.unfilled) parts.push(text("委托未成交"));
		else if (a.inactive) parts.push(text("已评估未执行"));
		if (a.reservationReleased) parts.push(text("风险预留已释放"));
		if (!parts.length) parts.push(label(c.status));
		if (c.recheckStatus) parts.push(text(recheckStates[c.recheckStatus] || recheckStates.unknown));
		return parts.join(" · ");
	}
	function budgetReason(b) {
		const reason = b.reason === "micro_drift" ? b.limit : b.reason;
		if (reason === "ai") return text("AI 风险预算不足");
		if (reason === "liquidity") return text("盘口深度限制");
		if (reason === "spread") return text("买卖价差超限");
		return reason ? label(reason) : text("预算复核超限");
	}
	function budgetDetail(b) {
		const names = { quantity:"数量上限", available:"可用保证金对应的名义上限",
			gross:"总敞口剩余额度", side:"同向敞口剩余额度", risk:"预计亏损上限" };
		const row = node("div");
		row.className = "ph-reason-row";
		row.append(part("span","ph-inline-label",budgetReason(b)));
		for (const f of b.failures) {
			const actual = Number(f.actual.toPrecision(12)), ceiling = Number(f.ceiling.toPrecision(12));
			const pair = actual > ceiling ? [actual,ceiling] : [f.actual,f.ceiling];
			row.append(part("span","",text(names[f.check])+" "+pair.join(" > ")+(f.check==="quantity" ? "" : " USDT")));
		}
		if (Number.isFinite(b.capacity) && b.capacity >= 0)
			row.append(part("span","",text("一档盘口容量")+" "+num(b.capacity,8)+" USDT"));
		if (Number.isFinite(b.spreadBps))
			row.append(part("span","",text("价差")+" "+num(b.spreadBps,4)+" bps"));
		return row;
	}
	function describe(c) {
		const plan = c.plan;
		const selected = plan?.choices?.find(x => x.action === "select");
		const q = c.candidates?.find(x => x.id === selected?.candidateId)?.quote;
		const exit = plan?.reviews?.find(x=>x.action!=="hold");
		const change = plan?.orderReviews?.find(x=>x.action!=="keep");
		const group = c.audit?.group || (c.blocks?.includes("daily_loss_unknown") ||
			["rejected","failed","uncertain","check_required","expired","released"].includes(c.status)
			? "issue" : c.status==="resting" ? "pending" : "other");
		const nativeLabels=(c.actions||[]).flatMap(a=>{
            try{
                const r=typeof a.receipt==="string"?JSON.parse(a.receipt):a.receipt;
                if(a.status!=="settled" || r?.intentState!=="unfilled")return [];
                const label=window.tradeReceiptLabel(r.state,r.source);
                const symbol=c.holdings?.find(p=>"position:"+p.uid===a.target)?.symbol;
                return label?[[symbol,label].filter(Boolean).join(" ")]:[];
            }catch{return [];}
        });
        const head = nativeLabels.length ? nativeLabels.join(" · ") : q ? [q.symbol,label(q.side),selected.execution==="gtx"?"GTX":"IOC"].join(" · ")
			: exit ? [c.holdings?.find(p=>p.uid===exit.positionUid)?.symbol,label(exit.action)].join(" ")
			: change ? label(change.action) : !plan ? label(c.reason || c.status)
			: plan.preferred==="cash" ? text("保留现金") : text("维持组合");
		const why = [c.reason, ...(c.blocks || []), selected?.reasonCode].filter(Boolean).map(label);
		const note = [...new Set(why)].filter(x=>x!==head).join(" · ") ||
			(!plan && group==="issue" ? text("未生成有效计划") : window.QuantI18n.t("候选 {n} · 持仓 {h}",{n:c.candidates?.length||0,h:c.holdings?.length||0}));
		return {head,note,group};
	}
	function detail(c,box) {
		const wrap=node("div"); wrap.className="ph-body";
		const a=c.account || {}, t=c.totals || {}, plan=c.plan, policy=c.policy;
        const dailyUnknown=c.blocks?.includes("daily_loss_unknown");
		const badge=(cls,val,title)=>{
			const b=part("span","ph-badge "+(cls||""),val);
			if(title) b.title=title;
			return b;
		};

		/* 1. Top Overview Strip: Decision Meta/Reasons + Account KPIs */
		const overview=node("div"); overview.className="ph-overview";
		const verdictBox=node("div"); verdictBox.className="ph-verdict-box";
		const metaRow=node("div"); metaRow.className="ph-meta-row";
		metaRow.append(
			badge("is-muted",label(c.source)),
			badge("is-muted",text(modeLabels[c.mode]||c.mode)),
			plan
				? badge(plan.stance==="normal"?"is-ok":plan.stance==="defensive"?"is-warn":"is-danger",text("风险姿态")+" · "+label(plan.stance))
				: c.status==="planning" ? badge("is-muted",label(c.status)) : badge("is-danger",text("未生成有效计划"))
		);
		if(c.model) metaRow.append(badge("is-mono",c.model+(Number.isFinite(c.usage?.latencyMs)?" · "+num(c.usage.latencyMs,0)+" ms":"")));
		if (c.audit) metaRow.append(badge(c.audit.issue ? "is-danger" : c.audit.blocked ? "is-warn" : "is-muted", outcomeLabel(c)));
		verdictBox.append(metaRow);
		const evidence = c.audit?.quoteRejection;
		if (evidence) {
			const side = evidence.bookSide === "ask" ? text("卖一价") : text("买一价");
			verdictBox.append(part("div","ph-reason-row",[
				side+" "+evidence.price, text("快照价")+" "+evidence.snapshotPrice,
				text("授权区间")+" ["+evidence.low+", "+evidence.high+"]",
				text("盘口接收")+" "+new Date(evidence.receivedAt).toISOString(),
				text("拦截时间")+" "+new Date(evidence.blockedAt).toISOString(),
			].join(" · ")));
		} else if (c.reason === "portfolio_quote") {
			verdictBox.append(part("div","ph-reason-row",text("缺少完整拦截证据，请核对委托回执")));
		}
		if (c.audit?.budgetRejection) verdictBox.append(budgetDetail(c.audit.budgetRejection));

		const rawReasons=[...new Set([c.reason,...(c.blocks||[])].filter(Boolean))];
		if(rawReasons.length){
			const reasonRow=node("div"); reasonRow.className="ph-reason-row";
			for(const code of rawReasons){
				const isWarn=c.audit ? c.audit.issue : ["rejected","failed","uncertain","check_required","expired","released"].includes(c.status)
					|| ["account_halt","portfolio_execution_unavailable","inventory_mismatch","pending_order","unverified_position"].includes(code);
				reasonRow.append(badge(isWarn?"is-danger":"is-warn",label(code),code));
			}
			verdictBox.append(reasonRow);
		}
		const triggers=c.signalBatch?.signals||[];
		if(triggers.length){
			const sigRow=node("div"); sigRow.className="ph-reason-row";
			sigRow.append(part("span","ph-inline-label",text("触发信号")));
			for(const s of triggers){
				sigRow.append(badge("is-cyan",[s.symbol,label(s.side),s.grade,s.score!=null?num(s.score,1):null].filter(Boolean).join(" · ")));
			}
			verdictBox.append(sigRow);
		}

		const kpiStrip=node("div"); kpiStrip.className="ph-kpi-strip";
		const addKpi=(k,v,sub)=>{
			const cell=node("div"); cell.className="ph-kpi";
			cell.append(part("span","ph-kpi-k",text(k)),part("strong","ph-kpi-v",v));
			if(sub) cell.append(part("small","ph-kpi-sub",sub));
			kpiStrip.append(cell);
		};
		addKpi("账户权益",usd(a.equity)+" USDT");
		addKpi("可用余额",usd(a.available)+" USDT");
		addKpi("总/净敞口",usd(t.gross)+" / "+usd(t.net),"USDT");
		addKpi("AI 名额",num(a.aiHeld,0)+" / "+num(a.aiSlots,0),Number(a.aiReserved)>0?text("预留")+" "+num(a.aiReserved,0):"");
		overview.append(verdictBox,kpiStrip);
		wrap.append(overview);

		/* 2. Primary 2-Column Content Area */
		const candidates=c.source!=="review" ? (c.candidates||[]) : [];
		const holdings=c.holdings||[];
		const orders=c.orders||[];
		const execActions=(c.actions||[]).filter(act=>!["wait","reject","hold","keep"].includes(act.action));
		const hasSide=holdings.length || orders.length || execActions.length;

		const mainGrid=node("div");
		mainGrid.className="ph-main-grid"+(candidates.length?"":" is-single");

		if(candidates.length){
			const candSec=node("section"); candSec.className="ph-card ph-candidates-card";
			candSec.append(part("h4","",text("候选比较与等待条件")));
			const list=node("div"); list.className="ph-cand-list";
			const buildCandItem=(x)=>{
				const choice=plan?.choices?.find(r=>r.candidateId===x.id);
				const rule=c.baseline?.choices?.some(r=>r.candidateId===x.id && r.action==="select");
				const budget=x.budget;
				const item=node("article");
				item.className="ph-cand-item"+(choice?.action==="select"?" is-selected":choice?.action==="wait"?" is-wait":"");

				const head=node("div"); head.className="ph-cand-head";
				const left=node("div"); left.className="ph-cand-title";
				left.append(part("strong","",x.quote.symbol),badge(x.quote.side==="long"?"is-ok":"is-danger",label(x.quote.side)));
				if(rule) left.append(badge("is-cyan",text("规则首选")));
				if(choice?.reasonCode) left.append(badge("is-muted",label(choice.reasonCode),choice.reasonCode));
				if(choice?.action==="select"){
					left.append(badge("is-mono",choice.execution==="gtx"?"GTX "+num(x.makerPrice,4):"IOC "+num(x.quote.entry,4)));
				}
				const right=node("div"); right.className="ph-cand-action";
				const actCls=choice?.action==="select"?"is-ok":choice?.action==="wait"?"is-cyan":"is-muted";
				right.append(badge(actCls,choice?label(choice.action):text("未裁决")));
				head.append(left,right);
				item.append(head);

				if(choice?.rationale){
					item.append(part("p","ph-cand-text",choice.rationale));
				}
				const subNotes=[];
				if(choice?.waitFor) subNotes.push([text("等待条件"),choice.waitFor]);
				if(choice?.change) subNotes.push([text("相对上轮变化"),choice.change]);
				if(subNotes.length){
					const notesEl=node("div"); notesEl.className="ph-cand-notes";
					for(const [nk,nv] of subNotes){
						const nr=node("div"); nr.className="ph-cand-note";
						nr.append(part("span","",nk),part("p","",nv));
						notesEl.append(nr);
					}
					item.append(notesEl);
				}

				const footBits=[];
				if(budget?.ok) footBits.push(text("风险预算")+" "+usd(budget.risk)+" USDT");
				else if(budget?.reason) footBits.push(dailyUnknown && budget.reason==="daily" ? text("日内亏损待核验，暂停开仓") : label(budget.reason));
				if(budget?.ok && choice?.reasonCode==="budget") footBits.push(text("初始预算已通过"));
				if(policy && Number.isFinite(x.groupUsed)){
					footBits.push(text(labels.groupLoss)+" "+usd(policy.groupLoss-x.groupUsed)+" / "+usd(policy.groupLoss)+" USDT");
				}
				if(x.correlationMissing) footBits.push(label("group_data_missing"));
				if(x.members?.length>1) footBits.push(text("同组标的")+" "+x.members.map(m=>m.symbol+" "+label(m.side)).join(", "));
				if(footBits.length){
					item.append(part("div","ph-cand-foot",footBits.join(" · ")));
				}
				return { item, choice, rule };
			};
			const priorityItems=[];
			const skippedItems=[];
			for(const x of candidates){
				const built=buildCandItem(x);
				const act=built.choice?.action;
				if(act==="select" || act==="wait" || built.rule) priorityItems.push(built);
				else skippedItems.push(built);
			}
			// 选中/等待/规则首选置顶；若存在优先项或拒绝项超过 2 个，将已跳过项折叠以减少刷屏
			const shouldFoldSkipped = skippedItems.length > 0 && (priorityItems.length > 0 || skippedItems.length > 2);
			for(const pItem of priorityItems) list.append(pItem.item);
			if(shouldFoldSkipped){
				const fold=node("details"); fold.className="ph-rejected-collapse";
				const sum=node("summary");
				const symbolsPreview=skippedItems.slice(0,4).map(s=>s.item.querySelector("strong")?.textContent).filter(Boolean).join(" / ");
				const moreSuffix=skippedItems.length>4?" …":"";
				sum.textContent=window.QuantI18n.t("已跳过候选（{n} 个）",{n:skippedItems.length})+(symbolsPreview?" · "+symbolsPreview+moreSuffix:"");
				fold.append(sum);
				const foldList=node("div"); foldList.className="ph-cand-list ph-cand-list-folded";
				for(const sItem of skippedItems) foldList.append(sItem.item);
				fold.append(foldList);
				list.append(fold);
			}else{
				for(const sItem of skippedItems) list.append(sItem.item);
			}
			candSec.append(list);
			mainGrid.append(candSec);
		}

		const sideCol=node("div"); sideCol.className="ph-side-col";
		const addEntityCard=(title,items)=>{
			if(!items.length) return;
			const sec=node("section"); sec.className="ph-card";
			sec.append(part("h4","",text(title)));
			const ul=node("div"); ul.className="ph-entity-list";
			for(const it of items){
				const row=node("div"); row.className="ph-entity-row";
				const top=node("div"); top.className="ph-entity-top";
				const titleSpan=part("strong","",it.title);
				top.append(titleSpan);
				if(it.tags?.length){
					const tagBox=node("div"); tagBox.className="ph-entity-tags";
					for(const tg of it.tags) tagBox.append(badge(tg.cls,tg.text,tg.raw));
					top.append(tagBox);
				}
				row.append(top);
				if(it.meta) row.append(part("div","ph-entity-meta",it.meta));
				ul.append(row);
			}
			sec.append(ul);
			sideCol.append(sec);
		};

		addEntityCard("决策时持仓与保护",holdings.map(p=>{
			const revObj=p.manageable ? plan?.reviews?.find(r=>r.positionUid===p.uid) : null;
			const rev=revObj?.action || null;
			const revDetail = rev === "tighten_stop" && revObj?.stopTier
				? `${label(rev)}·${label(revObj.stopTier)}`
				: rev === "add" && revObj?.addScale
					? `${label(rev)}·${revObj.addScale === "half" ? "50%" : "25%"}`
					: rev === "reduce" && revObj?.reduction
						? `${label(rev)}·${revObj.reduction === "half" ? "50%" : "25%"}`
						: label(rev || "hold");
			const rVal = p.profitControls?.unrealizedR;
			const rTag = typeof rVal === "number" && Number.isFinite(rVal)
				? [{cls: rVal >= 1 ? "is-ok" : rVal <= -0.5 ? "is-danger" : "is-muted", text: `${rVal >= 0 ? "+" : ""}${rVal.toFixed(2)}R`}]
				: [];
			const fc = p.fundingCost;
			const fundingTag = fc && (fc.level !== "normal" || Math.abs(Number(fc.accumulatedPercent || 0)) >= 0.3)
				? [{
					cls: fc.level === "critical" ? "is-danger" : fc.level === "warning" ? "is-warn" : "is-muted",
					text: window.QuantI18n.t("费率 {acc}% · {n}次", {
						acc: num(fc.accumulatedPercent, 2),
						n: num(fc.settlementCount, 0),
					}),
				}]
				: [];
			return {
				title:p.symbol,
				tags:[
					{cls:p.side==="long"?"is-ok":"is-danger",text:label(p.side)},
					{cls:"is-muted",text:label(p.owner)},
					...rTag,
					...fundingTag,
					{cls:p.manageable?"is-cyan":"is-muted",text:p.manageable?revDetail:text("只读")},
					{cls:p.protected?"is-ok":"is-warn",text:p.protected?text("止损已核验")+" "+num(p.stop,10):text("持仓保护待核验")},
				],
				meta:[
					text("数量")+" "+num(p.quantity,4),
					text("入场价")+" "+num(p.entry,10),
					text("标记价")+" "+num(p.mark,10),
					...(fc && typeof fc.adverseCurrentRate === "number"
						? [text("当前费率")+" "+(fc.adverseCurrentRate >= 0 ? "+" : "")+(fc.adverseCurrentRate * 100).toFixed(4)+"%"]
						: []),
				].join(" · ")
			};
		}));

		addEntityCard("挂单与预留",orders.map(o=>{
			const ordAct=plan?.orderReviews?.find(r=>r.orderId===o.id)?.action;
			const tags=[
				{cls:o.side==="long"?"is-ok":"is-danger",text:label(o.side)},
				{cls:"is-muted",text:label(o.owner)},
				{cls:"is-cyan",text:label(o.status),raw:o.status},
			];
			if(ordAct) tags.push({cls:"is-warn",text:label(ordAct),raw:ordAct});
			return {
				title:o.symbol,
				tags,
				meta:[o.limit && text("挂单价")+" "+num(o.limit,4),text("剩余数量")+" "+num(o.remaining,4),o.expires && at(o.expires)].filter(Boolean).join(" · ")
			};
		}));

		addEntityCard("执行与回执",execActions.map(act=>{
			let r={};
			try { r=(typeof act.receipt==="string"?JSON.parse(act.receipt):act.receipt)||{}; } catch {}
			const tags=[
				{cls:["settled","filled","partially_filled"].includes(act.status)?"is-ok":["rejected","failed"].includes(act.status)?"is-danger":["uncertain","check_required"].includes(act.status)?"is-warn":"is-cyan",text:act.action==="select" && c.audit?.reservationReleased ? text("风险预留已释放") : label(act.status==="settled" && ["reduce","close"].includes(act.action) ? "filled" : act.status),raw:act.status},
			];
			if(act.action==="add" && r.state==="filled" && Number(r.quantity)>0 && r.orderId && ["settled","check_required"].includes(act.status)){
				tags[0]={cls:"is-ok",text:label("filled"),raw:"filled"};
				if(act.status==="check_required" && r.reasonCode!=="protection_pending")
					tags.push({cls:"is-warn",text:label("check_required")});
			}
			if(act.status==="settled" && r.intentState==="unfilled" && ["native_stop","native_take_profit"].includes(r.source)){
                tags[0].text=window.tradeReceiptLabel("filled",r.source);
                tags.push({cls:"is-muted",text:text("本地请求未成交")});
            }
            if(typeof r.execution==="string") tags.push({cls:"is-mono",text:r.execution.toUpperCase()});
			if(r.reasonCode && !(act.status==="settled" && r.reasonCode==="receipt_pending")) tags.push({cls:"is-warn",text:label(r.reasonCode),raw:r.reasonCode});
			const confirmed = act.action!=="select" || c.audit?.filled || c.audit?.unfilled;
			const meta=[
				r.limit && text("挂单价")+" "+num(r.limit,4),
				r.requested && text("委托量")+" "+num(r.requested,4),
				confirmed && r.quantity!=null && text("成交量")+" "+num(r.quantity,4),
				confirmed && r.price && text("成交价")+" "+num(r.price,10),
				r.stopPrice && text("止损价")+" "+num(r.stopPrice,10),
				r.fee!=null && text("手续费")+" "+usd(r.fee)+" USDT",
				r.expires && at(Date.parse(r.expires)),
				r.orderId && "#"+r.orderId,
			].filter(Boolean).join(" · ");
			return { title:label(act.action), tags, meta };
		}));

		if(!hasSide && candidates.length){
			const emptyCard=node("section"); emptyCard.className="ph-card ph-empty-side";
			emptyCard.append(part("p","",text("本轮无持仓、挂单或执行回执")));
			sideCol.append(emptyCard);
		}
		if(sideCol.childElementCount) mainGrid.append(sideCol);
		if(mainGrid.childElementCount) wrap.append(mainGrid);

		/* 3. Collapsible Secondary Details: Risk Budget, Risk Breakdown & Exclusions */
		const hasRisk=!!(policy && c.source!=="review");
		const riskItems=hasRisk ? [...holdings,...orders] : [];
		const excluded=c.source!=="review" ? (c.excluded||[]).filter(x=>x.reason) : [];
		if(hasRisk || excluded.length){
			const more=node("details"); more.className="ph-more-details";
			const summaryBits=[text("风控预算与排除明细")];
			if(hasRisk){
				summaryBits.push(window.QuantI18n.t("账户风险剩余 {left} / {limit} USDT",{left:usd(policy.accountLoss-t.risk),limit:usd(policy.accountLoss)}));
			}
			if(excluded.length){
				summaryBits.push(window.QuantI18n.t("排除 {n} 个标的",{n:excluded.length}));
			}
			more.append(part("summary","",summaryBits.join(" · ")));

			const subGrid=node("div"); subGrid.className="ph-sub-grid";
			if(hasRisk){
				const scale=a.warn || plan?.stance==="defensive"?0.5:1;
				const riskRows=[
					[labels.accountLoss,policy.accountLoss,t.risk],
					[labels.aiLoss,policy.aiLoss,t.aiRisk],
					[labels.strategyLoss,policy.strategyLoss,t.strategyRisk],
					[labels.dailyLoss,policy.dailyLoss,dailyUnknown?null:(a.dailyLoss||0)+(t.aiRisk||0)],
				];
				const budSec=node("section"); budSec.className="ph-card";
				budSec.append(part("h4","",text("本轮风险预算 · 上限 / 已用 / 剩余（USDT）")));
				const tbl=node("div"); tbl.className="ph-budget-table";
				const hdr=node("div"); hdr.className="ph-budget-row is-head";
				hdr.append(part("span","",text("预算项")),part("span","",text("已用")),part("span","",text("上限")),part("span","",text("剩余")));
				tbl.append(hdr);
				for(const [k,cap,used] of riskRows){
					const r=node("div"); r.className="ph-budget-row";
					r.append(part("span","",text(k)),part("strong","",used===null?"—":usd(used)),part("span","",usd(cap)),part("strong",used===null?"is-warn":"is-cyan",used===null?text("待核验"):usd(cap-used)));
					tbl.append(r);
				}
				const targetRow=node("div"); targetRow.className="ph-budget-foot";
				targetRow.append(part("span","",text("本轮单笔目标")),part("strong","",usd(Math.min(a.equity*policy.riskPercent/100,policy.tradeLoss)*scale)+" USDT"));
				budSec.append(tbl,targetRow);
				subGrid.append(budSec);

				if(riskItems.length){
					const occSec=node("section"); occSec.className="ph-card";
					occSec.append(part("h4","",text("风险占用明细")));
					for(const x of riskItems){
						const r=node("div"); r.className="ph-line";
						r.append(
							part("span","",[x.symbol,label(x.side),label(x.owner),x.status && label(x.status)].filter(Boolean).join(" · ")),
							part("strong","",usd(x.risk)+" USDT")
						);
						occSec.append(r);
					}
					subGrid.append(occSec);
				}
			}

			if(excluded.length){
				const exSec=node("section"); exSec.className="ph-card ph-excluded-card";
				exSec.append(part("h4","",text("候选排除原因")));
				const chips=node("div"); chips.className="ph-chip-list";
				for(const x of excluded){
					chips.append(badge("is-muted",x.symbol+" · "+label(x.reason),x.reason));
				}
				exSec.append(chips);
				subGrid.append(exSec);
			}
			more.append(subGrid);
			wrap.append(more);
		}

		const raw=node("details"); raw.className="ph-raw";
		const rawSum=node("summary","原始审计数据");
		raw.append(rawSum);
		raw.addEventListener("toggle",()=>{
			if(raw.open && !raw.querySelector("pre")){
				const toolbar=node("div"); toolbar.className="ph-raw-toolbar";
				const copyBtn=node("button","复制 JSON");
				copyBtn.type="button";
				copyBtn.className="cyber-btn btn-muted ph-raw-copy";
				const jsonText=JSON.stringify(c,null,2);
				copyBtn.addEventListener("click",async()=>{
					try{
						await navigator.clipboard.writeText(jsonText);
						window.monitor?.showToast?.(text("审计数据"),text("已复制原始 JSON"),"success");
					}catch{
						window.monitor?.showToast?.(text("审计数据"),text("复制失败，请手动选中复制"),"warning");
					}
				});
				toolbar.append(copyBtn);
				raw.append(toolbar,part("pre","",jsonText));
			}
		});
		box.append(wrap,raw);
	}
	function render(cycles,focus) {
		lastCycles = cycles;
		if (Array.isArray(cycles)) {
			for (const c of cycles) {
				if (c?.id) cycleCache.set(c.id, c);
			}
		}
		const area=el("history"), filter=el("filter");
		const open=new Set(Array.from(area.querySelectorAll(":scope > details[open]"),el=>el.dataset.id));
		if(focus) {open.add(focus); filter.value="all";}
		area.replaceChildren();
		const rows=cycles.map(c=>({c,...describe(c)}));
		bind(el("counts"),"最近 {n} 轮 · 成交 {filled} · 挂单中 {open} · 需关注 {issue}",{
			n:rows.length,filled:rows.filter(x=>x.c.audit?.filled).length,open:rows.filter(x=>x.c.audit?.pending).length,issue:rows.filter(x=>x.group==="issue").length});
		for (const {c,head,note,group} of rows) {
			if(filter.value==="review" ? c.source!=="review" :
				filter.value!=="all" && filter.value!==group && !c.audit?.[filter.value] && filter.value!==c.source) continue;
			const box=node("details"), header=node("summary");
			box.className="ph-cycle"; box.dataset.id=c.id; box.dataset.group=group;
			const time=part("span","ph-time",at(c.asOf));
			time.append(part("small","",label(c.source)+" · "+text(modeLabels[c.mode]||c.mode)));
			const title=part("strong","ph-title",head);
			title.append(part("small","",note));
			header.append(time,title,part("span","ph-state",outcomeLabel(c)));
			box.append(header);
			const expand=()=>{if(box.open && !box.querySelector(".ph-body")) detail(c,box);};
			box.addEventListener("toggle",expand);
			if(open.has(c.id)){box.open=true;expand();}
			area.append(box);
		}
		if(!area.childElementCount) area.append(node("p",cycles.length?"没有符合筛选条件的记录":"暂无组合决策记录"));
		document.dispatchEvent(new CustomEvent("quant:portfolio-cycles-updated", { detail: { cycles: lastCycles || [], admission: lastAdmission } }));
	}
	el("filter").addEventListener("change",()=>render(lastCycles||[]));
	async function request(action, cycleId) {
		if (busy) return;
		const token =
			window.TradingAuditUI?.getAuthToken?.() ||
			sessionStorage.getItem("auth_token") ||
			localStorage.getItem("auth_token");
		if (!token) return;
		const quick=action==="budget";
		const save = action === "save" || quick;
		if (save && (!epoch || readonly())) return;
		if (save && (quick?budgetKeys.map(k=>fields[k]):Object.values(fields)).some(f=>!f.reportValidity()))return;
		const changes=quick?budgetChanges():[];
		if(quick && !changes.length)return bind(el("budget-status"),"没有预算变更");
		let confirmation;
		const policy = quick ? {...saved,...Object.fromEntries(budgetKeys.map(k=>[k,fields[k].valueAsNumber]))} : {
			mode: el("mode").value,
			trigger: el("trigger").value,
			controlledA: el("controlledA").value === "true",
			waitRecheck: el("waitRecheck").value === "true",
			...(el("counterfactualRecall") ? { counterfactualRecall: el("counterfactualRecall").value === "true" } : {}),
			resting: el("resting").value === "true",
			...Object.fromEntries(
				Object.entries(fields).map(([k, f]) => [k, f.valueAsNumber]),
			),
		};
		busy = true;
		lock();
		try {
			if(quick && policy.mode!=="execute" && !await window.QuantUI?.Modal?.confirm?.({
				message:text("仅保存下列预算变更，其他草稿不提交。"),detail:changes.join("\n"),tone:"warning"
			}))return;
			if(save && policy.mode==="execute"){
				const promptText=executionNetwork==="live"
					? "此模式将在币安正式盘提交真实资金订单。请输入“确认启用组合正式盘实盘执行”继续。"
					: "此模式可在币安测试网真实提交模拟订单。请输入“确认启用组合测试网执行”继续。";
				const detail=quick ? text("仅保存下列预算变更，其他草稿不提交。")+"\n"+changes.join("\n") : "";
				if(!executionPhrase || !await window.QuantUI?.Modal?.confirm?.({
					message:text(promptText),detail,phrase:executionPhrase,tone:"danger"
				}))return;
				confirmation=executionPhrase;
			}
			if(save && readonly())return;
			const query = cycleId ? "?cycleId=" + encodeURIComponent(cycleId) : "";
			const response = await fetch("/api/decision-dispatch/portfolio" + query, {
				method: save ? "PUT" : "GET",
				headers: {
					Authorization: "Bearer " + token,
					"Content-Type": "application/json",
				},
				body: save
					? JSON.stringify({ epoch, policy, confirmation })
					: undefined,
			});
			const data = await response.json();
			if (!response.ok || !data.success) throw Error(data.code);
			if (action !== "reload" || !epoch) {
				epoch = data.epoch;
				saved = data.policy;
				if(quick){
					previewBudget();
					bind(el("budget-status"),"预算已保存，历史快照保持不变");
				}else{
					for (const [key, field] of Object.entries(fields))
						field.value = data.policy[key];
					el("mode").value = data.policy.mode;
					el("trigger").value = data.policy.trigger || "periodic";
					el("controlledA").value = String(data.policy.controlledA === true);
					el("waitRecheck").value = String(data.policy.waitRecheck === true);
					if (el("counterfactualRecall")) el("counterfactualRecall").value = String(data.policy.counterfactualRecall === true);
					if (el("cf-stats")) {
						fetch("/api/decision-dispatch/portfolio/counterfactual-cases?limit=1", {
							headers: { Authorization: "Bearer " + token },
						}).then((r) => r.ok ? r.json() : null).then((cf) => {
							if (!cf?.success || !el("cf-stats")) return;
							const avgTxt = cf.avgDeltaR !== null && cf.avgDeltaR !== undefined ? `${cf.avgDeltaR >= 0 ? "+" : ""}${Number(cf.avgDeltaR).toFixed(2)}R` : "--";
							bind(el("cf-stats"), "档案库：活跃 {active}（正 {pos} / 负 {neg}）· 归档 {archived} · 均 ΔR {avg}", {
								active: cf.activeCount ?? 0,
								pos: cf.positiveCount ?? 0,
								neg: cf.negativeCount ?? 0,
								archived: cf.archivedCount ?? 0,
								avg: avgTxt,
							});
						}).catch(() => {});
					}
					if (!adaptBusy) void loadAdaptation(token);
					if (!expBusy) void loadExperience(token);
					el("resting").value = String(data.policy.resting === true);
					executionAvailable = data.executionAvailable ?? executionAvailable;
					executionNetwork = data.executionNetwork || executionNetwork;
					executionPhrase = data.executionPhrase || executionPhrase;
					const warnKey =
						save && data.warnings?.includes("portfolio_pipeline_disabled")
							? "组合设置已保存（请开启扫描页过滤管线以接收扫描事件）"
							: save && data.warnings?.includes("operation_mode_not_trading_loop")
								? "组合设置已保存（当前主模式非 AI 交易循环，切换后生效）"
								: save ? "组合设置已保存" : "已读取组合设置";
					bind(el("feedback"), warnKey);
					previewBudget();
					el("budget-status").replaceChildren();
				}
			}
			if (save) {
				window.refreshOperationMode?.();
				window.monitor?.loadOpsSafetyStatus?.();
			}
			if (data.admission !== undefined) renderAdmission(data.admission);
			if (data.cycles && !cycleId) render(data.cycles);
			else if (data.cycles) for (const c of data.cycles) cycleCache.set(c.id,c);
			if (data.policy) {
				const trigger = {hybrid:"混合驱动",event:"仅扫描事件",periodic:"仅周期"};
				const state = data.policy.mode==="legacy" ? "传统模式" : trigger[data.policy.trigger || "periodic"];
				bind(el("drive"),(t)=>t("{mode} · 扫描管线{pipeline} · 组合挂单{maker}",{
					mode:text(state),pipeline:text(data.pipelineOn?"已开启":"已关闭"),
					maker:text(data.policy.resting && data.makerOn?"已开启":"已关闭")}));
				el("drive").classList.toggle("ph-warning",(!data.pipelineOn && ["hybrid","event"].includes(data.policy.trigger)) ||
					(data.policy.resting && !data.makerOn));
			}
		} catch (e) {
			const message =
				e.message === "portfolio_dispatch_required" ? "请先启用统一调度，再启用扫描事件。" :
				e.message === "portfolio_pipeline_required" ? "请先开启扫描页的信号过滤管线，再启用仅扫描事件。" :
				e.message === "portfolio_version_conflict"
					? "组合设置已变化，请重新读取"
					: (e.message && e.message !== "portfolio_invalid_config" && !/^HTTP\s+\d+/.test(e.message)
						? `参数校验未通过：${e.message}`
						: "组合请求失败，请检查参数范围（杠杆 1–3 整数、有效期 15–300 整数、预算须 > 0）及登录状态");
			if (action === "reload")
				el("history").replaceChildren(node("p", message));
			else bind(el(quick?"budget-status":"feedback"), message);
		} finally {
			busy = false;
			lock();
		}
	}
	el("mode").addEventListener("change",lock);
	for (const action of ["save", "load", "reload"])
		el(action).addEventListener("click", () => request(action));
	el("panel").addEventListener("toggle", () => {
		if (el("panel").open && !epoch) request("load");
	});
	document
		.querySelectorAll('.main-tab-btn[data-tab="tab-ai-logs"]')
		.forEach((b) => b.addEventListener("click", () => request("reload")));
	async function fetchCycleById(cycleId) {
		if (!cycleId) return null;
		if (cycleCache.has(cycleId)) return cycleCache.get(cycleId);
		const token =
			window.TradingAuditUI?.getAuthToken?.() ||
			sessionStorage.getItem("auth_token") ||
			localStorage.getItem("auth_token");
		if (!token) return null;
		try {
			const res = await fetch("/api/decision-dispatch/portfolio?cycleId=" + encodeURIComponent(cycleId), {
				headers: { Authorization: "Bearer " + token },
			});
			const data = await res.json();
			if (!res.ok || !data.success || !Array.isArray(data.cycles)) return null;
			for (const c of data.cycles) {
				if (c?.id) cycleCache.set(c.id, c);
			}
			return cycleCache.get(cycleId) || data.cycles.find(c => c.id === cycleId) || null;
		} catch {
			return null;
		}
	}

	window.PortfolioAuditBridge = {
		label, outcomeLabel,
		getCycles: () => lastCycles || [],
		getCycleById: (id) => (id ? cycleCache.get(id) || null : null),
		fetchCycleById,
		describeCycle: (c) => {
			const d = describe(c);
			return {
				...d,
				statusText: outcomeLabel(c),
				sourceText: label(c.source),
				modeText: text(modeLabels[c.mode] || c.mode),
				timeText: at(c.asOf),
			};
		},
		renderCycleDetail: (c, container) => {
			if (!container || !c) return;
			container.replaceChildren();
			detail(c, container);
		},
		reload: (cycleId) => request("reload", cycleId),
	};

	document.addEventListener("quant:portfolio-detail", async event => {
		if (!/^[a-f0-9]{64}$/.test(event.detail)) return;
		if (!document.getElementById("tab-ai-logs").classList.contains("active"))
			document.getElementById("ai-logs-tab").click();
		if (window.AiDecisionWorkbench?.openPortfolioCycle) {
			await window.AiDecisionWorkbench.openPortfolioCycle(event.detail);
			return;
		}
		if (busy) return;
		const pending = request("reload",event.detail);
		await pending;
		el("audit").scrollIntoView({block:"start"});
	});
	window.addEventListener("quant:config-readonly-change",()=>{el("budget-status").replaceChildren();lock();});
	window.addEventListener("quant:config-updated",()=>{ if (!busy && sessionStorage.getItem("auth_token")) void request("load"); });
	document.addEventListener("quant:locale", () => {
		renderAdaptation();
		if (lastAdmission !== undefined) renderAdmission(lastAdmission);
		if(study)renderStudy(study);
		previewBudget();
		if (lastCycles) render(lastCycles);
	});
	lock();
})();
