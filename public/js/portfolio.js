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
		for (const item of [...Object.values(fields), el("mode"), el("save"), el("resting"), el("controlledA"), el("waitRecheck")])
			item.disabled = busy || !epoch || readonly();
		el("trigger").disabled = busy || !epoch || readonly() || el("mode").value === "legacy";
		el("mode").querySelector('[value="execute"]').disabled =
			!executionAvailable;
		el("load").disabled = el("reload").disabled = busy;
	}
	const text = key => window.QuantI18n.t(key);
	const sourceLabels = { periodic:"周期评估", scanner:"扫描触发", review:"持仓复核", recheck:"等待重评" };
	const codes = {
		...statusLabels, ...sourceLabels,
		review_only:"仅复核，禁止新开仓", event_risk:"市场事件限制", group:"相关组预算不足",
		group_data_missing:"相关性样本不足，保守合组", wait_scope:"超出重评范围",
		resting:"挂单中", cancelled:"已撤单", partially_filled:"部分成交", filled:"已成交", failed:"失败",
		portfolio_unbound_evidence:"快照或证据编号不匹配，计划未通过校验",
		portfolio_invalid_plan:"模型返回的计划格式无效", portfolio_provider_failed:"模型请求失败",
		portfolio_output_truncated:"模型输出被截断", portfolio_entry_blocked:"开仓受组合规则限制",
		portfolio_review_scope:"持仓复核范围不匹配", portfolio_candidate_scope:"候选范围不匹配",
		portfolio_order_scope:"挂单复核范围不匹配", portfolio_entry_method:"挂单价格或权限无效",
		no_eligible_entry:"无合格候选", receipt_pending:"回执待核验", entry_denied:"开仓被拒绝",
		portfolio_cancel:"组合决定撤单", portfolio_reprice:"已撤单，等待重新报价", ttl_expired:"挂单到期",
		structure_invalidated:"入场结构失效", price_ran_away:"偏离挂单价格", portfolio_disabled:"组合挂单已停用",
		keep:"保留", cancel:"撤单", reprice:"撤单后重新评估", hold:"持有", reduce:"减仓", close:"平仓",
		select:"选中", wait:"等待复评", reject:"跳过", relative_strength:"相对强度", spread:"价差",
		liquidity:"流动性", budget:"预算限制", no_slot:"无可用名额", same_risk_group:"相关风险集中",
		trend_conflict:"趋势冲突", insufficient_evidence:"证据不足", risk:"风险限制", structure:"价格结构", cost:"成本",
		normal:"正常", defensive:"防守", pause:"暂停开仓", account_halt:"账户熔断", market_coverage:"行情覆盖不足",
		resting_pending:"存在待核验挂单", pending_order:"存在未知挂单", unverified_position:"持仓保护待核验",
		quant:"量化", ai:"组合 AI", manual:"手动", unknown:"未知", long:"做多", short:"做空",
	};
	const label = key => Object.hasOwn(codes,key) ? text(codes[key]) : key || "—";
	const num = (v,d=8) => Number.isFinite(v) ? v.toLocaleString(document.documentElement.lang,{maximumFractionDigits:d,useGrouping:false}) : "—";
	const at = ms => Number.isFinite(ms) ? new Date(ms).toLocaleString(document.documentElement.lang,{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}) : "—";
	function part(tag, cls, value) {
		const n = node(tag);
		n.className = cls;
		n.textContent = value;
		n.setAttribute("translate","no");
		return n;
	}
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
		for (const row of data.rows) stages(label(row.source),row,{
			cycles:"评估轮次",calls:"模型调用",selected:"选择开仓",intents:"下单意图",receipts:"订单回执",fills:"确认成交"
		});
		if (!data.rows.length) box.append(part("span","",text("暂无组合执行轮次")));
	}
	function describe(c) {
		const plan = c.plan;
		const selected = plan?.choices?.find(x => x.action === "select");
		const q = c.candidates?.find(x => x.id === selected?.candidateId)?.quote;
		const exit = plan?.reviews?.find(x=>x.action!=="hold");
		const change = plan?.orderReviews?.find(x=>x.action!=="keep");
		const issue = ["rejected","failed","uncertain","check_required","expired","released"].includes(c.status);
		const filled = c.actions?.some(a=>a.status==="settled" || a.status==="partially_filled") || ["settled","partially_filled"].includes(c.status);
		const group = issue ? "issue" : c.status==="resting" ? "pending" : filled ? "filled" : "review";
		const head = q ? [q.symbol,label(q.side),selected.execution==="gtx"?"GTX":"IOC"].join(" · ")
			: exit ? [c.holdings?.find(p=>p.uid===exit.positionUid)?.symbol,label(exit.action)].join(" ")
			: change ? label(change.action) : !plan ? label(c.reason || c.status)
			: plan.preferred==="cash" ? text("保留现金") : text("维持组合");
		const why = [c.reason, ...(c.blocks || []), selected?.reasonCode].filter(Boolean).map(label);
		const note = [...new Set(why)].filter(x=>x!==head).join(" · ") ||
			(!plan && issue ? text("未生成有效计划") : window.QuantI18n.t("候选 {n} · 持仓 {h}",{n:c.candidates?.length||0,h:c.holdings?.length||0}));
		return {head,note,group};
	}
	function detail(c,box) {
		const grid=node("div"); grid.className="ph-body";
		function section(title,rows) {
			if (!rows.length) return;
			const block=node("section");
			block.append(part("h4","",text(title)));
			for(const [key,value] of rows) {
				const row=node("div"); row.className="ph-line";
				row.append(part("span","",key),part("strong","",value));
				block.append(row);
			}
			grid.append(block);
		}
		const a=c.account || {}, t=c.totals || {}, plan=c.plan;
		const line=(key,value)=>[text(key),value];
		const triggers=(c.signalBatch?.signals||[]).map(s=>[s.symbol,[label(s.side),s.grade,s.score].filter(v=>v!=null).join(" · ")]);
		section("决策依据",[
			line("本轮来源",label(c.source)),
			...triggers,
			line("运行模式",text(modeLabels[c.mode]||c.mode)),
			...(plan?[line("风险姿态",label(plan.stance))]:[line("计划状态",text("未生成有效计划"))]),
			...[...new Set([c.reason,...(c.blocks||[])].filter(Boolean))].map(r=>line("约束与原因",label(r))),
			...(c.model?[line("模型",c.model)]:[]),
			...(Number.isFinite(c.usage?.latencyMs)?[line("模型耗时",num(c.usage.latencyMs)+" ms")]:[]),
		]);
		section("账户与预算",[
			line("账户权益",num(a.equity)+" USDT"),line("可用余额",num(a.available)+" USDT"),
			line("总敞口 / 净敞口",num(t.gross)+" / "+num(t.net)+" USDT"),
			line("AI 已用 / 上限",num(a.aiHeld)+" / "+num(a.aiSlots)),
			line("AI 预留名额",num(a.aiReserved)),
		]);
		section("候选与预算",(c.candidates||[]).map(x=>{
			const choice=plan?.choices?.find(r=>r.candidateId===x.id);
			const budget=x.budget;
			return [[x.quote.symbol,label(x.quote.side)].join(" "),[
				choice?label(choice.action):text("未裁决"),choice?.reasonCode && label(choice.reasonCode),
				choice?.action==="select" && (choice.execution==="gtx"?"GTX "+num(x.makerPrice):"IOC "+num(x.quote.entry)),
				x.correlationMissing && label("group_data_missing"),
				budget?.ok ? text("风险预算")+" "+num(budget.risk)+" USDT" : budget?.reason && label(budget.reason),
			].filter(Boolean).join(" · ")];
		}));
		section("候选排除原因",(c.excluded||[]).filter(x=>Object.hasOwn(codes,x.reason)).map(x=>[x.symbol,label(x.reason)]));
		section("持仓与保护",(c.holdings||[]).map(p=>[
			[p.symbol,label(p.side),label(p.owner)].join(" · "),
			[p.manageable?label(plan?.reviews?.find(r=>r.positionUid===p.uid)?.action):text("只读"),
				text("数量")+" "+num(p.quantity),text("入场价")+" "+num(p.entry),text("标记价")+" "+num(p.mark),
				p.protected?text("止损已核验")+" "+num(p.stop):text("持仓保护待核验")].join(" · ")]));
		section("挂单与预留",(c.orders||[]).map(o=>[
			[o.symbol,label(o.side),label(o.owner)].join(" · "),
			[label(o.status),o.limit && num(o.limit),text("剩余数量")+" "+num(o.remaining),o.expires && at(o.expires),
				label(plan?.orderReviews?.find(r=>r.orderId===o.id)?.action)].filter(x=>x && x!=="—").join(" · ")]));
		section("执行与回执",(c.actions||[]).filter(a=>!["wait","reject","hold","keep"].includes(a.action)).map(a=>{
			let r={};
			try { r=(typeof a.receipt==="string"?JSON.parse(a.receipt):a.receipt)||{}; } catch {}
			return [label(a.action)+" · "+label(a.status),[
				r.execution?.toUpperCase(),r.limit && text("挂单价")+" "+num(r.limit),r.requested && text("委托量")+" "+num(r.requested),
				r.quantity!=null && text("成交量")+" "+num(r.quantity),r.price && text("成交价")+" "+num(r.price),
				r.stopPrice && text("止损价")+" "+num(r.stopPrice),r.fee!=null && text("手续费")+" "+num(r.fee),
				r.expires && at(Date.parse(r.expires)),r.orderId && "#"+r.orderId,r.reasonCode && label(r.reasonCode),
			].filter(Boolean).join(" · ")||label(a.status)];
		}));
		const raw=node("details"); raw.className="ph-raw";
		raw.append(node("summary","原始审计数据"));
		raw.addEventListener("toggle",()=>{if(raw.open && !raw.querySelector("pre")) raw.append(part("pre","",JSON.stringify(c,null,2)));});
		box.append(grid,raw);
	}
	function render(cycles,focus) {
		lastCycles = cycles;
		const area=el("history"), filter=el("filter");
		const open=new Set(Array.from(area.querySelectorAll(":scope > details[open]"),el=>el.dataset.id));
		if(focus) {open.add(focus); filter.value="all";}
		area.replaceChildren();
		const rows=cycles.map(c=>({c,...describe(c)}));
		bind(el("counts"),"最近 {n} 轮 · 成交 {filled} · 挂单中 {open} · 需关注 {issue}",{
			n:rows.length,filled:rows.filter(x=>x.group==="filled").length,open:rows.filter(x=>x.group==="pending").length,issue:rows.filter(x=>x.group==="issue").length});
		for (const {c,head,note,group} of rows) {
			if(filter.value!=="all" && filter.value!==group && filter.value!==c.source) continue;
			const box=node("details"), header=node("summary");
			box.className="ph-cycle"; box.dataset.id=c.id; box.dataset.group=group;
			const time=part("span","ph-time",at(c.asOf));
			time.append(part("small","",label(c.source)+" · "+text(modeLabels[c.mode]||c.mode)));
			const title=part("strong","ph-title",head);
			title.append(part("small","",note));
			header.append(time,title,part("span","ph-state",label(c.status)));
			box.append(header);
			const expand=()=>{if(box.open && !box.querySelector(".ph-body")) detail(c,box);};
			box.addEventListener("toggle",expand);
			if(open.has(c.id)){box.open=true;expand();}
			area.append(box);
		}
		if(!area.childElementCount) area.append(node("p",cycles.length?"没有符合筛选条件的记录":"暂无组合决策记录"));
	}
	el("filter").addEventListener("change",()=>render(lastCycles||[]));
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
			controlledA: el("controlledA").value === "true",
			waitRecheck: el("waitRecheck").value === "true",
			resting: el("resting").value === "true",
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
				el("controlledA").value = String(data.policy.controlledA === true);
				el("waitRecheck").value = String(data.policy.waitRecheck === true);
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
			}
			if (save) {
				window.refreshOperationMode?.();
				window.monitor?.loadOpsSafetyStatus?.();
			}
			if (data.admission !== undefined) renderAdmission(data.admission);
			if (data.cycles) render(data.cycles,cycleId);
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
		if (lastAdmission !== undefined) renderAdmission(lastAdmission);
		if (lastCycles) render(lastCycles);
	});
	lock();
})();
