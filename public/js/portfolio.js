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
	const node = (tag, key, values) => {
		const n = document.createElement(tag);
		if (key) bind(n, key, values);
		return n;
	};
	for (const [key, label] of Object.entries(labels)) {
		const item = node("label"),
			title = node("span"),
			titleText = node("span", label),
			input = node("input");
		item.className = "cfg-item";
		title.className = "stat-label";
		title.append(titleText);
		input.className = "cyber-input";
		input.id = "portfolio-" + key;
		input.type = "number";
		input.min = "0";
		input.step = "any";
		input.required = true;
		fields[key] = input;
		item.append(title, input);
		el("fields").append(item);
	}
	let epoch = null,
		busy = false,
		executionAvailable = false,
		executionNetwork = "testnet",
		executionPhrase = "确认启用组合测试网执行",
		lastCycles = null;
	const modeLabels = { execute: "组合执行", shadow: "影子模式", legacy: "传统模式" };
	const statusLabels = {
		planning: "评估中", validated: "已校验", reserved: "已预留", sending: "发单中",
		settled: "已结清", released: "已释放", uncertain: "待核验", rejected: "已拒绝",
		reviewed: "已评估", shadow: "影子模式", reviewing: "评估中", check_required: "待核验", expired: "已过期",
	};
	const readonly = () =>
		document.getElementById("tab-config")?.dataset?.configReadonly === "1";
	function lock() {
		for (const item of [...Object.values(fields), el("mode"), el("save")])
			item.disabled = busy || !epoch || readonly();
		el("trigger").disabled = busy || !epoch || readonly() || el("mode").value === "legacy";
		el("mode").querySelector('[value="execute"]').disabled =
			!executionAvailable;
		el("load").disabled = el("reload").disabled = busy;
	}
	function render(cycles) {
		lastCycles = cycles;
		const area = el("history");
		area.replaceChildren();
		if (!cycles.length) area.append(node("p", "暂无组合决策记录"));
		for (const c of cycles) {
			const box = node("details");
			box.className = "trading-audit";
			const header = node("summary");
			header.className = "cfg-mini-title";
			const modeText = window.QuantI18n.t(modeLabels[c.mode] || c.mode);
			const statusText = window.QuantI18n.t(statusLabels[c.status] || c.status);
			header.textContent =
				new Date(c.asOf).toLocaleString(document.documentElement.lang) +
				" · " +
				modeText +
				" · " +
				statusText;
			box.append(
				header,
				node(
					"p",
					"权益 {equity} · 可用 {available} · 总敞口 {gross} · 净敞口 {net} USDT",
					{
						equity: c.account.equity,
						available: c.account.available,
						gross: c.totals.gross.toFixed(2),
						net: c.totals.net.toFixed(2),
					},
				),
				node(
					"p",
					"AI 名额已用 {used} / {limit} · 预留 {reserved} · 只读仓位 {locked}",
					{
						used: c.account.aiHeld,
						limit: c.account.aiSlots,
						reserved: c.account.aiReserved,
						locked: c.holdings.filter((p) => !p.manageable).length,
					},
				),
			);
			for (const [label, value] of [
				["触发证据", c.signalBatch || c.source],
				["模型计划", c.plan],
				["规则对照", c.baseline],
				["组合约束", [c.reason, ...c.blocks].filter(Boolean)],
				["持仓与保护", c.holdings],
				["候选与预算", c.candidates],
				["执行与回执", c.actions],
				["模型用量", c.usage],
			]) {
				const detail = node("details"),
					content = node("pre");
				content.style.cssText =
					"white-space:pre-wrap;overflow-wrap:anywhere;max-height:24rem;overflow:auto";
				content.setAttribute("translate", "no");
				content.textContent = JSON.stringify(value, null, 2);
				detail.append(node("summary", label), content);
				box.append(detail);
			}
			area.append(box);
		}
	}
	async function request(action, cycleId) {
		if (busy) return;
		const token =
			window.TradingAuditUI?.getAuthToken?.() ||
			sessionStorage.getItem("auth_token") ||
			localStorage.getItem("auth_token");
		if (!token) return;
		const save = action === "save";
		if (save && (!epoch || readonly())) return;
		if (save && Object.values(fields).some((f) => !f.reportValidity())) return;
		let confirmation;
		if (save && el("mode").value === "execute") {
			const promptText =
				executionNetwork === "live"
					? "此模式将在币安正式盘提交真实资金订单。请输入“确认启用组合正式盘实盘执行”继续。"
					: "此模式可在币安测试网真实提交模拟订单。请输入“确认启用组合测试网执行”继续。";
			confirmation = window.prompt(window.QuantI18n.t(promptText));
			if (confirmation !== executionPhrase) return;
		}
		const policy = {
			mode: el("mode").value,
			trigger: el("trigger").value,
			...Object.fromEntries(
				Object.entries(fields).map(([k, f]) => [k, f.valueAsNumber]),
			),
		};
		busy = true;
		lock();
		try {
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
			if (action !== "reload") {
				epoch = data.epoch;
				for (const [key, field] of Object.entries(fields))
					field.value = data.policy[key];
				el("mode").value = data.policy.mode;
				el("trigger").value = data.policy.trigger || "periodic";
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
			}
			if (save) {
				window.refreshOperationMode?.();
				window.monitor?.loadOpsSafetyStatus?.();
			}
			if (data.cycles) render(data.cycles);
			if (cycleId && data.cycles?.[0]?.id === cycleId) el("history").firstElementChild.open = true;
		} catch (e) {
			const message =
				e.message === "portfolio_dispatch_required" ? "请先启用统一调度，再启用扫描事件。" :
				e.message === "portfolio_pipeline_required" ? "请先开启扫描页的信号过滤管线，再启用仅扫描事件。" :
				e.message === "portfolio_version_conflict"
					? "组合设置已变化，请重新读取"
					: "组合请求失败，请检查参数及登录状态";
			if (action === "reload")
				el("history").replaceChildren(node("p", message));
			else bind(el("feedback"), message);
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
	document.addEventListener("quant:portfolio-detail", async event => {
		if (busy || !/^[a-f0-9]{64}$/.test(event.detail)) return;
		const pending = request("reload",event.detail);
		if (!document.getElementById("tab-ai-logs").classList.contains("active"))
			document.getElementById("ai-logs-tab").click();
		await pending;
		el("audit").scrollIntoView({block:"start"});
	});
	window.addEventListener("quant:config-readonly-change", lock);
	document.addEventListener("quant:locale", () => {
		if (lastCycles) render(lastCycles);
	});
	lock();
})();
