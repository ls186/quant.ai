(() => {
	"use strict";
	const el = (id) => document.getElementById(id);
	const root = el("scanner-lab"),
		quant = el("quant-lab-root");
	const t = (key) => window.QuantI18n.t(key);
	const esc = (value) =>
		String(value ?? "").replace(
			/[&<>"']/g,
			(x) =>
				({
					"&": "&amp;",
					"<": "&lt;",
					">": "&gt;",
					'"': "&quot;",
					"'": "&#39;",
				})[x],
		);
	const en = () => document.documentElement.lang.startsWith("en");
	const time = (at) => (at ? new Date(at).toLocaleString(en() ? "en-US" : "zh-CN", { hour12: false }) : "—");
	const inputTime = (at) => new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
	const englishName = (s) =>
		s
			.replace(/_/g, " ")
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.replace(/^./, (x) => x.toUpperCase());
	const filterName = (f) => (f ? esc(en() ? englishName(f.id) : f.name) : "—");
	const settingLabels = {
		minGrade: "聚合最低等级",
		bridgeMinGrade: "桥接最低等级",
		llmTriggerMinGrade: "复核最低等级",
		lowLiquidityMinGrade: "低流动性最低等级",
		forwardMinWinProbability: "前瞻最低胜率",
		forwardMinRiskReward: "前瞻最低盈亏比",
		cooldownMinutes: "统一冷却（分钟）",
		antiChase: "防追高",
	};
	const stageLabels = {
		raw: "原始观测",
		primary: "主过滤器命中",
		direction: "方向证据",
		grade: "通过评级",
		forward: "前瞻评估后",
		emit: "聚合发出",
		liquidity: "满足流动性",
		bridge: "桥接等级通过",
		review: "通过高价值审查",
		selected: "批次入选",
	};
	const reasons = {
		primary: "未命中主结构",
		direction: "方向不一致",
		dependencies: "依赖未满足",
		scoring: "评分不足",
		coverage: "证据覆盖不足",
		temporal: "时间不一致",
		conflicts: "证据冲突",
		anti_chase: "防追高",
		grade: "等级不足",
		forward: "前瞻拦截",
		cooldown: "冷却去重",
		unknown_liquidity: "流动性未知",
		low_liquidity: "流动性不足",
		bridge_grade: "桥接等级不足",
		review_grade: "复核等级不足",
		high_value: "高价值条件未满足",
		readonly: "只读复核",
		batch: "批次冲突",
		selected: "批次入选",
	};
	const kinds = {
		added: "候选新增",
		lost: "候选流失",
		reversed: "方向反转",
		kept: "入选不变",
		stage: "中间阶段变化",
	};
	const samples = {
		baseline: "当前入选",
		variant: "候选入选",
		added: "候选新增",
		lost: "候选流失",
		emittedBase: "当前发出",
		emittedVariant: "候选发出",
		baseEarly: "当前 · 前段样本",
		early: "候选 · 前段样本",
		baseLate: "当前 · 后段样本",
		late: "候选 · 后段样本",
	};
	const errors = {
		saved_reload_failed: "配置已保存，运行状态待核验，请勿重复提交。",
		research_disabled: "AI 回测研究未启用，请重新读取当前参数。",
		busy: "已有任务正在运行",
		invalid: "请检查币种、时段和参数范围",
		invalid_filter: "请检查过滤器参数范围",
		stale: "实盘参数已变化，请重新读取基线",
		no_capture: "该时段没有匹配的快照",
		market_unavailable: "币安合约行情暂不可用",
		history_gap: "历史行情不完整",
		worker: "回测失败，请检查行情和时间范围",
	};
	const book = (id) => ["spread_quality", "orderbook_imbalance", "depth_quality", "open_interest_anomaly"].includes(id);
	let state,
		report,
		loading = false,
		timer,
		status = "",
		failed = false,
		waiting = "",
		source = "history",
		horizon = 60;
	const field = (title, control) => "<label><span>" + esc(t(title)) + "</span>" + control + "</label>";
	const input = (id, value, type = "number", attrs = "") =>
		'<input class="cyber-input" id="sl-' +
		id +
		'" type="' +
		type +
		'" required value="' +
		esc(value) +
		'" ' +
		attrs +
		">";
	function select(id, value, opts) {
		return (
			'<select class="cyber-input" id="sl-' +
			id +
			'">' +
			Object.entries(opts)
				.map(
					([key, title]) =>
						'<option value="' +
						esc(key) +
						'" ' +
						(String(value) === key ? "selected" : "") +
						">" +
						esc(t(title)) +
						"</option>",
				)
				.join("") +
			"</select>"
		);
	}
	const control = (id) => el("sl-" + id);
	const val = (id) => control(id).value;
	const btn = (id, key) => '<button class="cyber-btn" type="button" id="sl-' + id + '">' + t(key) + "</button>";
	const changed = (a, b) =>
		a === b ? "—" : '<b class="' + (b > a ? "sl-plus" : "sl-minus") + '">' + (b > a ? "+" : "") + (b - a) + "</b>";
	const fmt = (x) => (x == null ? "—" : Number(x).toFixed(1));
	const table = (headers, rows) =>
		'<div class="sl-scroll"><table class="ql-table"><thead><tr>' +
		headers.map((h) => "<th>" + t(h) + "</th>").join("") +
		"</tr></thead><tbody>" +
		rows.map((r) => "<tr>" + r.map((v) => "<td>" + v + "</td>").join("") + "</tr>").join("") +
		"</tbody></table></div>";
	const box = (title, inside, open = false) =>
		"<details " + (open ? "open" : "") + "><summary>" + t(title) + "</summary>" + inside + "</details>";
	function settings() {
		return (
			'<div class="sl-grid">' +
			Object.entries(state.values)
				.map(([k, v]) => {
					const choices =
						k === "antiChase"
							? { degrade: "降级", block: "拦截" }
							: typeof v === "string"
								? { S: "S", A: "A", B: "B", C: "C" }
								: null;
					if (choices && !Object.hasOwn(choices, v)) choices[v] = v;
					return field(
						settingLabels[k],
						choices
							? select(k, v, choices)
							: input(
									k,
									v,
									"number",
									k === "cooldownMinutes"
										? 'min="1" max="1440" step="any"'
										: 'min="0" step="any" max="' + (k.includes("RiskReward") ? 10 : 1) + '"',
								),
					);
				})
				.join("") +
			"</div><p>" +
			t("注意：调整冷却将覆盖各等级的独立时长。") +
			" " +
			t("等级策略") +
			" · " +
			esc(state.mode) +
			"</p>"
		);
	}
	function filters() {
		return state.filters
			.map((f) => {
				const id = esc(f.id);
				return (
					'<fieldset data-book="' +
					book(f.id) +
					'"><div class="sl-line"><label class="sl-check"><input type="checkbox" id="sl-e-' +
					id +
					'" ' +
					(f.enabled ? "checked" : "") +
					">" +
					filterName(f) +
					"</label>" +
					(book(f.id) ? "<small>" + t("仅实采") + "</small>" : "") +
					field("权重", input("w-" + id, f.weight, "number", 'min="0.01" max="5" step="any"')) +
					"</div>" +
					(f.params.length
						? box(
								"过滤器参数",
								'<div class="sl-grid">' +
									f.params
										.map((p) =>
											field(
												en() ? englishName(p.key) : p.label,
												input(
													"p-" + id + "-" + esc(p.key),
													p.value,
													"number",
													'step="any" min="' + p.min + '" max="' + p.max + '"',
												),
											),
										)
										.join("") +
									"</div>",
							)
						: "") +
					"</fieldset>"
				);
			})
			.join("");
	}
	function updateSource() {
		source = val("source");
		root.querySelectorAll('[data-book="true"]').forEach((node) => (node.disabled = source === "history"));
		control("hint").textContent = t(
			source === "history"
				? "合约行情按分钟收盘近似。盘口和持仓量过滤器仅可用实采快照评估。"
				: "按当前参数重放最近 240 个匹配时段内快照。采样间隔约 1 分钟，实际覆盖以报告为准。",
		);
	}
	function researchControls() {
		const available = state.research?.enabled;
		return (
			'<div class="sl-research">' +
			'<h3 class="ql-subtitle">' +
			t("AI 回测研究") +
			"</h3>" +
			(available
				? field(
						"研究方式",
						select("research", "off", {
							off: "仅规则回放",
							diagnosis: "AI 诊断",
							candidates: "AI 诊断与多方案回放",
						}),
					) +
					'<div id="sl-intent" hidden>' +
					field(
						"研究目标（可选）",
						'<textarea id="sl-goal" class="cyber-input" maxlength="400" rows="3" translate="no"></textarea>',
					) +
					"<small>" +
					t("每轮最多调用模型一次，可能产生费用。请勿输入密钥或账户信息。") +
					"</small>" +
					"<small>" +
					t("仅研究当前基线的前 70% 样本。AI 方案从基线独立生成，后 30% 用于验证。") +
					"</small>" +
					"<small>" +
					t("候选上限") +
					" · " +
					esc(state.research.maxCandidates) +
					"</small></div>"
				: "<p>" + t("AI 研究已关闭。可在配置 → 回测与量化研究中启用受限 AI 回测研究，重载后读取当前参数。") + "</p>") +
			"</div>"
		);
	}
	function updateResearch() {
		const active = control("research") && val("research") !== "off";
		if (control("intent")) control("intent").hidden = !active;
		control("run").textContent = t(active ? "运行回测并调用 AI" : "开始对照回测");
	}
	function studyView(study, incomplete) {
		if (!study) return "";
		const title = '<h3 class="ql-subtitle">' + t("AI 研究报告") + "</h3>";
		const audit = !study.model
			? ""
			: '<small translate="no">' +
				esc(study.model) +
				" · " +
				esc(study.elapsedMs ?? "—") +
				" ms · " +
				esc(study.usage?.inputTokens ?? "—") +
				" / " +
				esc(study.usage?.outputTokens ?? "—") +
				" tokens</small>";
		if (study.status !== "validated")
			return (
				'<div class="sl-research">' +
				title +
				audit +
				'<p class="sl-warn">' +
				t("AI 未返回可验证结果，已保留规则回测。未自动重试。") +
				"</p></div>"
			);
		const findings = study.findings
			.map(
				(f) =>
					'<article><strong translate="no">' +
					esc(f.finding) +
					'</strong><small translate="no">' +
					f.evidence.map((e) => esc(e.field) + " = " + esc(e.value)).join(" · ") +
					"</small>" +
					[
						["假设", f.hypothesis],
						["反证", f.counterEvidence],
						["验证建议", f.nextExperiment],
					]
						.map(([k, v]) => "<p>" + t(k) + ' · <span translate="no">' + esc(v) + "</span></p>")
						.join("") +
					"</article>",
			)
			.join("");
		const labels = { "-1": "手动对照" };
		const rows = study.trials.map((trial, i) => {
			labels[i] = "AI " + (i + 1);
			const metric = (k) => trial.metrics[k].find((x) => x.minutes === horizon);
			const early = metric("early"),
				late = metric("late"),
				base = metric("baseLate"),
				start = metric("baseEarly");
			const delta = (x, y) => (x.n && y.n ? fmt(x.net - y.net) : "—");
			const sparse = [early, late, base, start].some((x) => x.n < 20 || x.n !== x.total);
			const missing = incomplete || trial.variant.excluded.length || Object.keys(trial.variant.missing).length;
			const shadow = early.net > start.net && late.net > base.net && late.net > 0;
			return [
				labels[i],
				trial.changes.added + " / " + trial.changes.lost,
				early.n + " / " + late.n,
				delta(early, start),
				delta(late, base),
				t(missing || sparse ? "样本不足，仅观察" : shadow ? "建议影子复核" : "保留基线"),
			];
		});
		return (
			'<div class="sl-research">' +
			title +
			audit +
			(report.request.research?.goal ? '<p translate="no">' + esc(report.request.research.goal) + "</p>" : "") +
			"<p>" +
			t("样本外起点") +
			" · " +
			time(study.split) +
			"</p>" +
			(findings || "<p>" + t("没有通过证据校验的诊断。") + "</p>") +
			(study.rejected
				? '<p class="sl-warn">' + t("未通过校验或回放的方案") + " · " + esc(study.rejected) + "</p>"
				: "") +
			(rows.length
				? table(
						["回放方案", "新增 / 流失", "前段 / 后段样本", "前段净变化（基点）", "后段净变化（基点）", "规则建议"],
						rows,
					) +
					"<small>" +
					horizon +
					" " +
					t("分钟") +
					" · " +
					t("与基线比较。前后段均需完整且各至少 20 个样本，净值均改善且后段为正，才建议影子复核。") +
					"</small>" +
					field("下方对照方案", select("trial", trialIndex, labels))
				: "") +
			"</div>"
		);
	}
	let trialIndex = -1;
	function render(preserve = false) {
		const draft = preserve
			? [...root.querySelectorAll("input,select,textarea")].map((n) => [n.id, n.value, n.checked])
			: [];
		const opened = preserve ? [...root.querySelectorAll("details")].map((n) => n.open) : [];
		if (!state) {
			root.innerHTML =
				'<div class="sl-line"><span>' + esc(t(status)) + "</span>" + btn("reload", "读取当前参数") + "</div>";
			return;
		}
		const c = state.capture;
		root.innerHTML =
			'<header class="ql-header"><div class="ql-title-wrap"><h2 class="ql-title">' +
			t("信号放行对照") +
			'</h2><span class="ql-badge" data-tone="ok">' +
			t("手动确认应用") +
			'</span></div><p class="ql-muted">' +
			t("回测不下单。AI 研究按需调用，参数变更需单独确认。") +
			"</p></header>" +
			'<div class="sl-layout"><form id="sl-form"><div class="sl-grid">' +
			field(
				"回放数据",
				select("source", source, {
					history: "合约 K 线近似",
					capture: "实采扫描快照",
				}),
			) +
			field("币种（最多 3 个）", input("symbols", state.defaults?.symbols ?? "BTC, ETH", "text", 'maxlength="70"')) +
			field("结束时间（本地）", input("end", inputTime(Date.now()), "datetime-local")) +
			field("回看小时数", input("hours", state.defaults?.hours ?? 24, "number", 'min="1" max="72"')) +
			field("单边手续费（基点）", input("fee", state.defaults?.fee ?? 5, "number", 'step="any" min="0" max="100"')) +
			field(
				"单边滑点（基点）",
				input("slip", state.defaults?.slippage ?? 2, "number", 'step="any" min="0" max="200"'),
			) +
			"</div><p>" +
			t("以当前扫描参数为基线。最多 72 小时，币种数乘小时数不超过 96。") +
			"</p>" +
			'<div class="sl-note"><span id="sl-hint"></span><p>' +
			t(c.enabled ? "可用快照" : "采集已关闭") +
			" <b>" +
			c.count +
			"</b> · " +
			t("最近采集") +
			" " +
			time(c.last) +
			" · " +
			t("单次采集失败") +
			" " +
			c.missed +
			"</p></div>" +
			'<button id="sl-progress" type="button" class="cyber-btn" hidden></button>' +
			researchControls() +
			box("扫描与桥接门槛", settings(), true) +
			box("过滤器链", filters()) +
			'<div class="sl-actions">' +
			btn("reset", "恢复基线") +
			'<button type="submit" class="cyber-btn" id="sl-run">' +
			t("开始对照回测") +
			"</button></div>" +
			'<p role="status" id="sl-status"></p></form><section><div class="sl-line sl-reports">' +
			field(
				"回测记录",
				select("runs", report?.id || "", {
					"": "选择历史报告",
					...Object.fromEntries(state.runs.map((n) => [n, time(+n.slice(0, 13))])),
				}),
			) +
			"<small>" +
			t("保存最近 20 份报告") +
			"</small>" +
			btn("reload", "读取当前参数") +
			'</div><div id="sl-output"></div></section></div>';
		output();
		if (tick) {
			control("progress").hidden = false;
			paintProgress();
		}
		for (const [id, value, checked] of draft) {
			if (id === "sl-trial") continue;
			const n = el(id);
			if (n) {
				n.value = value;
				if (n.type === "checkbox") n.checked = checked;
			}
		}
		root.querySelectorAll("details").forEach((n, i) => {
			if (i < opened.length) n.open = opened[i];
		});
		updateSource();
		updateResearch();
		show(status, failed);
	}
	const progress = document.createElement("dialog");
	progress.className = "ql-apply-dialog sl-progress";
	progress.setAttribute("aria-labelledby", "sl-progress-title");
	document.body.append(progress);
	const stages = {
		snapshots: "读取实采快照",
		market: "准备历史行情",
		baseline: "回放当前基线",
		manual: "回放手动方案",
		research: "等待 AI 诊断",
		trial: "验证 AI 方案",
		save: "保存回测报告",
	};
	let tick, started, currentJob;
	function updateClock() {
		const seconds = Math.floor((Date.now() - started) / 1000);
		const stage = t(stages[currentJob?.stage] || "正在准备回测");
		const count = currentJob?.stage === "trial" ? " " + currentJob.index + " / " + currentJob.total : "";
		const message = stage + count + " · " + seconds + " s";
		if (control("elapsed")) control("elapsed").textContent = message;
		if (control("progress")) control("progress").textContent = message + " ↗";
	}
	function paintProgress() {
		progress.innerHTML =
			'<div class="ql-busy-card"><div class="ql-busy-spinner" aria-hidden="true"></div><h4 class="ql-busy-title" id="sl-progress-title">' +
			t("扫描器回测进行中") +
			'</h4><div class="ql-busy-elapsed" id="sl-elapsed"></div><p class="ql-muted">' +
			t("离开此窗口不会中断回测。") +
			"</p>" +
			btn("minimize", "后台运行") +
			"</div>";
		control("minimize").onclick = () => progress.close();
		updateClock();
	}
	function startProgress(job) {
		clearInterval(tick);
		currentJob = job;
		started = Date.now() - (job?.elapsed || 0);
		control("progress").hidden = false;
		paintProgress();
		if (root.offsetParent && !progress.open) progress.showModal();
		tick = setInterval(updateClock, 1000);
	}
	function stopProgress() {
		clearInterval(tick);
		tick = null;
		progress.close();
		if (control("progress")) control("progress").hidden = true;
	}
	const apply = document.createElement("dialog");
	apply.className = "ql-apply-dialog sl-apply";
	apply.setAttribute("aria-labelledby", "sl-apply-title");
	document.body.append(apply);
	let saving = false;
	apply.oncancel = (e) => {
		if (saving) e.preventDefault();
	};
	function fieldName(key) {
		const [group, param] = key.split(".");
		if (group === "cooldownMinutes" && param) return esc(param) + " · " + t("等级冷却（分钟）");
		if (!param) return esc(t(settingLabels[group] || group));
		const f = report.filters.find((v) => v.id === group);
		return filterName(f) + " · " + esc(param === "weight" ? t("权重") : param === "enabled" ? t("启用") : param);
	}
	async function previewApply() {
		if (!report || loading || waiting || apply.open) return;
		const choice = { id: report.id, trial: trialIndex };
		const trial = report.study?.trials?.[trialIndex] || report;
		const metric = (key) => trial.metrics[key].find((v) => v.minutes === horizon);
		const before = metric("baseLate"),
			after = metric("late");
		apply.innerHTML =
			'<div class="sl-dialog"><h3 id="sl-apply-title" class="ql-title">' +
			t("应用扫描参数") +
			'</h3><div id="sl-diff">' +
			t("正在读取参数…") +
			'</div><p class="sl-feedback" role="alert" id="sl-feedback"></p><div class="sl-dialog-actions">' +
			btn("cancel", "取消") +
			btn("confirm", "确认应用到系统") +
			"</div></div>";
		const cancel = control("cancel"),
			submit = control("confirm"),
			feedback = control("feedback"),
			diff = control("diff");
		cancel.onclick = () => apply.close();
		submit.disabled = true;
		apply.showModal();
		try {
			const { preview: p } = await api("/apply/preview", choice);
			if (!apply.open || !diff.isConnected) return;
			const badge = trialIndex < 0 ? t("手动对照") : "AI " + (trialIndex + 1);
			const title = badge + " · " + esc(report.request.symbols.join(" / ")) + " · " + time(report.end);
			const warnings = p.stale ? t("基线已变化，请重新回测。") : !p.changes.length ? t("没有可应用的差异。") : "";
			diff.innerHTML =
				"<p>" +
				title +
				'</p><p class="sl-notice">' +
				(p.network === "live" ? t("实盘环境") : esc(p.network)) +
				" · " +
				t("仅写入下表中的扫描参数，可能影响后续交易。") +
				"</p>" +
				table(
					["扫描参数项", "当前系统值", "回测目标值"],
					p.changes.map((c) => [fieldName(c.key), esc(c.before), esc(c.after)]),
				) +
				"<p>" +
				horizon +
				" " +
				t("分钟") +
				" · " +
				t("样本外数量") +
				" " +
				before.n +
				" → " +
				after.n +
				" · " +
				t("平均净变化（基点）") +
				" " +
				fmt(before.net) +
				" → " +
				fmt(after.net) +
				"</p>" +
				'<p class="sl-notice">' +
				t("信号回放不代表成交。样本不足或输入缺失时，请先进行影子复核。") +
				"</p>" +
				(p.token
					? '<label class="sl-consent"><input type="checkbox" id="sl-ack">' +
						t("已核对差异，允许修改系统扫描参数") +
						"</label>"
					: "");
			feedback.textContent = warnings;
			if (!p.token) return;
			const ack = control("ack");
			ack.onchange = () => {
				submit.disabled = !ack.checked;
			};
			submit.onclick = async () => {
				if (!ack.checked || saving) return;
				saving = submit.disabled = cancel.disabled = ack.disabled = true;
				try {
					await api("/apply", { ...choice, token: p.token, acknowledged: true });
					const activeReportId = report?.id || "";
					try {
						state = await api();
						render();
						if (activeReportId && state.runs?.includes(activeReportId)) {
							if (control("runs")) control("runs").value = activeReportId;
							await detail(activeReportId);
						}
					} catch {}
					await window.QuantUI?.refreshAfterConfigApply?.({ source: "scanner_lab", scopes: ["scanner"] });
					feedback.textContent = t("已保存并核验生效，已同步刷新系统参数。");
					cancel.textContent = t("完成并关闭");
					window.monitor?.showToast?.(t("扫描器回测"), t("已保存并核验生效，已同步刷新系统参数。"), "success");
				} catch (e) {
					feedback.textContent = t(errors[e.message] || "保存状态未知，请核对系统配置后再操作。");
				} finally {
					saving = cancel.disabled = false;
				}
			};
		} catch (e) {
			feedback.textContent = t(errors[e.message] || "请求失败，请重试");
		}
	}
	function show(key, error = false) {
		status = key;
		failed = error;
		if (control("status")) {
			control("status").textContent = t(key);
			control("status").classList.toggle("sl-error", error);
		}
		for (const id of ["run", "reset", "reload", "runs", "preview"])
			if (control(id)) control(id).disabled = !!waiting || loading;
	}
	function output() {
		const dst = control("output");
		if (!report) {
			dst.innerHTML =
				'<div class="sl-empty"><div class="sl-icon"><i></i><i></i><i></i><i></i></div>' +
				t("请先运行回测或选择历史报告") +
				"</div>";
			return;
		}
		const trial = report.study?.trials?.[trialIndex];
		const r = trial
				? {
						...report,
						...trial,
						request: { ...report.request, ...trial.patch },
					}
				: report,
			a = r.baseline,
			b = r.variant;
		const line = (key, x, y) =>
			'<div class="sl-stage"><span>' +
			t(key) +
			"</span><b>" +
			x +
			"</b><b>" +
			y +
			"</b><span>" +
			changed(x, y) +
			"</span>" +
			'<div class="sl-bars"><i style="width:' +
			(100 * x) / Math.max(1, x, y) +
			'%"></i><i style="width:' +
			(100 * y) / Math.max(1, x, y) +
			'%"></i></div></div>';
		const keys = (x, y) => [...new Set([...Object.keys(x), ...Object.keys(y)])];
		const comparison = (x, y, name) =>
			table(
				["筛选", "当前参数", "候选参数", "净变化"],
				keys(x, y)
					.filter((k) => k !== "selected")
					.map((k) => [name(k), x[k] || 0, y[k] || 0, changed(x[k] || 0, y[k] || 0)]),
			);
		const metricRows = Object.entries(samples).map(([key, title]) => {
			const m = r.metrics[key]?.find((x) => x.minutes === horizon);
			if (!m) return [];
			return [
				t(title),
				m.n + " / " + m.total,
				fmt(m.gross),
				fmt(m.funding),
				fmt(m.net),
				m.positive == null ? "—" : fmt(m.positive * 100) + "%",
				fmt(m.mfe),
				fmt(m.mae),
			];
		});
		const describe = (o) =>
			esc(t(reasons[o.reason] || o.reason)) +
			" · " +
			esc(o.grade || "—") +
			" " +
			(o.side ? t(o.side === "long" ? "多头" : "空头") : "") +
			" " +
			fmt(o.score) +
			"<small>" +
			esc(o.matched.join(" · ")) +
			"</small>";
		const params = Object.entries(r.request.settings).map(([key, value]) => [
			t(settingLabels[key]),
			esc(r.defaults[key]),
			esc(value),
		]);
		for (const change of r.request.filters) {
			const f = r.filters.find((x) => x.id === change.id);
			for (const k of ["weight", "enabled"])
				if (change[k] !== undefined)
					params.push([filterName(f) + " · " + t(k === "weight" ? "权重" : "启用"), String(f[k]), String(change[k])]);
			for (const [key, value] of Object.entries(change.params || {}))
				params.push([filterName(f) + " · " + esc(key), esc(f.params.find((p) => p.key === key)?.value), esc(value)]);
		}
		const coverage = [
			t("快照与基线不一致") + " " + a.diverged + " / " + a.checked,
			t("跳过快照") + " " + r.skipped,
			t("未覆盖过滤器") +
				" · " +
				(keys(
					Object.fromEntries(a.excluded.map((k) => [k, 1])),
					Object.fromEntries(b.excluded.map((k) => [k, 1])),
				).join(", ") || t("无")),
			t("缺失输入") +
				" · " +
				(keys(a.missing, b.missing)
					.map((k) => k + " " + (a.missing[k] || 0) + " / " + (b.missing[k] || 0))
					.join(", ") || t("无")),
		];
		if (r.fundingMissing?.length) coverage.push(t("资金费数据缺失") + " · " + r.fundingMissing.join(", "));
		if (r.observedFrom) coverage.push(t("观测区间") + " · " + time(r.observedFrom) + " — " + time(r.observedTo));
		const count = (x, k) => (x.hits[k] ? x.hits[k].matched + " / " + x.hits[k].tested : "—");
		const incomplete =
			r.fundingMissing?.length ||
			r.skipped ||
			a.diverged ||
			a.excluded.length ||
			b.excluded.length ||
			keys(a.missing, b.missing).length;
		dst.innerHTML =
			'<div class="sl-line"><b>' +
			esc(r.request.symbols.join(" · ")) +
			" · " +
			t(r.request.source === "capture" ? "实采扫描快照" : "合约 K 线近似") +
			"</b>" +
			'<div class="sl-line">' +
			btn("preview", "对比并应用") +
			btn("export", "导出报告") +
			"</div>" +
			"</div>" +
			"<p>" +
			time(r.from) +
			" — " +
			time(r.end) +
			" · " +
			t("单边手续费（基点）") +
			" " +
			r.request.fee +
			" · " +
			t("单边滑点（基点）") +
			" " +
			r.request.slippage +
			"</p>" +
			studyView(
				r.study,
				r.fundingMissing?.length ||
					r.skipped ||
					a.diverged ||
					a.excluded.length ||
					Object.keys(a.missing).length ||
					r.configurations > 1 ||
					r.versions > 1,
			) +
			'<div class="sl-kpi ql-kpi-grid">' +
			Object.entries({
				added: r.changes.added,
				lost: r.changes.lost,
				reversed: r.changes.reversed,
				kept: r.changes.kept,
			})
				.map(([k, n]) => '<div class="ql-kpi"><span>' + t(kinds[k]) + "</span><strong>" + n + "</strong></div>")
				.join("") +
			"</div>" +
			(incomplete ? '<p class="sl-warn">' + t("输入不足或采样不完整，仅供研究。") + "</p>" : "") +
			box(
				"参数差异",
				params.length ? table(["过滤器参数", "当前参数", "候选参数"], params) : t("同参数一致性检查"),
				!!params.length,
			) +
			'<div class="sl-stage sl-top">' +
			["分阶段放行", "当前参数", "候选参数", "净变化"].map((k) => "<span>" + t(k) + "</span>").join("") +
			"</div>" +
			Object.entries(stageLabels)
				.map(([k, title]) => line(title, a.counts[k], b.counts[k]))
				.join("") +
			line("入选批次", a.batches, b.batches) +
			"<p>" +
			t("按扫描时刻模拟分批。未模拟账户名额、周期冲突、限频和 AI 实际决策，入选不代表成交。") +
			"</p>" +
			box("数据覆盖", coverage.map((v) => "<p>" + esc(v) + "</p>").join(""), !!incomplete) +
			box(
				"拦截原因",
				comparison(a.reasons, b.reasons, (k) => esc(t(reasons[k] || k))),
			) +
			box(
				"各过滤器命中次数",
				table(
					["过滤器链", "当前参数", "候选参数"],
					keys(a.hits, b.hits).map((k) => [filterName(r.filters.find((f) => f.id === k)), count(a, k), count(b, k)]),
				),
			) +
			'<div class="sl-line"><h3 class="ql-subtitle">' +
			t("信号质量") +
			"</h3>" +
			select("horizon", horizon, Object.fromEntries([15, 60, 240].map((v) => [v, v + " " + t("分钟")]))) +
			"</div>" +
			table(
				["观察期", "有效样本", "毛收益", "资金费支出", "净收益", "净正收益占比", "最大有利波动", "最大不利波动"],
				metricRows,
			) +
			"<p>" +
			t(
				"未到期样本不计。下一完整分钟开盘价入场，按观察期末收盘价计算，扣除双边手续费和滑点。按可用数据计入资金费，未模拟挂单排队。数值为平均基点。",
			) +
			" " +
			t("前后段以时间的 70% 为界，前段预留 241 分钟隔离期。") +
			"</p>" +
			box(
				"差异明细",
				r.details.length
					? "<p>" +
							t("观测明细最多显示 100 条，优先展示入选变化。") +
							"</p>" +
							table(
								["时间（本地）", "币种", "变化", "当前参数", "候选参数"],
								r.details.map((d) => [time(d.x.at), esc(d.x.symbol), t(kinds[d.kind]), describe(d.x), describe(d.y)]),
							)
					: t("暂无可比较记录"),
			);
	}
	function payload() {
		const settings = {},
			filters = [];
		for (const [key, value] of Object.entries(state.values)) {
			const v = typeof value === "number" ? Number(val(key)) : val(key);
			if (v !== value) settings[key] = v;
		}
		for (const f of state.filters) {
			if (book(f.id) && source === "history") continue;
			const diff = { id: f.id },
				params = {};
			if (control("e-" + f.id).checked !== f.enabled) diff.enabled = !f.enabled;
			if (+val("w-" + f.id) !== f.weight) diff.weight = +val("w-" + f.id);
			for (const p of f.params) {
				const v = +val("p-" + f.id + "-" + p.key);
				if (v !== p.value) params[p.key] = v;
			}
			if (Object.keys(params).length) diff.params = params;
			if (Object.keys(diff).length > 1) filters.push(diff);
		}
		return {
			...(control("research") && val("research") !== "off"
				? {
						research: {
							mode: val("research"),
							goal: val("goal"),
							language: en() ? "en-US" : "zh-CN",
						},
					}
				: {}),
			source,
			revision: state.revision,
			filters,
			settings,
			hours: +val("hours"),
			end: new Date(val("end")).getTime(),
			fee: +val("fee"),
			slippage: +val("slip"),
			symbols: val("symbols")
				.toUpperCase()
				.trim()
				.split(/[,，\s]+/)
				.map((s) => s.replace(/_?USDT$/, "")),
		};
	}
	async function api(path = "", body) {
		const token = sessionStorage.getItem("auth_token");
		const response = await fetch("/api/scanner-lab" + path, {
			method: body ? "POST" : "GET",
			cache: "no-store",
			headers: {
				...(token ? { Authorization: "Bearer " + token } : {}),
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		const data = await response.json();
		if (!data.success || !response.ok) throw Error(data.error);
		return data;
	}
	function error(e) {
		stopProgress();
		loading = false;
		waiting = "";
		show(errors[e.message] || "请求失败，请重试", true);
		if (!state) render();
	}
	async function detail(name) {
		const data = name ? await api("/runs/" + encodeURIComponent(name)) : null;
		if (!control("runs") || control("runs").value !== name) return;
		trialIndex = -1;
		report = data?.report;
		output();
	}
	async function poll() {
		clearTimeout(timer);
		try {
			const data = await api();
			if (data.job?.state === "running" && waiting === data.job.id) {
				currentJob = data.job;
				updateClock();
				timer = setTimeout(poll, 1800);
				return;
			}
			if (!data.runs.includes(waiting)) throw Error(data.job?.error || "failed");
			state.runs = data.runs;
			state.capture = data.capture;
			trialIndex = -1;
			report = (await api("/runs/" + encodeURIComponent(waiting))).report;
			waiting = "";
			stopProgress();
			show("已完成");
			render(true);
			control("runs").value = report.id;
			if (root.offsetParent)
				control("output").scrollIntoView({
					block: "start",
					behavior: "smooth",
				});
		} catch (e) {
			error(e);
		}
	}
	async function open(force = false) {
		if (loading || waiting || (state && !force)) return;
		loading = true;
		status = "正在读取参数…";
		render();
		try {
			state = await api();
			source = state.defaults?.source ?? "history";
			horizon = state.defaults?.horizon ?? 60;
			report = null;
			loading = false;
			waiting = state.job?.state === "running" ? state.job.id : "";
			show(waiting ? "正在回放两组参数…" : "");
			render();
			if (waiting) {
				startProgress(state.job);
				void poll();
			} else if (state.runs.length) {
				control("runs").value = state.runs[0];
				await detail(state.runs[0]);
			}
		} catch (e) {
			error(e);
		}
	}
	root.addEventListener("submit", async (event) => {
		event.preventDefault();
		if (waiting || loading) return;
		loading = true;
		show("已送入回放队列");
		startProgress();
		try {
			const data = await api("/run", payload());
			waiting = data.id;
			loading = false;
			show("正在回放两组参数…");
			timer = setTimeout(poll, 1200);
		} catch (e) {
			error(e);
		}
	});
	root.addEventListener("change", (event) => {
		if (event.target.id === "sl-research") updateResearch();
		if (event.target.id === "sl-trial") {
			trialIndex = Number(val("trial"));
			output();
		}
		if (event.target.id === "sl-source") updateSource();
		if (event.target.id === "sl-runs")
			detail(val("runs")).catch((e) => show(errors[e.message] || "请求失败，请重试", true));
		if (event.target.id === "sl-horizon") {
			horizon = +val("horizon");
			output();
		}
	});
	root.addEventListener("click", async (event) => {
		const id = event.target.closest("button")?.id;
		if (id === "sl-progress" && tick) progress.showModal();
		if (id === "sl-preview") void previewApply();
		if (id === "sl-reset") {
			const names = ["symbols", "end", "hours", "fee", "slip"];
			const old = names.map(val);
			render();
			names.forEach((k, i) => (control(k).value = old[i]));
		}
		if (id === "sl-reload" && (!state || await window.QuantUI?.Modal?.confirm?.({message:t("确认重新加载参数并清空本页改动？"),tone:"warning"}))) void open(true);
		if (id === "sl-export" && report) {
			const a = document.createElement("a");
			a.href = URL.createObjectURL(
				new Blob([JSON.stringify(report, null, 2)], {
					type: "application/json",
				}),
			);
			a.download = "scanner-" + report.id;
			a.click();
			setTimeout(() => URL.revokeObjectURL(a.href), 1000);
		}
	});
	function activate(target) {
		const mode =
			target === true || target === "scanner"
				? "scanner"
				: target === "us_equity"
					? "us_equity"
					: "quant";
		window.QuantUI?.AppNav?.writeHash({
			tab: "tab-intelligent-backtest",
			subTab: mode,
		});
		const eqLab = el("us-equity-lab");
		root.hidden = mode !== "scanner";
		quant.hidden = mode !== "quant";
		if (eqLab) eqLab.hidden = mode !== "us_equity";
		el("lab-quant")?.setAttribute("aria-pressed", String(mode === "quant"));
		el("lab-scan")?.setAttribute("aria-pressed", String(mode === "scanner"));
		el("lab-us-equity")?.setAttribute("aria-pressed", String(mode === "us_equity"));
		if (mode === "scanner") void open();
		else if (mode === "us_equity") {
			if (eqLab) window.QuantI18n?.apply?.(eqLab);
			window.UsEquityPerp?.syncBacktestPanel?.();
			window.usEquityBacktestLab?.activate?.();
		} else {
			window.quantLabBacktest.activate();
		}
		if (typeof CustomEvent === "function") {
			window.dispatchEvent(new CustomEvent("quant:lab-activated", { detail: { mode } }));
		}
	}
	el("lab-scan")?.addEventListener("click", () => activate("scanner"));
	el("lab-quant")?.addEventListener("click", () => activate("quant"));
	el("lab-us-equity")?.addEventListener("click", () => activate("us_equity"));
	document.addEventListener("quant:locale", () => {
		if (apply.open && !saving) apply.close();
		if (state) render(true);
	});
	window.scannerLab = { active: () => !root.hidden, open, activate };
})();
