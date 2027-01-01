(() => {
	const root = document.getElementById("tab-tokenized-equities");
	if (!root) return;

	const LIVE_PHRASE_DEFAULT = "确认启用美股永续正式盘实盘执行";
	const t = (key, params) => {
		if (window.QuantI18n && typeof window.QuantI18n.t === "function") {
			return window.QuantI18n.t(key, params);
		}
		if (!params) return key;
		return String(key).replace(/\{(\w+)\}/g, (_, k) =>
			params[k] !== undefined ? String(params[k]) : `{${k}}`,
		);
	};

	const el = (id) => document.getElementById(id);
	const setBound = (node, key, params) => {
		if (!node) return;
		if (window.QuantI18n && typeof window.QuantI18n.bind === "function") {
			window.QuantI18n.bind(node, key, params);
		} else {
			node.textContent = t(key, params);
		}
	};

	const state = {
		activeTab: "dashboard",
		selectedSymbol: "NVDAUSDT",
		timeframe: "15m",
		searchQuery: "",
		status: null,
		catalog: null,
		config: null,
		contextConfig: null,
		orderbook: null,
		candles: [],
		loading: false,
		configUnlocked: false,
		liveExecutionAllowed: false,
		liveExecutionPhrase: LIVE_PHRASE_DEFAULT,
		backtestResult: null,
		chart: null,
		candleSeries: null,
		volumeSeries: null,
		chartKit: null,
		extremaOverlay: null,
		priceLines: [],
		recommendedWatchlist: null,
		cycles: [],
		cyclesPage: 1,
		cyclesPageSize: 10,
		cyclesTotal: 0,
		cyclesTotalPages: 1,
		radar: null,
		radarTab: "matrix",
		radarSearch: "",
		radarWatchlistOnly: false,
		auditStatusFilter: "all",
		auditSearch: "",
		selectedAuditCycleId: null,
		perfMode: "all",
		perfData: null,
		calendarInstance: null,
		resizeObserver: null,
		lastRefreshAt: null,
	};

	function getAuthHeaders(extra = {}) {
		const token =
			window.TradingAuditUI?.getAuthToken?.() ||
			sessionStorage.getItem("auth_token") ||
			localStorage.getItem("auth_token") ||
			"";
		return token
			? { Authorization: `Bearer ${token}`, ...extra }
			: { ...extra };
	}

	function toast(title, msg, type = "info") {
		if (window.monitor && typeof window.monitor.showToast === "function") {
			window.monitor.showToast(t(title), msg, type);
		}
	}

	function esc(value) {
		return String(value ?? "")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
	}

	function fmtNum(val, digits = 2, fallback = "--") {
		const n = Number(val);
		if (!Number.isFinite(n)) return fallback;
		return n.toLocaleString("en-US", {
			minimumFractionDigits: digits,
			maximumFractionDigits: digits,
		});
	}

	function fmtPrice(val) {
		const n = Number(val);
		if (!Number.isFinite(n) || n <= 0) return "--";
		const digits = n >= 1000 ? 2 : n >= 10 ? 2 : 4;
		return fmtNum(n, digits);
	}

	function fmtPct(val, digits = 2) {
		const n = Number(val);
		if (!Number.isFinite(n)) return "--";
		const sign = n > 0 ? "+" : "";
		return `${sign}${n.toFixed(digits)}%`;
	}

	function fmtCompactUsdt(val) {
		const n = Number(val);
		if (!Number.isFinite(n)) return "--";
		if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
		if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
		if (Math.abs(n) >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
		return `$${n.toFixed(2)}`;
	}

	function fmtTime(iso) {
		if (!iso) return "--";
		const d = new Date(iso);
		if (Number.isNaN(d.getTime())) return String(iso);
		try {
			return d.toLocaleString(document.documentElement.lang || "zh-CN", {
				hour12: false,
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
			});
		} catch {
			return d.toISOString().replace("T", " ").slice(5, 19);
		}
	}

	function modeLabel(mode) {
		if (mode === "live") return t("正式盘实盘 (live)");
		if (mode === "testnet") return t("测试网执行 (testnet)");
		return t("模拟演练 (dry_run)");
	}

	function sessionLabel(code, fallback) {
		const map = {
			regular: "常规盘 (美东)",
			premarket: "盘前 (美东)",
			postmarket: "盘后 (美东)",
			afterhours: "盘后 (美东)",
			overnight: "夜盘 (美东)",
			closed: "休市 (美东)",
		};
		return t(map[code] || fallback || "休市 (美东)");
	}

	function cycleStatusLabel(status) {
		const map = {
			expired:"挂单到期 · 未成交", cancelled:"已撤单", unfilled:"未成交", rejected:"已拒绝",
			executed: "已执行", partial:"部分执行", reconciling:"待核验", resting:"挂单中",
			wait: "等待回调",
			hold: "观望",
			blocked: "已阻断",
			failed: "执行失败",
		};
		return t(map[status] || status || "观望");
	}

	function decisionModeLabel(mode) {
		if (mode === "quant_only") return "纯量化直通";
		if (mode === "ai_only") return "仅 AI 组合";
		return "量化+AI 裁决";
	}

	function modelLabel(raw) {
		const key = String(raw || "").trim();
		const map = {
			us_equity_quant_gate_hold: "量化闸门静默（$0 Token）",
			us_equity_three_engine_hold: "三引擎持仓静默托管（$0 Token）",
			us_equity_quant_only: "纯量化直通引擎",
			deterministic: "确定性规则引擎",
		};
		if (!key) return t("确定性规则引擎");
		return map[key] ? t(map[key]) : key;
	}

	function strategyLabel(id) {
		const map = {
			xsec_momentum: "横截面动量 (L3/S3)",
			ibs_rsi2_daily: "蓝筹恐慌回归 (IBS+RSI2)",
			crypto_proxy_zscore: "BTC 跨市场残差 (COIN)",
			trend_pullback: "趋势回踩 (15m)",
			volatility_breakout: "波动突破 (15m)",
			orb_30m_regular: "开盘突破 (ORB 30m)",
			midterm_4h_trend: "4H 波段趋势",
		};
		return id ? t(map[id] || id) : t("无命中");
	}

	function exitReasonLabel(reason) {
		const map = {
			stop_loss: "硬止损",
			breakeven_stop: "保本止损",
			take_profit: "目标止盈",
			signal_exit: "策略主动退出",
			max_holding: "持仓超时",
			weekend_guard: "周五防跳空",
			end_of_test: "回测结束平仓",
		};
		return t(map[reason] || reason || "--");
	}

	function trendLabel(dir) {
		const map = {
			bullish: "偏多",
			bearish: "偏空",
			neutral: "中性",
			mixed: "分歧",
			unknown: "未知",
		};
		return t(map[dir] || "未知");
	}

	function biasLabel(bias) {
		const map = {
			long_only: "仅看多",
			short_only: "仅看空",
			both_allowed: "多空皆可",
			no_new_position: "禁止新开仓",
			unknown: "未知",
		};
		return t(map[bias] || "未知");
	}

	function riskLevelLabel(level) {
		const map = { low: "低风险", medium: "中风险", high: "高风险", unknown: "未知" };
		return t(map[level] || "未知");
	}

	function restingStatusLabel(status) {
		const map = {
			preparing: "准备提交",
			uncertain: "待回查",
			open: "挂单中",
			filled: "已成交",
			partially_filled: "部分成交",
			cancelled: "已撤单",
			expired: "已过期",
			failed: "失败",
		};
		return t(map[status] || status || "挂单中");
	}

	function budgetReasonLabel(code) {
		if (!code) return t("不可开仓");
		const key = String(code).trim();
		const map = {
			max_concurrent_positions: "美股合约名额已满",
			duplicate_symbol_resting_order: "同一合约已有活动开仓挂单",
			resting_cancel_not_allowed: "挂单不符合自动撤单条件",
			resting_cancel_recheck: "撤单结果变化，等待重新评估",
			resting_orders_unavailable: "开仓挂单状态未知，暂停开仓",
			equity_position_recheck: "交易所美股持仓待核验，暂停开仓",
			already_resting: "已有活动挂单",
			already_held: "已有持仓",
			sector_limit_exceeded: "同板块持仓已满",
			spread_too_wide: "买卖点差过宽",
			below_min_notional: "低于最小名义金额",
			depth_insufficient: "盘口深度不足",
			session_closed: "当前时段休市",
			calendar_closed_or_unknown: "美股日历休市或未核验",
			no_eligible_contracts: "无授权可交易标的",
			budget_missing: "独立预算未配置",
			outside_strategy_scope: "不在该策略标的池",
			not_watchlisted: "未加入白名单",
			macro_event_risk_block: "宏观事件静默窗口",
			invalid_price: "行情价格无效",
			invalid_margin: "开仓保证金无效",
			max_leverage_exceeded: "超出杠杆上限",
			symbol_budget_exceeded: "超出单标保证金上限",
			total_budget_exceeded: "超出总保证金上限",
			llm_confidence_too_low: "置信度低于门槛",
			spread_required: "缺少买卖盘口价",
			depth_required: "缺少盘口深度",
			incomplete_rebalance: "样本不全暂停再平衡",
			overnight_entries_disabled: "夜盘开仓已关闭",
			pre_weekend_guard: "周五尾盘防跳空",
			premarket_gate_paused: "盘前环境闸门暂停",
			premarket_event_symbol_blocked: "盘前AI事件屏蔽",
			premarket_macro_bias_blocked: "盘前5日方向过滤",
			premarket_stock_htf_blocked: "个股5日趋势过滤",
			context_no_new_position: "上下文禁开新仓",
			context_event_risk_high: "高事件风险拦截",
			insufficient_available_cash: "可用余额不足",
			reference_required: "缺少指数参考价",
			reference_deviation_too_wide: "标指偏离过大",
			module_disabled: "模块未启用",
			live_gate_closed: "实盘开关未开启",
			live_env_gate_closed: "服务端实盘未授权",
			max_concurrent_resting_orders: "活动挂单已满",
			resting_limit_disabled: "限价挂单已关闭",
			equity_proxy_stop_cooldown: "跨市场残差同向止损冷却中（6 小时）",
			equity_proxy_cooldown_unavailable: "跨市场残差止损记录待核验",
			xsec_capacity_or_pair_unavailable: "横截面挂单额度不足或缺少配对标的",
			xsec_waiting_receipts: "横截面挂单待结算",
			xsec_quantity_mismatch: "横截面持仓与委托数量不符",
			xsec_holdings_changed: "横截面持仓或保护待核验",
			xsec_need_short: "仅允许补空",
			xsec_need_long: "仅允许补多",
			xsec_peer_unavailable: "对侧挂单失败，已申请撤回首腿",
			invalid_passive_limit_price: "非被动挂单价",
			limit_too_far: "挂单偏离过大",
			session_disallows_new_entries: "当前时段禁开新仓",
			llm_call_failed: "模型调用异常",
		};
		if (map[key]) return t(map[key]);
		if (key.startsWith("confidence_below_threshold")) return t("置信度低于门槛");
		if (key.startsWith("candidate_budget_blocked:")) {
			return budgetReasonLabel(key.split(":")[1]);
		}
		if (key.startsWith("blocked:")) {
			return key
				.slice(8)
				.split(",")
				.map((item) => budgetReasonLabel(item))
				.join(" / ");
		}
		return key;
	}

	function setTab(target) {
		state.activeTab = target || "dashboard";
		if(state.activeTab==="config" && !dirty) void requestObservation("load");
		root.querySelectorAll("[data-equity-tab-target]").forEach((btn) => {
			const active = btn.dataset.equityTabTarget === state.activeTab;
			btn.classList.toggle("is-active", active);
			btn.setAttribute("aria-current", active ? "true" : "false");
		});
		root.querySelectorAll("[data-equity-tab-panel]").forEach((panel) => {
			panel.hidden = panel.dataset.equityTabPanel !== state.activeTab;
		});
		if (state.activeTab === "dashboard") {
			requestAnimationFrame(() => resizeChart());
			if (!state.radar) void loadRadar();
		} else if (state.activeTab === "audit") {
			renderAuditWorkspace();
		} else if (state.activeTab === "ledger") {
			void loadPerformance(state.perfMode);
		}
	}

	function renderHeaderAndKpis() {
		const data = state.status;
		if (!data) return;
		const settings = data.settings || {};
		const session = data.session || {};
		const sessionRisk = data.sessionRisk || {};
		const scheduler = data.scheduler || {};
		const riskSummary = data.riskSummary || {};
		const mode = settings.executionMode || "dry_run";
		const liveReady = mode === "live" && settings.liveEnabled && data.liveExecutionAllowed;

		const pill = el("equity-mode-pill");
		const decisionPill = el("equity-decision-mode-pill");
		if (decisionPill) {
			setBound(decisionPill, decisionModeLabel(settings.decisionMode));
		}
		if (pill) {
			pill.dataset.mode = mode;
			setBound(
				pill,
				mode === "live"
					? "正式盘实盘 (live)"
					: mode === "testnet"
						? "测试网执行 (testnet)"
						: "模拟演练 (dry_run)",
			);
			const tip =
				mode === "live"
					? liveReady
						? t("当前处于币安正式盘实盘模式，新开仓将提交真实 USDT 订单并强制挂载币安原生止损。")
						: t("已选择 live 模式但实盘闸门未完全开启（需同时满足环境变量与人工确认），当前禁止真实下单。")
					: mode === "testnet"
						? t("当前连接币安测试网（demo-fapi.binance.com），所有美股永续订单仅在测试网执行，与加密引擎完全隔离。")
						: t("当前为 dry_run 模拟演练模式，使用币安真实美股行情与指数价进行决策和独立模拟记账，不向交易所发单。");
			pill.title = tip;
		}

		const refreshEl = el("equity-last-refresh");
		if (refreshEl) {
			if (state.lastRefreshAt) {
				setBound(refreshEl, "最近刷新：{time}", { time: fmtTime(state.lastRefreshAt) });
			} else {
				setBound(refreshEl, "尚未刷新");
			}
		}

		// KPI 1: Module & Execution Mode
		const kpiEnabled = el("equity-kpi-enabled");
		const kpiModeSub = el("equity-kpi-mode-sub");
		if (kpiEnabled) kpiEnabled.textContent = settings.enabled ? t("已启用") : t("已暂停");
		if (kpiModeSub) {
			kpiModeSub.textContent = t("模式：{mode} · 杠杆 ≤ {lev}x", {
				mode: mode,
				lev: settings.maxLeverage || 2,
			});
		}

		// KPI 2: US Eastern Session
		const kpiSession = el("equity-kpi-session");
		const kpiSessionSub = el("equity-kpi-session-sub");
		if (kpiSession) {
			kpiSession.innerHTML = `<span class="equity-session-badge" data-session="${esc(session.session || "closed")}">${esc(sessionLabel(session.session, session.label))}</span>`;
		}
		if (kpiSessionSub) {
			kpiSessionSub.textContent = sessionRisk.allowNewEntries
				? t("允许新开仓 · 周期 {min} 分钟", { min: sessionRisk.llmIntervalMinutes || 15 })
				: t("当前时段禁止新开仓（仅持仓保护）");
		}

		// KPI 3: Binance Catalog & Watchlist
		const kpiCatalog = el("equity-kpi-catalog");
		const kpiCatalogSub = el("equity-kpi-catalog-sub");
		const watchLen = Array.isArray(settings.watchlist) ? settings.watchlist.length : 0;
		const catalogCount = Number(data.catalogCount || state.catalog?.items?.length || 0);
		if (kpiCatalog) kpiCatalog.textContent = t("{count} 个在线", { count: catalogCount });
		if (kpiCatalogSub) kpiCatalogSub.textContent = t("已监控白名单 {n} 个标的", { n: watchLen });

		// KPI 4: Budget & Margin
		const kpiBudget = el("equity-kpi-budget");
		const kpiBudgetSub = el("equity-kpi-budget-sub");
		if (kpiBudget) kpiBudget.textContent = `${fmtNum(riskSummary.budgetUsdt ?? settings.budgetUsdt, 0)} USDT`;
		if (kpiBudgetSub) {
			kpiBudgetSub.textContent = t("已用 {used} / 剩余 {rem} USDT", {
				used: fmtNum(riskSummary.usedMarginUsdt || 0, 1),
				rem: fmtNum(riskSummary.remainingMarginUsdt || 0, 1),
			});
		}

		// KPI 5: Open Positions & Resting Orders
		const kpiPos = el("equity-kpi-positions");
		const kpiPosSub = el("equity-kpi-positions-sub");
		const held = Number(riskSummary.heldContracts ?? riskSummary.openPositions ?? data.state?.positions?.length ?? 0);
		const resting = Number(riskSummary.activeRestingOrders ?? data.restingOrders?.length ?? 0);
		const occupied = Number(riskSummary.occupiedContracts ?? (held + resting));
		const maxPos = Number(riskSummary.maxConcurrentPositions ?? settings.maxConcurrentPositions ?? 2);
		const maxOrders = Number(riskSummary.restingMaxConcurrent ?? settings.restingMaxConcurrent ?? 2);
		if (kpiPos) kpiPos.textContent = `${occupied} / ${maxPos}`;
		setBound(kpiPosSub, "持仓 {held} · 挂单 {resting}/{max} · 剩余 {free}", {
			held, resting, max: maxOrders, free: Math.max(0, maxPos - occupied),
		});
		setBound(el("equity-kpi-positions-risk"), "风险 {risk} USDT · 流水 {trades} 笔", {
			risk: fmtNum(riskSummary.totalRiskUsd || 0, 2),
			trades: data.state?.trades?.length || 0,
		});

		// KPI 6: Scheduler & Latest Cycle
		const kpiSched = el("equity-kpi-scheduler");
		const kpiSchedSub = el("equity-kpi-scheduler-sub");
		if (kpiSched) {
			kpiSched.textContent = scheduler.running
				? t("决策运行中")
				: scheduler.started
					? t("自动调度中")
					: t("手动模式");
		}
		if (kpiSchedSub) {
			const latestCycle = Array.isArray(data.cycles) ? data.cycles[0] : null;
			kpiSchedSub.textContent = latestCycle
				? t("最近周期：{status} ({time})", {
						status: cycleStatusLabel(latestCycle.status),
						time: fmtTime(latestCycle.asOf),
					})
				: t("尚无结构化决策周期");
		}

		// SPY / QQQ Benchmark Strip + Pre-Market Regime & AI Gate summary
		const benchStrip = el("equity-benchmark-strip");
		if (benchStrip) {
			const bm = data.benchmarks;
			const pm = data.preMarketGate;
			const bmHtml = !bm || (!bm.spy?.available && !bm.qqq?.available)
				? `<span class="equity-benchmark-tag">${esc(t("美股基准"))}</span><span class="text-dim">${esc(t("运行一次组合决策后显示 SPYUSDT / QQQUSDT 实时基准趋势（不依赖 BTC）"))}</span>`
				: (() => {
					const fmtBm = (item) => {
						if (!item || !item.available) return `<span class="equity-benchmark-item" translate="no"><strong>${esc(item?.symbol || "--")}</strong> --</span>`;
						const ret24 = item.return24h !== null ? item.return24h * 100 : null;
						const cls = ret24 > 0 ? "equity-positive" : ret24 < 0 ? "equity-negative" : "";
						return `<span class="equity-benchmark-item"><strong translate="no">${esc(item.symbol)}</strong> <span translate="no">$${esc(fmtPrice(item.price))}</span> <span class="${cls}" translate="no">${esc(fmtPct(ret24))}</span> <span class="equity-badge equity-badge-info">${esc(trendLabel(item.trend))}</span></span>`;
					};
					return `<span class="equity-benchmark-tag">${esc(t("美股基准"))}</span>${fmtBm(bm.spy)}${fmtBm(bm.qqq)}`;
				})();

			let pmHtml = "";
			if (pm) {
				const biasMap = {
					both: t("双向"),
					long_only: t("仅做多"),
					short_only: t("仅做空"),
					paused: t("暂停开仓"),
				};
				const modeMap = {
					off: t("关闭"),
					balanced: t("均衡"),
					strict: t("严格"),
				};
				const scaleTone = pm.effectiveRiskScale <= 0 ? "equity-badge-danger" : pm.effectiveRiskScale < 1 ? "equity-badge-warn" : "equity-badge-ok";
				const srcTag = pm.mode === "off"
					? ""
					: pm.ai?.source === "ai_llm"
						? `<span class="equity-badge equity-badge-info">AI+${esc(t("量化"))}</span>`
						: `<span class="equity-badge">${esc(t("量化基线"))}</span>`;
				const blockedText = Array.isArray(pm.blockedSymbols) && pm.blockedSymbols.length
					? ` <span class="equity-badge equity-badge-warn" translate="no">${esc(t("事件屏蔽"))}: ${esc(pm.blockedSymbols.join(","))}</span>`
					: "";
				const tipText = [pm.summary, pm.ai?.rationale].filter(Boolean).join(" — ");
				pmHtml = `<span class="equity-benchmark-item" style="margin-left:auto;display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;" title="${esc(tipText)}">
					<span class="equity-benchmark-tag">${esc(t("盘前闸门"))}</span>
					<span class="equity-badge">${esc(modeMap[pm.mode] || pm.mode)}</span>
					<span class="equity-badge ${scaleTone}">${esc(biasMap[pm.effectiveBias] || pm.effectiveBias)} · ${Number(pm.effectiveRiskScale ?? 1).toFixed(1)}x</span>
					${srcTag}${blockedText}
					<button type="button" class="cyber-btn equity-mini-btn" id="equity-premarket-refresh-btn" style="padding:2px 8px;font-size:11px;">${esc(t("刷新盘前评估"))}</button>
				</span>`;
			}
			benchStrip.innerHTML = `${bmHtml}${pmHtml}`;
			const pmRefreshBtn = el("equity-premarket-refresh-btn");
			if (pmRefreshBtn) {
				pmRefreshBtn.addEventListener("click", async () => {
					pmRefreshBtn.disabled = true;
					pmRefreshBtn.textContent = t("评估中…");
					try {
						const resp = await fetch("/api/tokenized-stock-contracts/premarket-gate/refresh", {
							method: "POST",
							headers: getAuthHeaders({ "Content-Type": "application/json" }),
						});
						const body = await resp.json().catch(() => ({}));
						if (!resp.ok || body.success === false) {
							throw new Error(body.error || `HTTP ${resp.status}`);
						}
						if (state.status && body.preMarketGate) {
							state.status.preMarketGate = body.preMarketGate;
							renderHeaderAndKpis();
						}
						toast(t("盘前闸门"), t("盘前环境与 AI 事件闸门已更新"), "success");
					} catch (err) {
						toast(t("盘前闸门"), `${t("刷新盘前评估失败")}: ${err.message}`, "error");
						pmRefreshBtn.disabled = false;
						pmRefreshBtn.textContent = t("刷新盘前评估");
					}
				});
			}
		}
	}

	function getFilteredCatalogItems() {
		const items = Array.isArray(state.catalog?.items) ? state.catalog.items : [];
		const q = state.searchQuery.trim().toUpperCase();
		const filtered = q
			? items.filter(
					(item) =>
						item.symbol.includes(q) ||
						item.baseSymbol.includes(q),
				)
			: items;
		if (filtered.length > 0) return filtered;
		const wl = state.status?.settings?.watchlist || [];
		return wl.map((w) => ({
			symbol: w.symbol,
			baseSymbol: w.baseSymbol,
			lastPrice: null,
			changePercent24h: null,
			quoteVolume24h: null,
			inWatchlist: true,
		}));
	}

	function renderCatalogControls() {
		const select = el("equity-symbol-select");
		if (select) {
			const items = getFilteredCatalogItems();
			const watchSet = new Set((state.status?.settings?.watchlist || []).map((w) => w.symbol));
			const sorted = [...items].sort((a, b) => {
				const aw = watchSet.has(a.symbol) ? 1 : 0;
				const bw = watchSet.has(b.symbol) ? 1 : 0;
				if (aw !== bw) return bw - aw;
				return (b.quoteVolume24h ?? -1) - (a.quoteVolume24h ?? -1);
			});
			if (sorted.length && !sorted.some((i) => i.symbol === state.selectedSymbol)) {
				state.selectedSymbol = sorted[0].symbol;
			}
			select.innerHTML = sorted
				.map((item) => {
					const star = watchSet.has(item.symbol) ? "★ " : "";
					const px = item.lastPrice ? ` $${fmtPrice(item.lastPrice)}` : "";
					const chg = item.changePercent24h !== null && item.changePercent24h !== undefined ? ` (${fmtPct(item.changePercent24h)})` : "";
					const selected = item.symbol === state.selectedSymbol ? " selected" : "";
					return `<option value="${esc(item.symbol)}"${selected}>${esc(star + item.symbol + px + chg)}</option>`;
				})
				.join("");
		}

		// Render preset quick-select chips in both dashboard & config
		const presets = state.catalog?.presets || state.status?.presets || [];
		const renderPresetsInto = (container, mode) => {
			if (!container) return;
			if (!presets.length) {
				container.innerHTML = "";
				return;
			}
			const label = mode === "config" ? t("加入自选观察草稿") : t("快捷切换：");
			container.innerHTML =
				`<span class="equity-preset-label">${esc(label)}</span>` +
				presets
					.map((group) => {
						const avail = Array.isArray(group.availableSymbols) ? group.availableSymbols : [];
						const countText = `${avail.length}`;
						return `<button type="button" class="equity-preset-chip" data-equity-preset-id="${esc(group.id)}" data-equity-preset-mode="${mode}" title="${esc(t(group.description || ""))}">${esc(t(group.label))} (${esc(countText)})</button>`;
					})
					.join("");
		};
		renderPresetsInto(el("equity-dashboard-presets"), "dashboard");
		renderPresetsInto(el("equity-config-presets"), "config");
		const stratPresetBox = el("equity-strategy-presets");
		if (stratPresetBox) {
			stratPresetBox.innerHTML =
				`<span class="equity-preset-label">${esc(t("策略方案快填："))}</span>` +
				`<button type="button" class="equity-preset-chip" data-equity-strategy-preset="three_engine_b" title="${esc(t("横截面动量L3/S3 + 蓝筹8股IBS+RSI2 + BTC锚定COIN残差回归（0.55x降权+6h冷却） · 尾盘GTX · 1%风险（需点击保存配置生效）"))}">${esc(t("方案B 三引擎全量（动量+IBS+跨市场）"))}</button>` +
				`<button type="button" class="equity-preset-chip" data-equity-strategy-preset="dual_engine_a" title="${esc(t("横截面动量L3/S3 + 蓝筹8股IBS+RSI2 · 纯美股无加密关联 · 尾盘GTX · 1%风险（需点击保存配置生效）"))}">${esc(t("方案A 双引擎稳健（动量+IBS）"))}</button>`;
		}
	}

	function renderOrderbook() {
		const ob = state.orderbook;
		const set = (id, val, cls = "") => {
			const node = el(id);
			if (!node) return;
			node.textContent = val;
			node.classList.remove("equity-positive", "equity-negative");
			if (cls) node.classList.add(cls);
		};
		if (!ob || !ob.success) {
			["equity-ob-last", "equity-ob-bid", "equity-ob-ask", "equity-ob-spread", "equity-ob-depth", "equity-ob-index", "equity-ob-deviation", "equity-ob-funding", "equity-ob-vol24h"].forEach((id) => set(id, "--"));
			return;
		}
		const summary = ob.summary || {};
		set("equity-ob-last", fmtPrice(ob.lastPrice || summary.mid));
		set("equity-ob-bid", fmtPrice(summary.bestBid));
		set("equity-ob-ask", fmtPrice(summary.bestAsk));
		set("equity-ob-spread", Number.isFinite(Number(summary.spreadBps)) ? `${fmtNum(summary.spreadBps, 2)} bps` : "--");
		set("equity-ob-depth", fmtCompactUsdt(summary.depthUsdt));
		set("equity-ob-index", fmtPrice(ob.indexPrice));
		const dev = Number(ob.indexDeviationBps);
		set(
			"equity-ob-deviation",
			Number.isFinite(dev) ? `${dev > 0 ? "+" : ""}${dev.toFixed(2)} bps` : "--",
			Number.isFinite(dev) && Math.abs(dev) > 80 ? "equity-negative" : "",
		);
		const fr = Number(ob.fundingRate);
		set(
			"equity-ob-funding",
			Number.isFinite(fr) ? `${(fr * 100).toFixed(4)}%` : "--",
			Number.isFinite(fr) ? (fr >= 0 ? "equity-positive" : "equity-negative") : "",
		);
		set("equity-ob-vol24h", fmtCompactUsdt(ob.quoteVolume24h));
	}

	function ensureChart() {
		const container = el("equity-kline-canvas");
		if (!container || !window.LightweightCharts) return false;
		if (!state.chart) {
			const kit = window.QuantUI?.TradingChartKit;
			const chartOpts = kit
				? kit.createChartOptions({
						width: Math.max(260, container.clientWidth || 520),
						height: container.clientHeight || 360,
					})
				: {
						width: Math.max(260, container.clientWidth || 520),
						height: container.clientHeight || 360,
						layout: {
							background: { color: "#050b14" },
							textColor: "rgba(198, 214, 228, 0.78)",
							fontSize: 11,
						},
						grid: {
							vertLines: { color: "rgba(125, 165, 195, 0.065)" },
							horzLines: { color: "rgba(125, 165, 195, 0.065)" },
						},
						rightPriceScale: {
							borderColor: "rgba(125, 165, 195, 0.18)",
							scaleMargins: { top: 0.12, bottom: 0.2 },
						},
						timeScale: {
							borderColor: "rgba(125, 165, 195, 0.18)",
							timeVisible: true,
							secondsVisible: false,
						},
						crosshair: { mode: 0 },
					};
			state.chart = window.LightweightCharts.createChart(container, chartOpts);
			const candleOpts = kit
				? kit.createCandleSeriesOptions({ formatPrice: (price) => fmtPrice(price) })
				: {
						upColor: "#0ecb81",
						downColor: "#f6465d",
						borderVisible: true,
						borderUpColor: "#0ecb81",
						borderDownColor: "#f6465d",
						wickUpColor: "#0ecb81",
						wickDownColor: "#f6465d",
					};
			state.candleSeries =
				typeof state.chart.addCandlestickSeries === "function"
					? state.chart.addCandlestickSeries(candleOpts)
					: state.chart.addSeries(window.LightweightCharts.CandlestickSeries, candleOpts);
			const volOpts = kit
				? kit.createVolumeSeriesOptions()
				: {
						color: "rgba(14, 203, 129, 0.28)",
						priceFormat: { type: "volume" },
						priceScaleId: "volume",
						lastValueVisible: false,
						priceLineVisible: false,
						scaleMargins: { top: 0.83, bottom: 0 },
					};
			state.volumeSeries =
				typeof state.chart.addHistogramSeries === "function"
					? state.chart.addHistogramSeries(volOpts)
					: window.LightweightCharts.HistogramSeries
						? state.chart.addSeries(window.LightweightCharts.HistogramSeries, volOpts)
						: null;
			try {
				state.chart.priceScale("volume")?.applyOptions({
					scaleMargins: { top: 0.83, bottom: 0 },
					borderVisible: false,
				});
			} catch {}
			state.chartKit =
				kit?.attachOverlay({
					chart: state.chart,
					series: state.candleSeries,
					container,
					formatPrice: (price) => fmtPrice(price),
					onManagePosition: (pos) => {
						if (pos && window.PositionOpsDrawer) {
							window.PositionOpsDrawer.openPosition({ ...pos, assetClass: "us_equity" }, "protection");
						}
					},
					onCancelOrder: (ord) => {
						if (ord?.id) void cancelRestingOrder(ord.id, ord.symbol);
					},
					onDirectDragProtection: (evt) => {
						if (evt?.position && window.PositionOpsDrawer?.handleChartDirectDrag) {
							window.PositionOpsDrawer.handleChartDirectDrag({
								...evt,
								position: { ...evt.position, assetClass: "us_equity" },
							});
						}
					},
					onQuickOpen: (ctx) => {
						window.ManualOpenDrawer?.open?.({
							symbol: state.selectedSymbol || "NVDAUSDT",
							isEquity: true,
							latestPrice: ctx?.latestPrice || 0,
							existingPosition: ctx?.position ? { ...ctx.position, assetClass: "us_equity" } : null,
							chartHostKind: "equity",
						});
					},
					timeframes: ["5m", "15m", "1h", "4h", "1d"],
					getTimeframe: () => state.timeframe || "15m",
					getSymbol: () => state.selectedSymbol || "NVDAUSDT",
					onSelectTimeframe: (tf) => {
						state.timeframe = tf || "15m";
						const tfSel = el("equity-timeframe-select");
						if (tfSel) tfSel.value = state.timeframe;
						void loadMarketPanels();
					},
					onRefresh: () => void loadMarketPanels(),
					enableIndicators: true,
				}) || null;
			state.extremaOverlay =
				window.QuantUI?.KlineExtremaOverlay?.attach({
					chart: state.chart,
					series: state.candleSeries,
					container,
					formatPrice: (price) => fmtPrice(price),
				}) || null;
			if (typeof ResizeObserver === "function") {
				state.resizeObserver = new ResizeObserver(() => resizeChart());
				state.resizeObserver.observe(container);
			}
		}
		return true;
	}

	function resizeChart() {
		const container = el("equity-kline-canvas");
		if (!container || !state.chart) return;
		const w = container.clientWidth;
		const h = container.clientHeight;
		if (w > 20 && h > 20) {
			state.chart.applyOptions({ width: w, height: h });
			state.chartKit?.refresh();
			state.extremaOverlay?.refresh();
		}
	}

	function renderCandles() {
		const emptyEl = el("equity-chart-empty");
		const candles = Array.isArray(state.candles) ? state.candles : [];
		if (!candles.length) {
			if (emptyEl) {
				emptyEl.hidden = false;
				emptyEl.textContent = t("暂无 K 线数据");
			}
			if (state.candleSeries) state.candleSeries.setData([]);
			if (state.volumeSeries) state.volumeSeries.setData([]);
			state.chartKit?.setCandles([]);
			state.extremaOverlay?.setCandles([]);
			return;
		}
		if (!ensureChart()) {
			if (emptyEl) {
				emptyEl.hidden = false;
				emptyEl.textContent = t("图表组件加载中...");
			}
			return;
		}
		const mapped = [];
		let lastTime = 0;
		for (const row of candles) {
			const rawTime = Number(row.time);
			const sec = rawTime > 1e11 ? Math.floor(rawTime / 1000) : Math.floor(rawTime);
			if (!Number.isFinite(sec) || sec <= lastTime) continue;
			lastTime = sec;
			mapped.push({
				time: sec,
				open: Number(row.open),
				high: Number(row.high),
				low: Number(row.low),
				close: Number(row.close),
				volume: Number(row.volume || 0),
			});
		}
		if (!mapped.length) {
			if (emptyEl) emptyEl.hidden = false;
			state.chartKit?.setCandles([]);
			state.extremaOverlay?.setCandles([]);
			return;
		}
		if (emptyEl) emptyEl.hidden = true;
		state.candleSeries.setData(mapped.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
		if (state.volumeSeries) {
			const kit = window.QuantUI?.TradingChartKit;
			state.volumeSeries.setData(
				kit
					? kit.mapVolumeBars(mapped)
					: mapped.map((c) => ({
							time: c.time,
							value: Math.max(0, c.volume || 0),
							color: c.close >= c.open ? "rgba(14, 203, 129, 0.28)" : "rgba(246, 70, 93, 0.28)",
						})),
			);
		}
		renderChartOverlays();
		state.chart.timeScale().fitContent();
		resizeChart();
		state.chartKit?.setChartMeta?.({ symbol: state.selectedSymbol || "NVDAUSDT", timeframe: state.timeframe || "15m" });
		state.chartKit?.setCandles(mapped);
		state.extremaOverlay?.setCandles(mapped);
	}

	function clearChartPriceLines() {
		if (!state.candleSeries || !Array.isArray(state.priceLines)) {
			state.priceLines = [];
			return;
		}
		for (const line of state.priceLines) {
			try {
				state.candleSeries.removePriceLine(line);
			} catch {}
		}
		state.priceLines = [];
	}

	function renderChartOverlays() {
		const legendEl = el("equity-chart-overlay-legend");
		clearChartPriceLines();
		if (!state.candleSeries || !state.status) {
			state.chartKit?.setPosition(null);
			state.chartKit?.setOrders([]);
			state.chartKit?.setTrades([]);
			if (legendEl) {
				legendEl.hidden = true;
				legendEl.innerHTML = "";
			}
			return;
		}
		const sym = state.selectedSymbol;
		const positions = (state.status.state?.positions || []).filter((p) => p.symbol === sym);
		const resting = (state.status.restingOrders || []).filter(
			(o) => o.symbol === sym && ["open", "preparing", "uncertain"].includes(o.status),
		);
		const symbolTrades = (state.status.state?.trades || []).filter((tr) => tr.symbol === sym);

		if (state.chartKit) {
			state.chartKit.setPosition(positions[0] || null);
			state.chartKit.setOrders(resting);
			state.chartKit.setTrades(symbolTrades);
			if (legendEl) {
				legendEl.hidden = true;
				legendEl.innerHTML = "";
			}
			return;
		}
		const lineStyle = window.LightweightCharts?.LineStyle || { Solid: 0, Dotted: 1, Dashed: 2, LargeDashed: 3 };
		const legendItems = [];

		const addLine = (price, color, style, title, legendLabel) => {
			const n = Number(price);
			if (!Number.isFinite(n) || n <= 0) return;
			try {
				const pl = state.candleSeries.createPriceLine({
					price: n,
					color,
					lineWidth: 1,
					lineStyle: style,
					axisLabelVisible: true,
					title,
				});
				state.priceLines.push(pl);
				legendItems.push({ color, text: `${legendLabel} $${fmtPrice(n)}` });
			} catch {}
		};

		for (const p of positions) {
			const dir = p.side === "long" ? "LONG" : "SHORT";
			addLine(p.entryPrice, "#38bdf8", lineStyle.Solid, `${dir} ${p.quantity}`, t("持仓均价"));
			if (p.stopLoss) addLine(p.stopLoss, "#ef4444", lineStyle.Dashed, "SL", t("止损"));
			if (p.takeProfit) addLine(p.takeProfit, "#22c55e", lineStyle.Dashed, "TP", t("止盈"));
		}

		for (const o of resting) {
			const dir = o.side === "long" ? "LONG" : "SHORT";
			addLine(o.limitPrice, "#f59e0b", lineStyle.Dashed, `GTX ${dir} ${o.quantity}`, t("GTX 挂单"));
			if (o.stopLoss) addLine(o.stopLoss, "#f87171", lineStyle.Dotted, "GTX SL", t("挂单止损"));
			if (o.takeProfit) addLine(o.takeProfit, "#4ade80", lineStyle.Dotted, "GTX TP", t("挂单止盈"));
		}

		if (legendEl) {
			if (!legendItems.length) {
				legendEl.hidden = true;
				legendEl.innerHTML = "";
			} else {
				legendEl.hidden = false;
				legendEl.innerHTML = legendItems
					.map(
						(item) =>
							`<span class="equity-chart-legend-item"><span class="equity-chart-legend-dot" style="background:${item.color}"></span><span translate="no">${esc(item.text)}</span></span>`,
					)
					.join("");
			}
		}
	}

	function equityRestingActions(o) {
		const modify = o.source === "exchange_external_order" ? "" :
			`<button type="button" class="cyber-btn tokenized-mini-btn" data-equity-modify-resting-id="${esc(o.id)}" data-equity-modify-resting-sym="${esc(o.symbol)}">${esc(t("改价/延时"))}</button>`;
		return `${modify}<button type="button" class="cyber-btn tokenized-mini-btn" data-equity-cancel-resting-id="${esc(o.id)}" data-equity-cancel-resting-sym="${esc(o.symbol)}">${esc(t("撤单"))}</button>`;
	}

	function findEquityRestingOrder(id, symbol) {
		const orders = state.status?.restingOrders || state.status?.recentRestingOrders || [];
		const matches = orders.filter(o => String(o.id) === String(id) &&
			normalizeBaseEquitySym(o.symbol) === normalizeBaseEquitySym(symbol) &&
			["open", "preparing", "uncertain"].includes(o.status));
		return matches.length === 1 ? matches[0] : null;
	}

	function renderChartLinkedOrders() {
		const listEl = el("equity-chart-orders-list");
		const metaEl = el("equity-chart-orders-meta");
		if (!listEl) return;
		const positions = state.status?.state?.positions || [];
		const resting = (state.status?.restingOrders || []).filter((o) =>
			["open", "preparing", "uncertain"].includes(o.status),
		);
		if (metaEl) {
			metaEl.textContent = t("持仓 {pos} · 挂单 {rest}", {
				pos: positions.length,
				rest: resting.length,
			});
		}
		if (!positions.length && !resting.length) {
			listEl.innerHTML = `<div class="equity-empty-inline">${esc(t("暂无美股活动持仓或限价挂单"))}</div>`;
			return;
		}
		const posRows = positions.map((p) => {
			const isSel = p.symbol === state.selectedSymbol;
			const pnl = Number(p.unrealizedPnl || 0);
			const pnlCls = pnl > 0 ? "equity-positive" : pnl < 0 ? "equity-negative" : "";
			return `<div class="equity-chart-order-row${isSel ? " is-selected" : ""}" data-equity-focus-symbol="${esc(p.symbol)}">
				<div class="equity-chart-order-main">
					<span class="equity-badge equity-badge-info">${esc(t("持仓"))}</span>
					<strong translate="no">${esc(p.symbol)}</strong>
					<span class="equity-badge ${p.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(p.side === "long" ? t("做多") : t("做空"))}</span>
					<span translate="no">$${esc(fmtPrice(p.entryPrice))} · SL $${esc(fmtPrice(p.stopLoss))}${p.takeProfit ? ` · TP $${esc(fmtPrice(p.takeProfit))}` : ""}</span>
					<span class="${pnlCls}" translate="no">${pnl >= 0 ? "+" : ""}${esc(fmtNum(pnl, 2))} USDT</span>
				</div>
				<div class="equity-chart-order-actions">
					<button type="button" class="cyber-btn tokenized-mini-btn portfolio-manage-btn" data-equity-manage-id="${esc(p.positionId)}">${esc(t("管理"))}</button>
					<button type="button" class="cyber-btn tokenized-mini-btn" data-equity-close-id="${esc(p.positionId)}" data-equity-close-sym="${esc(p.symbol)}">${esc(t("平仓"))}</button>
				</div>
			</div>`;
		});
		const restRows = resting.map((o) => {
			const isSel = o.symbol === state.selectedSymbol;
			const expMs = Date.parse(o.expiresAt);
			const remMin = Number.isFinite(expMs) ? Math.max(0, Math.ceil((expMs - Date.now()) / 60000)) : 0;
			return `<div class="equity-chart-order-row${isSel ? " is-selected" : ""}" data-equity-focus-symbol="${esc(o.symbol)}">
				<div class="equity-chart-order-main">
					<span class="equity-badge equity-badge-warn">GTX</span>
					<strong translate="no">${esc(o.symbol)}</strong>
					<span class="equity-badge ${o.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(o.side === "long" ? t("做多") : t("做空"))}</span>
					<span translate="no">@$${esc(fmtPrice(o.limitPrice))} · SL $${esc(fmtPrice(o.stopLoss))}${o.takeProfit ? ` · TP $${esc(fmtPrice(o.takeProfit))}` : ""} · ${esc(t("剩余 {min} 分", { min: remMin }))}</span>
				</div>
				<div class="equity-chart-order-actions">
					${equityRestingActions(o)}
				</div>
			</div>`;
		});
		listEl.innerHTML = [...posRows, ...restRows].join("");
	}

	function localizeReasonText(raw) {
		if (!raw) return "";
		const text = String(raw).trim();
		return text.replace(
			/\b(max_concurrent_positions|duplicate_symbol_resting_order|resting_cancel_not_allowed|resting_cancel_recheck|resting_orders_unavailable|equity_position_recheck|already_resting|already_held|sector_limit_exceeded|spread_too_wide|below_min_notional|depth_insufficient|session_closed|overnight_entries_disabled|pre_weekend_guard|premarket_gate_paused|premarket_event_symbol_blocked|premarket_macro_bias_blocked|premarket_stock_htf_blocked|context_no_new_position|context_event_risk_high|insufficient_available_cash|reference_required|reference_deviation_too_wide|module_disabled|live_gate_closed|live_env_gate_closed|max_concurrent_resting_orders|resting_limit_disabled|equity_proxy_stop_cooldown|equity_proxy_cooldown_unavailable|xsec_capacity_or_pair_unavailable|invalid_passive_limit_price|limit_too_far|session_disallows_new_entries|llm_call_failed)\b/g,
			(code) => budgetReasonLabel(code),
		);
	}

	function dashboardRestingOrders(data) {
		return (data.restingOrders || []).filter((o) =>
			["open", "preparing", "uncertain"].includes(o.status),
		);
	}

	function syncDashboardCounts() {
		const data = state.status;
		const countsEl = el("dash-equity-counts");
		if (!data?.success || !countsEl) return;
		const simulated = (data.settings?.executionMode || "dry_run") === "dry_run";
		const count = simulated ? (data.state?.positions || []).length : window.monitor?.dashboardPositions?.equity.length;
		const counts = `${count ?? "--"} / ${dashboardRestingOrders(data).length}`;
		if (countsEl.textContent !== counts) countsEl.textContent = counts;
	}

	function renderDashboardSummary() {
		const box = el("dash-equity-summary");
		if (!box) return;
		const data = state.status;
		if (!data || !data.success) {
			box.hidden = true;
			return;
		}
		box.hidden = false;
		const settings = data.settings || {};
		const session = data.session || {};
		const risk = data.riskSummary || {};
		const mode = settings.executionMode || "dry_run";

		const modePill = el("dash-equity-mode-pill");
		if (modePill) {
			modePill.dataset.mode = mode;
			modePill.textContent = mode === "live" ? "LIVE" : mode === "testnet" ? "TESTNET" : "DRY_RUN";
		}
		const sessBadge = el("dash-equity-session-badge");
		if (sessBadge) {
			sessBadge.dataset.session = session.session || "closed";
			sessBadge.textContent = sessionLabel(session.session, session.label);
		}
		syncDashboardCounts();
		const budgetEl = el("dash-equity-budget");
		if (budgetEl) {
			budgetEl.textContent = `$${fmtNum(risk.usedMarginUsdt || 0, 1)} / $${fmtNum(risk.budgetUsdt ?? settings.budgetUsdt ?? 0, 0)}`;
		}
		const benchEl = el("dash-equity-bench");
		if (benchEl) {
			const bm = data.benchmarks;
			if (bm?.spy?.available || bm?.qqq?.available) {
				const sRet = bm?.spy?.return24h !== null && bm?.spy?.return24h !== undefined ? fmtPct(bm.spy.return24h * 100, 1) : "--";
				const qRet = bm?.qqq?.return24h !== null && bm?.qqq?.return24h !== undefined ? fmtPct(bm.qqq.return24h * 100, 1) : "--";
				benchEl.textContent = `${sRet} / ${qRet}`;
			} else {
				benchEl.textContent = "--";
			}
		}

		const itemsEl = el("dash-equity-items");
		// 实际账户明细由首页统一展示，独立模拟仓位仅保留在带模式标识的美股卡片中。
		if (itemsEl && mode !== "dry_run") {
			itemsEl.replaceChildren();
		} else if (itemsEl) {
			const positions = data.state?.positions || [];
			const resting = dashboardRestingOrders(data);
			const rows = [];
			for (const p of positions.slice(0, 2)) {
				const pnl = Number(p.unrealizedPnl || 0);
				const cls = pnl > 0 ? "equity-positive" : pnl < 0 ? "equity-negative" : "";
				rows.push(`<div class="dash-equity-item-row" data-dash-equity-symbol="${esc(p.symbol)}">
					<span translate="no"><strong>${esc(p.symbol)}</strong> <span class="equity-badge ${p.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(p.side.toUpperCase())}</span> ${esc(fmtNum(p.leverage, 0))}x</span>
					<span class="${cls}" translate="no">${pnl >= 0 ? "+" : ""}${esc(fmtNum(pnl, 2))} USDT</span>
				</div>`);
			}
			for (const o of resting.slice(0, 2)) {
				rows.push(`<div class="dash-equity-item-row" data-dash-equity-symbol="${esc(o.symbol)}">
					<span translate="no"><strong>${esc(o.symbol)}</strong> <span class="equity-badge equity-badge-warn">GTX ${esc(o.side.toUpperCase())}</span> @$${esc(fmtPrice(o.limitPrice))}</span>
					<span class="text-dim" translate="no">SL $${esc(fmtPrice(o.stopLoss))}</span>
				</div>`);
			}
			if (!rows.length) {
				const wlCount = Array.isArray(settings.watchlist) ? settings.watchlist.length : 0;
				rows.push(`<div class="equity-empty-inline">${esc(t("当前空仓 · 监控 {n} 只美股合约", { n: wlCount }))}</div>`);
			}
			itemsEl.innerHTML = rows.join("");
		}

		const latestEl = el("dash-equity-latest");
		if (latestEl) {
			const latestCycle = Array.isArray(data.cycles) ? data.cycles[0] : null;
			if (latestCycle) {
				// 避免与下方「最新决策动态」重复显示长篇阻断理由，此处仅保留一行巡检状态摘要
				latestEl.textContent = t("最近巡检：{status} · {time}", {
					status: cycleStatusLabel(latestCycle.status),
					time: fmtTime(latestCycle.asOf),
				});
			} else {
				latestEl.textContent = settings.enabled ? t("自动调度待命中") : t("美股模块未启用");
			}
		}
		window.QuantI18n?.apply?.(box);
		renderDashboardLatestDecision();
	}

	function renderDashboardLatestDecision() {
		const panel = el("dash-equity-decision-panel");
		if (!panel) return;
		const data = state.status;
		const latest = Array.isArray(data?.cycles) ? data.cycles[0] : null;
		if (!data?.success || !latest) {
			panel.hidden = true;
			return;
		}
		panel.hidden = false;
		const plan = latest.proposal?.plan || latest.baseline || {};
		const usage = latest.usage || {};
		const latency = Number.isFinite(Number(usage.latencyMs)) ? `${Math.round(Number(usage.latencyMs))} ms` : "--";
		const statusEl = el("dash-equity-dec-status");
		if (statusEl) {
			statusEl.dataset.status = latest.status || "hold";
			statusEl.textContent = cycleStatusLabel(latest.status);
		}
		const sessEl = el("dash-equity-dec-session");
		if (sessEl) {
			sessEl.dataset.session = latest.session || "closed";
			sessEl.textContent = sessionLabel(latest.session);
		}
		const timeEl = el("dash-equity-dec-time");
		if (timeEl) timeEl.textContent = fmtTime(latest.asOf);

		const headlineEl = el("dash-equity-dec-headline");
		if (headlineEl) {
			if (plan.select) {
				const execTag =
					plan.select.execution === "limit" && plan.select.limitPrice
						? `GTX @$${fmtPrice(plan.select.limitPrice)}`
						: t("市价入场");
				headlineEl.textContent = `${plan.select.symbol} ${plan.select.side === "short" ? t("做空") : t("做多")} · ${execTag}`;
			} else if (latest.status === "wait" && plan.waitTarget) {
				headlineEl.textContent = `${t("等待回调")} · ${plan.waitTarget.symbol}`;
			} else {
				headlineEl.textContent = `${t("美股组合决策")} · ${cycleStatusLabel(latest.status)}`;
			}
		}

		const metaEl = el("dash-equity-dec-meta");
		if (metaEl) {
			const modelLabel = !latest.model || latest.model === "deterministic" ? t("规则引擎") : latest.model;
			const parts = [modelLabel, latency !== "--" ? latency : "", modeLabel(latest.executionMode)].filter(Boolean);
			metaEl.textContent = parts.join(" · ");
		}

		const rationaleEl = el("dash-equity-dec-rationale");
		if (rationaleEl) {
			rationaleEl.textContent = localizeReasonText(plan.rationale || latest.reason || "--");
		}

		const kvBox = panel.querySelector(".dash-equity-decision-kv");
		if (kvBox) {
			// 独立平仓或挂单到期也有回执，无开仓计划时仅收起入场指标。
			kvBox.hidden = !plan.select && !latest.actions?.length;
			kvBox.classList.toggle("receipt-only", !plan.select);
		}

		const targetEl = el("dash-equity-dec-target");
		const sltpEl = el("dash-equity-dec-sltp");
		const receiptEl = el("dash-equity-dec-receipt");
		const selectedCand = plan.select
			? (latest.snapshot?.candidates || []).find((c) => c.symbol === plan.select.symbol)
			: null;
		if (targetEl) {
			targetEl.textContent = plan.select
				? `${plan.select.symbol} (${plan.select.side.toUpperCase()})`
				: t("无新开仓");
		}
		if (sltpEl) {
			const sl = selectedCand?.stopLoss || plan.select?.invalidationPrice;
			const tp = selectedCand?.takeProfit;
			sltpEl.textContent = sl ? `$${fmtPrice(sl)} / ${tp ? `$${fmtPrice(tp)}` : "--"}` : "--";
		}
		if (receiptEl) {
			const firstAct = Array.isArray(latest.actions) ? latest.actions[0] : null;
			if (!firstAct) {
				receiptEl.textContent = t("维持现状");
			} else {
				const typeMap = {
					open: "市价开仓",
					close: "平仓",
					place_limit: "GTX挂单",
					cancel_limit: "撤销挂单",
					protection: "保护同步",
				};
				receiptEl.textContent = latest.actions.length > 1
					? cycleStatusLabel(latest.status) + " · " + latest.actions.length
					: [!plan.select && firstAct.symbol, t(typeMap[firstAct.type] || firstAct.type),
						window.tradeReceiptLabel(firstAct.state, firstAct.source) || t(firstAct.success ? "成功" : "失败")]
						.filter(Boolean).join(" · ");
			}
		}
		window.QuantI18n?.apply?.(panel);
	}

	function renderQuantSignalsAndPerf() {
		const perf = state.status?.performance;
		const perfStrip = el("equity-perf-strip");
		if (perfStrip) {
			if (!perf || !perf.totalCycles) {
				perfStrip.textContent = t("尚无周期统计");
			} else {
				perfStrip.textContent = t(
					"近 {total} 轮：执行 {exec} · 等待 {wait} · 观望 {hold} · 观望率 {rate}%",
					{
						total: perf.totalCycles,
						exec: perf.executedCycles,
						wait: perf.waitCycles,
						hold: perf.holdCycles,
						rate: perf.abstentionRatePct,
					},
				);
			}
		}

		const waitBanner = el("equity-wait-banner");
		if (waitBanner) {
			const wt = perf?.activeWaitTarget;
			if (!wt) {
				waitBanner.hidden = true;
				waitBanner.innerHTML = "";
			} else {
				waitBanner.hidden = false;
				waitBanner.innerHTML = `<span class="equity-badge equity-badge-warn">${esc(t("等待重评"))}</span> <strong translate="no">${esc(wt.symbol)} (${esc(wt.side.toUpperCase())})</strong> <span translate="no">$${esc(fmtPrice(wt.targetLow))} – $${esc(fmtPrice(wt.targetHigh))}</span> <span translate="no">${esc(wt.reason || "")}</span>`;
			}
		}

		const tbody = el("equity-quant-signals-body");
		if (!tbody) return;
		const rows = perf?.latestQuantSignals || [];
		if (!rows.length) {
			tbody.innerHTML = `<tr class="paper-empty-row"><td colspan="8">${esc(t("运行一次组合决策后显示美股量化策略信号明细"))}</td></tr>`;
			return;
		}
		tbody.innerHTML = rows
			.map((row) => {
				const hit = Boolean(row.strategy);
				return `<tr>
					<td translate="no"><strong>${esc(row.symbol)}</strong></td>
					<td translate="no"><span class="equity-badge equity-badge-info">${esc(row.sector)}</span></td>
					<td><span class="equity-badge ${row.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(row.side === "long" ? t("做多") : t("做空"))}</span></td>
					<td><span class="equity-badge ${hit ? "equity-badge-ok" : "equity-badge-warn"}">${esc(strategyLabel(row.strategy))}</span></td>
					<td translate="no">${esc(fmtNum(row.score, 1))}</td>
					<td translate="no">$${esc(fmtPrice(row.price))} / SL $${esc(fmtPrice(row.stopLoss))} / TP $${esc(fmtPrice(row.takeProfit))}</td>
					<td><span class="equity-badge ${row.budgetOk ? "equity-badge-ok" : "equity-badge-warn"}" title="${esc(row.budgetReason || "")}">${esc(row.budgetOk ? t("可开仓") : budgetReasonLabel(row.budgetReason))}</span></td>
					<td translate="no">${esc(row.reason || "--")}</td>
				</tr>`;
			})
			.join("");
	}

	const radarSelection = new Set();
	let radarRequest = 0;
	let radarBusy = false;
	let radarResult = "";

	async function loadRadar() {
		const request = ++radarRequest;
		try {
			const res = await fetch("/api/tokenized-stock-contracts/radar", { headers: getAuthHeaders() });
			const data = await res.json().catch(() => null);
			if (res.ok && data?.success) {
				if (request !== radarRequest) return;
				if (state.radar?.policyScope !== data.policyScope) {
					radarSelection.clear();
					radarResult = "";
				}
				state.radar = data;
				renderRadar();
			}
		} catch {}
	}

	function discoveryTierBadge(tier) {
		const map = {
			reviewed: { label: "人工核验", cls: "equity-badge-ok" },
			dynamic_verified: { label: "动态准入", cls: "equity-badge-info" },
			cooling: { label: "新股冷却", cls: "equity-badge-warn" },
			unclassified: { label: "待核验", cls: "equity-badge-warn" },
		};
		const item = map[tier] || map.unclassified;
		return `<span class="equity-badge ${item.cls}">${esc(t(item.label))}</span>`;
	}

	function radarBase(row) {
		const base = String(row.baseSymbol || "").trim().toUpperCase();
		const symbol = String(row.symbol || "").trim().toUpperCase();
		return /^[A-Z0-9]{1,40}$/.test(base) && [base+"USDT", base+"_USDT", base+"-USDT", base+"-USDT-SWAP"].includes(symbol) ? base : "";
	}

	async function addRadarDraft(symbols) {
		if (radarBusy || !symbols.length) return;
		const scope = state.radar?.policyScope;
		radarBusy = true;
		renderRadar();
		const summary = (added, skipped, failed) => tr(
			'白名单草稿 · 新增 ' + added + ' · 重复跳过 ' + skipped + ' · 失败 ' + failed,
			'Allowlist draft · Added ' + added + ' · Skipped duplicates ' + skipped + ' · Failed ' + failed);
		try {
			const scanner = await window.loadQuantScannerManager();
			const { added, skipped, failed, deniedRows, unverified, overLimit, ambiguous } =
				await scanner.appendRadarDraft(scope, symbols, () => scope === state.radar?.policyScope);
			if (scope !== state.radar?.policyScope) return;
			for (const symbol of symbols) if (!failed.includes(symbol)) radarSelection.delete(symbol);
			radarResult = summary(added.length, skipped, failed.length);
			if (ambiguous.length) radarResult += tr(" · 合约标识有歧义 ", " · Ambiguous contract ") + ambiguous.map(base => base + "USDT").join(", ");
			if (deniedRows.length) radarResult += tr(" · 禁止开仓 ", " · Denied ") + deniedRows.join(", ");
			if (unverified.length) radarResult += tr(" · 未核验 ", " · Unverified ") + unverified.join(", ");
			if (overLimit.length) radarResult += tr(" · 超出 2000 项上限 ", " · Over 2000 limit ") + overLimit.join(", ");
			if (added.length) {
				radarResult += tr(" · 尚未保存，请检查并保存", " · Unsaved, review and save");
				window.TradingAuditUI.openConfigPanel("tab-account-risk", "global-symbol-filter-panel");
				toast("CONFIG", radarResult, failed.length ? "warning" : "success");
			}
		} catch (error) {
			if (scope === state.radar?.policyScope) radarResult = summary(0, 0, symbols.length) + " · " + error.message;
		} finally {
			radarBusy = false;
			renderRadar();
		}
	}

	function renderRadar() {
		const host = el("equity-radar-content");
		const meta = el("equity-radar-meta");
		if (!host) return;
		root.querySelectorAll("[data-equity-radar-tab]").forEach((btn) => {
			btn.classList.toggle("is-active", btn.dataset.equityRadarTab === state.radarTab);
		});
		const batch = el("equity-radar-batch");
		batch.hidden = state.radarTab !== "matrix" || !state.radar;
		const data = state.radar;
		if (!data) {
			host.innerHTML = `<div class="equity-empty">${esc(t("正在加载全市场行情与三引擎雷达…"))}</div>`;
			return;
		}
		if (meta) {
			meta.textContent = `${data.watchlistCount || 0} / ${data.catalogCount || 0} · ${data.latestCycleAt ? fmtTime(data.latestCycleAt) : "--"}`;
		}

		const q = String(state.radarSearch || "").trim().toUpperCase();
		const onlyWl = Boolean(state.radarWatchlistOnly);

		if (state.radarTab === "matrix") {
			const rows = (data.marketMatrix || []).filter((r) => {
				if (onlyWl && !r.inWatchlist) return false;
				if (!q) return true;
				return (
					String(r.symbol || "").toUpperCase().includes(q) ||
					String(r.baseSymbol || "").toUpperCase().includes(q) ||
					String(r.sectorLabel || "").toUpperCase().includes(q)
				);
			});
			const listed = new Set((data.marketMatrix || []).filter(r => r.inWatchlist).map(radarBase));
			const pending = new Set(data.pendingEquitySymbols || []);
			const available = new Set(rows.map(radarBase).filter(base => base && !listed.has(base) && !pending.has(base)));
			const migrationNotice = [
				pending.size ? tr("待迁移（未授权）", "Pending (not authorized) ") + [...pending].join(", ") : "",
				data.isolatedEquityCount ? tr("已隔离条目 ", "Isolated entries ") + data.isolatedEquityCount : "",
			].filter(Boolean).join(" · ");
			for (const base of radarSelection) if (!available.has(base)) radarSelection.delete(base);
			const locked = !data.policyScope || data.directoryStatus !== "available" || window.monitor?.configLocked;
			const disabled = locked || radarBusy;
			batch.innerHTML = `${migrationNotice ? `<span>${esc(migrationNotice)}</span>
				<button type="button" class="cyber-btn tokenized-mini-btn" id="radar-migration">${tr("核对准入设置", "Review policy")}</button>` : ""}
				<label class="equity-radar-check"><input type="checkbox" id="radar-select-all" ${disabled || !available.size ? "disabled" : ""}>
				${tr("全选当前筛选结果", "Select all filtered")} (${available.size})</label>
				<span id="radar-selected-count"></span>
				<button type="button" class="cyber-btn tokenized-mini-btn" id="radar-clear">${tr("取消选择", "Clear selection")}</button>
				<button type="button" class="cyber-btn tokenized-mini-btn" id="radar-add">${tr("批量加入白名单草稿", "Add to allowlist draft")}</button>
				<span role="status">${esc(locked ? tr("只读或目录不可用", "Read only or catalog unavailable") : radarResult)}</span>`;
			const all = el("radar-select-all");
			const syncSelection = () => {
				all.checked = available.size > 0 && available.size === radarSelection.size;
				all.indeterminate = radarSelection.size > 0 && !all.checked;
				el("radar-selected-count").textContent = tr("已选", "Selected") + " " + radarSelection.size;
				el("radar-add").disabled = disabled || !radarSelection.size;
				el("radar-clear").disabled = radarBusy || !radarSelection.size;
			};
			syncSelection();
			const selectAll = checked => {
				radarSelection.clear();
				if (checked) for (const base of available) radarSelection.add(base);
				host.querySelectorAll("[data-radar-select]").forEach(box => { box.checked = checked; });
				syncSelection();
			};
			all.onchange = () => selectAll(all.checked);
			el("radar-clear").onclick = () => selectAll(false);
			host.onchange = event => {
				const base = event.target.dataset.radarSelect;
				if (!available.has(base)) return;
				if (event.target.checked) radarSelection.add(base);
				else radarSelection.delete(base);
				for (const box of host.querySelectorAll('[data-radar-select="' + base + '"]')) box.checked = event.target.checked;
				syncSelection();
			};
			if (!rows.length) {
				host.innerHTML = `<div class="equity-empty">${esc(t("当前筛选条件下暂无美股标的"))}</div>`;
				return;
			}
			host.innerHTML = `<table class="cyber-table">
				<thead><tr>
					<th>${esc(t("合约"))}</th>
					<th>${esc(t("板块"))}</th>
					<th>${esc(t("最新价"))} / 24h</th>
					<th>${esc(t("24h 成交额"))}</th>
					<th>${esc(t("上市天数 / 准入"))}</th>
					<th>${esc(t("点差 / 基差"))}</th>
					<th>${esc(t("财报预警"))}</th>
					<th>${esc(t("操作"))}</th>
				</tr></thead>
				<tbody>
					${rows.map((r) => {
						const chgCls = Number(r.changePercent24h || 0) > 0 ? "equity-positive" : Number(r.changePercent24h || 0) < 0 ? "equity-negative" : "";
						const daysTxt = r.listedDays != null ? `${r.listedDays}d` : "--";
						const spreadTxt = r.spreadBps != null ? `${fmtNum(r.spreadBps, 1)}bps` : "--";
						const devTxt = r.indexDeviationBps != null ? `${fmtNum(r.indexDeviationBps, 1)}bps` : "--";
						const earnHtml = r.earningsDate
							? `<span class="equity-badge equity-badge-bad" translate="no">${esc(t("财报日"))} ${esc(r.earningsDate)}</span>`
							: `<span class="text-dim">--</span>`;
						const base = radarBase(r);
						const wlHtml = !base ? "--" : pending.has(base)
							? `<span class="equity-badge equity-badge-warn">${tr("待迁移（未授权）", "Pending (not authorized)")}</span>`
							: listed.has(base)
							? `<span class="equity-badge equity-badge-ok">${esc(t("已入白名单"))}</span>`
							: `<button type="button" class="cyber-btn tokenized-mini-btn" data-radar-allow-base="${base}" ${disabled ? "disabled" : ""}>${esc(t("白名单草稿"))}</button>`;
						return `<tr class="equity-radar-row-clickable" data-equity-focus-symbol="${esc(r.symbol)}">
							<td translate="no">${available.has(base) ? `<input type="checkbox" aria-label="${base}" data-radar-select="${base}" ${radarSelection.has(base) ? "checked" : ""} ${disabled ? "disabled" : ""}> ` : ""}<strong>${esc(r.symbol)}</strong></td>
							<td translate="no"><span class="equity-badge equity-badge-info">${esc(r.sectorLabel || "--")}</span></td>
							<td translate="no">$${esc(fmtPrice(r.lastPrice))} <span class="${chgCls}">${esc(fmtPct(r.changePercent24h))}</span></td>
							<td translate="no">${esc(fmtCompactUsdt(r.quoteVolume24h))}</td>
							<td><span translate="no">${esc(daysTxt)}</span> ${discoveryTierBadge(r.discoveryTier)}</td>
							<td translate="no">${esc(spreadTxt)} / ${esc(devTxt)}</td>
							<td>${earnHtml}</td>
							<td>${wlHtml}</td>
						</tr>`;
					}).join("")}
				</tbody>
			</table>`;
			return;
		}

		if (state.radarTab === "xsec") {
			const rows = (data.engines?.xsec?.rows || []).filter((r) => !q || r.symbol.toUpperCase().includes(q) || String(r.sector || "").toUpperCase().includes(q));
			if (!rows.length) {
				host.innerHTML = `<div class="equity-empty">${esc(t("暂无三引擎评估记录，请先运行一次美股组合决策。"))}</div>`;
				return;
			}
			host.innerHTML = `<table class="cyber-table">
				<thead><tr>
					<th>${esc(t("合约"))}</th>
					<th>${esc(t("板块"))}</th>
					<th>${esc(t("方向"))}</th>
					<th>${esc(t("得分"))}</th>
					<th>24h / RS vs QQQ</th>
					<th>${esc(t("状态"))}</th>
					<th>${esc(t("策略诊断"))}</th>
				</tr></thead>
				<tbody>
					${rows.map((r) => `<tr class="equity-radar-row-clickable" data-equity-focus-symbol="${esc(r.symbol)}">
						<td translate="no"><strong>${esc(r.symbol)}</strong></td>
						<td translate="no">${esc(r.sector)}</td>
						<td><span class="equity-badge ${r.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(r.side === "long" ? t("做多") : t("做空"))}</span></td>
						<td translate="no">${esc(fmtNum(r.score, 2))}</td>
						<td translate="no">${esc(r.return24h != null ? fmtPct(r.return24h * 100) : "--")} / ${esc(r.rsVsQqq != null ? fmtPct(r.rsVsQqq * 100) : "--")}</td>
						<td><span class="equity-badge ${r.triggered ? "equity-badge-ok" : "equity-badge-info"}">${esc(r.triggered ? t("已触发") : t("观察中"))}</span></td>
						<td translate="no">${esc(r.reason)}</td>
					</tr>`).join("")}
				</tbody>
			</table>`;
			return;
		}

		if (state.radarTab === "ibs") {
			const rows = (data.engines?.ibs?.rows || []).filter((r) => (!onlyWl || r.inWatchlist) && (!q || r.symbol.toUpperCase().includes(q)));
			host.innerHTML = `<table class="cyber-table">
				<thead><tr>
					<th>${esc(t("合约"))}</th>
					<th>${esc(t("白名单"))}</th>
					<th>${esc(t("最新价"))}</th>
					<th>EMA20 偏离</th>
					<th>${esc(t("状态"))}</th>
					<th>${esc(t("策略诊断"))}</th>
				</tr></thead>
				<tbody>
					${rows.map((r) => `<tr class="equity-radar-row-clickable" data-equity-focus-symbol="${esc(r.symbol)}">
						<td translate="no"><strong>${esc(r.symbol)}</strong></td>
						<td>${r.inWatchlist ? `<span class="equity-badge equity-badge-ok">${esc(t("已入白名单"))}</span>` : `<span class="equity-badge equity-badge-warn">${esc(t("未入池"))}</span>`}</td>
						<td translate="no">$${esc(fmtPrice(r.price))}</td>
						<td translate="no">${esc(r.ema20DistPct != null ? fmtPct(r.ema20DistPct) : "--")}</td>
						<td><span class="equity-badge ${r.triggered ? "equity-badge-ok" : "equity-badge-info"}">${esc(r.triggered ? t("已触发") : t("观察中"))}</span></td>
						<td translate="no">${esc(r.reason)}</td>
					</tr>`).join("")}
				</tbody>
			</table>`;
			return;
		}

		if (state.radarTab === "proxy") {
			const rows = data.engines?.crossProxy?.rows || [];
			host.innerHTML = `<table class="cyber-table">
				<thead><tr>
					<th>${esc(t("合约"))}</th>
					<th>${esc(t("白名单"))}</th>
					<th>${esc(t("最新价"))}</th>
					<th>${esc(t("买卖价差"))}</th>
					<th>${esc(t("资金费率"))}</th>
					<th>${esc(t("状态"))}</th>
					<th>${esc(t("策略诊断"))}</th>
				</tr></thead>
				<tbody>
					${rows.map((r) => `<tr class="equity-radar-row-clickable" data-equity-focus-symbol="${esc(r.symbol)}">
						<td translate="no"><strong>${esc(r.symbol)}</strong></td>
						<td>${r.inWatchlist ? `<span class="equity-badge equity-badge-ok">${esc(t("已入白名单"))}</span>` : `<span class="equity-badge equity-badge-warn">${esc(t("未入池"))}</span>`}</td>
						<td translate="no">$${esc(fmtPrice(r.price))}</td>
						<td translate="no">${esc(r.spreadBps != null ? `${fmtNum(r.spreadBps, 1)} bps` : "--")}</td>
						<td translate="no">${esc(r.fundingRate != null ? `${(r.fundingRate * 100).toFixed(4)}%` : "--")}</td>
						<td><span class="equity-badge ${r.triggered ? "equity-badge-ok" : "equity-badge-info"}">${esc(r.triggered ? t("已触发") : t("观察中"))}</span></td>
						<td translate="no">${esc(r.reason)}</td>
					</tr>`).join("")}
				</tbody>
			</table>`;
		}
	}

	function executionModeLabel(mode) {
		const m = String(mode || "").toLowerCase();
		if (m === "dry_run") return t("模拟演练");
		if (m === "testnet") return t("测试网");
		if (m === "live") return t("正式实盘");
		return m || "--";
	}

	function formatObservationScope(scope, revision) {
		const raw = String(scope || "");
		const parts = raw.split(":");
		const ex = (parts[0] || "binance").toUpperCase();
		const net = parts[1] === "testnet" ? t("测试网") : parts[1] === "live" ? t("正式盘") : (parts[1] || "");
		const rev = revision != null ? ` · v${revision}` : "";
		return `${ex} ${net}${rev}`.trim();
	}

	function renderAuditWorkspace() {
		const auditRoot = el("ai-view-equity") || root;
		const listEl = el("equity-audit-list");
		const detailEl = el("equity-audit-detail");
		const pagEl = el("equity-audit-pagination");
		const pageInfoEl = el("equity-audit-page-info");
		const prevBtn = el("equity-audit-prev");
		const nextBtn = el("equity-audit-next");
		if (!listEl || !detailEl) return;

		auditRoot.querySelectorAll("[data-equity-audit-status]").forEach((btn) => {
			btn.classList.toggle("is-active", btn.dataset.equityAuditStatus === state.auditStatusFilter);
		});

		const allCycles = Array.isArray(state.cycles) && state.cycles.length
			? state.cycles
			: Array.isArray(state.status?.cycles)
				? state.status.cycles
				: [];

		if (pagEl) {
			if (state.cyclesTotal > 0) {
				pagEl.hidden = false;
				if (pageInfoEl) {
					pageInfoEl.textContent = t("第 {page} / {totalPages} 页 · 共 {total} 条", {
						page: state.cyclesPage,
						totalPages: state.cyclesTotalPages,
						total: state.cyclesTotal,
					});
				}
				if (prevBtn) prevBtn.disabled = state.cyclesPage <= 1;
				if (nextBtn) nextBtn.disabled = state.cyclesPage >= state.cyclesTotalPages;
			} else {
				pagEl.hidden = true;
			}
		}

		const q = String(state.auditSearch || "").trim().toLowerCase();
		const filtered = allCycles.filter((cy) => {
			if (state.auditStatusFilter !== "all" && cy.status !== state.auditStatusFilter) return false;
			if (!q) return true;
			const plan = cy.proposal?.plan || cy.baseline || {};
			const hay = `${cy.id || ""} ${plan.select?.symbol || ""} ${plan.rationale || ""} ${cy.reason || ""} ${cy.model || ""}`.toLowerCase();
			return hay.includes(q);
		});

		if (!filtered.length) {
			listEl.innerHTML = `<div class="equity-empty">${esc(t("当前筛选下暂无美股决策记录"))}</div>`;
			detailEl.innerHTML = `<div class="equity-empty">${esc(t("点击左侧任意决策记录，在此查看完整候选对比、执行回执与审计详情。"))}</div>`;
			return;
		}

		let selected = filtered.find((c) => c.id === state.selectedAuditCycleId);
		if (!selected) {
			selected = filtered[0];
			state.selectedAuditCycleId = selected.id;
		}

		listEl.innerHTML = filtered
			.map((cy) => {
				const plan = cy.proposal?.plan || cy.baseline || {};
				const active = cy.id === selected.id;
				return `<button type="button" class="equity-audit-row${active ? " is-selected" : ""}" data-equity-audit-cycle-id="${esc(cy.id)}">
					<div class="equity-audit-row-top">
						<span>
							<span class="equity-cycle-status" data-status="${esc(cy.status)}">${esc(cycleStatusLabel(cy.status))}</span>
							<span class="equity-session-badge" data-session="${esc(cy.session)}">${esc(sessionLabel(cy.session))}</span>
						</span>
						<span class="equity-refresh-meta" translate="no">${esc(fmtTime(cy.asOf))}</span>
					</div>
					<strong translate="no">${esc(plan.select ? `${plan.select.symbol} · ${plan.select.side.toUpperCase()}` : `${executionModeLabel(cy.executionMode)} · ${modelLabel(cy.model)}`)}</strong>
					<span class="equity-audit-row-rationale" translate="no">${esc(plan.rationale || cy.reason || "--")}</span>
				</button>`;
			})
			.join("");

		const plan = selected.proposal?.plan || selected.baseline || {};
		const usage = selected.usage || {};
		const latency = Number.isFinite(Number(usage.latencyMs)) ? `${Math.round(Number(usage.latencyMs))}ms` : "--";
		const tokens = Number.isFinite(Number(usage.totalTokens)) ? `${usage.totalTokens} tok` : "--";
		const rejected = Array.isArray(selected.proposal?.rejectedReasons) ? selected.proposal.rejectedReasons : [];
		const actions = Array.isArray(selected.actions) ? selected.actions : [];
		const candidates = Array.isArray(selected.snapshot?.candidates) ? selected.snapshot.candidates : [];

		detailEl.innerHTML = `
			<div class="equity-audit-detail-head">
				<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
					<span class="equity-cycle-status" data-status="${esc(selected.status)}">${esc(cycleStatusLabel(selected.status))}</span>
					<span class="equity-session-badge" data-session="${esc(selected.session)}">${esc(sessionLabel(selected.session))}</span>
					<strong translate="no">${esc(fmtTime(selected.asOf))}</strong>
				</div>
				<button type="button" class="cyber-btn tokenized-mini-btn" id="equity-audit-copy-json">${esc(t("复制决策 JSON"))}</button>
			</div>
			<p class="equity-cycle-rationale" translate="no">${esc(plan.rationale || selected.reason || "--")}</p>
			${plan.waitFor ? `<div class="equity-cycle-meta"><span>${esc(t("观察条件："))}<span translate="no">${esc(plan.waitFor)}</span></span></div>` : ""}
			<div class="equity-cycle-meta" style="margin:8px 0 12px;">
				<span>${esc(t("模型："))}<span translate="no">${esc(modelLabel(selected.model))}</span></span>
				<span>${esc(t("耗时："))}<span translate="no">${esc(latency)}</span></span>
				<span>Tokens: <span translate="no">${esc(tokens)}</span></span>
				<span>${esc(t("模式："))}<span>${esc(executionModeLabel(selected.executionMode))}</span></span>
			</div>
			${rejected.length ? `<div class="equity-cycle-meta" style="margin-bottom:10px;"><span class="equity-risk-message equity-badge-warn">${esc(t("硬风控拦截：{reasons}", { reasons: rejected.map((r) => budgetReasonLabel(r)).join("、") }))}</span></div>` : ""}
			${actions.length ? `<div style="margin-bottom:12px;">
				<div class="equity-kpi-label" style="margin-bottom:6px;">${esc(t("执行回执"))} (${actions.length})</div>
				${actions.map((a) => `<div class="equity-candidate-row">
					<strong translate="no">${esc(a.symbol)} · ${esc(t(({ open: "市价开仓", close: "平仓", cancel_limit: "撤销挂单", place_limit: "GTX挂单", protection: "保护同步" })[a.type] || a.type))}</strong>
					<span class="equity-badge ${a.success ? "equity-badge-ok" : "equity-badge-bad"}">${esc(a.success ? t("成功") : t("失败"))}</span>
					<span translate="no">${esc(a.orderId ? `#${a.orderId}` : (a.message || ""))}</span>
				</div>`).join("")}
			</div>` : ""}
			${candidates.length ? `<div>
				<div class="equity-kpi-label" style="margin-bottom:6px;">${esc(t("本轮 Top 候选快照"))} (${candidates.length})</div>
				<div class="equity-table-wrap">
					<table class="cyber-table">
						<thead><tr><th>${esc(t("合约"))}</th><th>${esc(t("方向"))}</th><th>${esc(t("命中策略"))}</th><th>${esc(t("现价 / 止损 / 目标"))}</th><th>${esc(t("预算校验"))}</th></tr></thead>
						<tbody>
							${candidates.slice(0, 12).map((c) => `<tr>
								<td translate="no"><strong>${esc(c.symbol)}</strong></td>
								<td><span class="equity-badge ${c.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(c.side === "long" ? t("做多") : t("做空"))}</span></td>
								<td>${esc(strategyLabel(c.quantSignal?.strategy))}</td>
								<td translate="no">$${esc(fmtPrice(c.price))} / ${esc(fmtPrice(c.stopLoss))} / ${esc(fmtPrice(c.takeProfit))}${c.quantSignal?.strategy === "xsec_momentum" && c.xsecQuote?.valid ? `<br><small>${esc(t("日线参考价 / 买一 / 卖一 / 同侧偏离"))} · ${esc(fmtPrice(c.xsecQuote.signalRefPrice))} / ${esc(fmtPrice(c.xsecQuote.liveBid))} / ${esc(fmtPrice(c.xsecQuote.liveAsk))} / ${esc(Number(c.xsecQuote.deviationBps).toFixed(2))} bp</small>` : ""}</td>
								<td><span class="equity-badge ${c.budget?.ok ? "equity-badge-ok" : "equity-badge-warn"}">${esc(c.budget?.ok ? t("可开仓") : budgetReasonLabel(c.budget?.reason))}</span></td>
							</tr>`).join("")}
						</tbody>
					</table>
				</div>
			</div>` : ""}
		`;

		el("equity-audit-copy-json")?.addEventListener("click", async () => {
			try {
				await navigator.clipboard.writeText(JSON.stringify(selected, null, 2));
				toast("审计数据", t("已复制美股决策 JSON"), "success");
			} catch {
				toast("审计数据", t("复制失败，请手动选中复制"), "warning");
			}
		});
	}

	async function loadPerformance(mode) {
		const targetMode = mode || state.perfMode || "all";
		state.perfMode = targetMode;
		try {
			const res = await fetch(`/api/tokenized-stock-contracts/performance?mode=${encodeURIComponent(targetMode)}`, {
				headers: getAuthHeaders(),
			});
			const data = await res.json().catch(() => null);
			if (res.ok && data?.success) {
				state.perfData = data;
				renderPerformance();
			}
		} catch {}
	}

	function renderPerformance() {
		root.querySelectorAll("[data-equity-perf-mode]").forEach((btn) => {
			btn.classList.toggle("is-active", btn.dataset.equityPerfMode === state.perfMode);
		});
		const data = state.perfData;
		if (!data) return;
		const s = data.summary || {};
		const setTxt = (id, val, cls = "") => {
			const node = el(id);
			if (!node) return;
			node.textContent = val;
			node.classList.remove("equity-positive", "equity-negative");
			if (cls) node.classList.add(cls);
		};

		setTxt("equity-perf-trades", `${s.totalClosedTrades ?? 0}`);
		setTxt(
			"equity-perf-winrate",
			t("胜 {w} / 负 {l} · 胜率 {rate}%", { w: s.wins ?? 0, l: s.losses ?? 0, rate: fmtNum(s.winRatePct ?? 0, 1) }),
		);
		const pnl = Number(s.netPnlUsdt || 0);
		setTxt(
			"equity-perf-pnl",
			`${pnl >= 0 ? "+" : ""}${fmtNum(pnl, 2)} USDT`,
			pnl > 0 ? "equity-positive" : pnl < 0 ? "equity-negative" : "",
		);
		setTxt(
			"equity-perf-avg",
			t("均盈 {w} / 均亏 {l}", { w: fmtNum(s.avgWinUsdt ?? 0, 2), l: fmtNum(s.avgLossUsdt ?? 0, 2) }),
		);
		setTxt("equity-perf-pf", fmtNum(s.profitFactor ?? 0, 2));
		setTxt("equity-perf-fees", t("手续费 {fee} USDT", { fee: fmtNum(s.totalFeesUsdt ?? 0, 2) }));
		const openPnl = Number(s.openUnrealizedPnlUsdt || 0);
		setTxt(
			"equity-perf-open-pnl",
			`${openPnl >= 0 ? "+" : ""}${fmtNum(openPnl, 2)} USDT`,
			openPnl > 0 ? "equity-positive" : openPnl < 0 ? "equity-negative" : "",
		);
		setTxt("equity-perf-open-cnt", t("当前在持 {n} 笔", { n: s.openPositionsCount ?? 0 }));

		const tbody = el("equity-perf-strategy-body");
		if (tbody) {
			const rows = Array.isArray(data.byStrategy) ? data.byStrategy : [];
			if (!rows.length) {
				tbody.innerHTML = `<tr class="paper-empty-row"><td colspan="6">${esc(t("当前口径下暂无已平仓归因记录"))}</td></tr>`;
			} else {
				tbody.innerHTML = rows
					.map((g) => {
						const cls = g.netPnlUsdt > 0 ? "equity-positive" : g.netPnlUsdt < 0 ? "equity-negative" : "";
						return `<tr>
							<td><strong>${esc(strategyLabel(g.strategy))}</strong></td>
							<td translate="no">${esc(g.trades)}</td>
							<td translate="no">${esc(g.wins)} / ${esc(g.losses)}</td>
							<td translate="no">${esc(fmtNum(g.winRatePct, 1))}%</td>
							<td translate="no">${esc(fmtNum(g.profitFactor, 2))}</td>
							<td class="${cls}" translate="no">${g.netPnlUsdt >= 0 ? "+" : ""}${esc(fmtNum(g.netPnlUsdt, 2))} USDT</td>
						</tr>`;
					})
					.join("");
			}
		}

		const calHost = el("equity-trading-calendar-host");
		if (calHost && window.QuantUI?.TradingCalendar?.mount) {
			const calInput = {
				trades: Array.isArray(data.calendarTrades) ? data.calendarTrades : [],
				emptyText: t("当前口径下暂无已平仓归因记录"),
			};
			if (!state.calendarInstance) {
				state.calendarInstance = window.QuantUI.TradingCalendar.mount(calHost, calInput);
			} else {
				state.calendarInstance.update(calInput);
			}
		}
	}

	function syncSelectOptionLabels() {
		const execSel = el("equity-cfg-execution-mode");
		if (execSel) {
			const map = {
				dry_run: t("模拟演练 (dry_run)"),
				testnet: t("测试网执行 (testnet)"),
				live: t("正式盘实盘 (live)"),
			};
			Array.from(execSel.options).forEach((opt) => {
				if (map[opt.value]) opt.textContent = map[opt.value];
			});
		}
		const dm = el("equity-cfg-decision-mode");
		if (dm) {
			const map = {
				quant_ai: t("量化信号 + AI 裁决"),
				quant_only: t("纯量化直通"),
				ai_only: t("仅 AI 组合"),
			};
			Array.from(dm.options).forEach((opt) => {
				if (map[opt.value]) opt.textContent = map[opt.value];
			});
		}
		for (const wgId of ["equity-cfg-weekend-guard", "equity-bt-weekend"]) {
			const wg = el(wgId);
			if (wg) {
				const map = {
					block_new: t("周五尾盘禁开新仓"),
					close_before_weekend: t("周五尾盘自动平仓"),
					allow: t("不限制"),
				};
				Array.from(wg.options).forEach((opt) => {
					if (map[opt.value]) opt.textContent = map[opt.value];
				});
			}
		}
		const pmSel = el("equity-cfg-premarket-gate");
		if (pmSel) {
			const map = {
				balanced: t("均衡（5日方向 + 低波 0.5x）"),
				strict: t("严格（5日方向 + 死水日暂停）"),
				off: t("关闭（原始策略）"),
			};
			Array.from(pmSel.options).forEach((opt) => {
				if (map[opt.value]) opt.textContent = map[opt.value];
			});
		}
		const limSide = el("equity-limit-side");
		if (limSide) {
			const map = { long: t("做多 (long)"), short: t("做空 (short)") };
			Array.from(limSide.options).forEach((opt) => {
				if (map[opt.value]) opt.textContent = map[opt.value];
			});
		}

	}

	async function loadCyclesPage(page) {
		const targetPage = Math.max(1, Math.floor(page || 1));
		try {
			const res = await fetch(
				`/api/tokenized-stock-contracts/cycles?page=${targetPage}&pageSize=${state.cyclesPageSize}`,
				{ headers: getAuthHeaders() },
			);
			const data = await res.json().catch(() => null);
			if (res.ok && data?.success) {
				state.cycles = Array.isArray(data.items) ? data.items : [];
				state.cyclesPage = Number(data.page || targetPage);
				state.cyclesTotal = Number(data.total || state.cycles.length);
				state.cyclesTotalPages = Math.max(1, Number(data.totalPages || 1));
				renderCycles();
				renderAuditWorkspace();
			}
		} catch {}
	}

	function renderCycles() {
		const container = el("equity-cycles-list");
		const pagEl = el("equity-cycles-pagination");
		const pageInfoEl = el("equity-cycles-page-info");
		const prevBtn = el("equity-cycles-prev");
		const nextBtn = el("equity-cycles-next");
		if (!container) return;
		const cycles = Array.isArray(state.cycles) && state.cycles.length
			? state.cycles
			: Array.isArray(state.status?.cycles)
				? state.status.cycles
				: [];
		if (pagEl) {
			if (state.cyclesTotal > 0) {
				pagEl.hidden = false;
				if (pageInfoEl) {
					pageInfoEl.textContent = t("第 {page} / {totalPages} 页 · 共 {total} 条", {
						page: state.cyclesPage,
						totalPages: state.cyclesTotalPages,
						total: state.cyclesTotal,
					});
				}
				if (prevBtn) prevBtn.disabled = state.cyclesPage <= 1;
				if (nextBtn) nextBtn.disabled = state.cyclesPage >= state.cyclesTotalPages;
			} else {
				pagEl.hidden = true;
			}
		}
		if (!cycles.length) {
			container.innerHTML = `<div class="equity-empty">${esc(t("暂无结构化组合决策记录，点击上方按钮立即运行一次币安美股永续评估。"))}</div>`;
			return;
		}
		container.innerHTML = cycles
			.map((cycle, idx) => {
				const plan = cycle.proposal?.plan || cycle.baseline || {};
				const usage = cycle.usage || {};
				const latency = Number.isFinite(Number(usage.latencyMs)) ? `${Math.round(Number(usage.latencyMs))}ms` : "--";
				const tokens = Number.isFinite(Number(usage.totalTokens)) ? `${usage.totalTokens} tok` : "";
				const rejected = Array.isArray(cycle.proposal?.rejectedReasons) ? cycle.proposal.rejectedReasons : [];
				const topCandidates = Array.isArray(cycle.snapshot?.candidates) ? cycle.snapshot.candidates.slice(0, 5) : [];
				const actions = Array.isArray(cycle.actions) ? cycle.actions : [];

				const selectHtml = plan.select
					? `<div class="equity-candidate-row">
							<strong translate="no">${esc(plan.select.symbol)} · ${esc(plan.select.side.toUpperCase())}${plan.select.execution === "limit" && plan.select.limitPrice ? ` · GTX @$${esc(fmtPrice(plan.select.limitPrice))}` : ""}</strong>
							<span>${esc(t("置信度 {pct}%", { pct: (Number(plan.select.confidence || 0) * 100).toFixed(0) }))}</span>
							<span translate="no">${esc(plan.select.thesis || "")}</span>
						</div>`
					: "";

				const candHtml = topCandidates.length
					? `<div class="equity-cycle-candidates">
							<span class="equity-kpi-label">${esc(t("本轮 Top 候选快照"))}</span>
							${topCandidates
								.map(
									(c) => `<div class="equity-candidate-row">
										<strong translate="no">${esc(c.symbol)} (${esc(c.side)})</strong>
										<span translate="no">$${esc(fmtPrice(c.price))} · ${esc(t("点差"))} ${esc(fmtNum(c.spreadBps, 1))}bps</span>
										<span translate="no">SL ${esc(fmtPrice(c.stopLoss))} / TP ${esc(fmtPrice(c.takeProfit))}</span>
										<span class="equity-badge ${c.budget?.ok ? "equity-badge-ok" : "equity-badge-warn"}" title="${esc(c.budget?.reason || "")}">${esc(c.budget?.ok ? t("可开仓") : budgetReasonLabel(c.budget?.reason))}</span>
									</div>`,
								)
								.join("")}
						</div>`
					: "";

				const actionsHtml = actions.length
					? `<div class="equity-cycle-candidates">
							<span class="equity-kpi-label">${esc(t("执行回执"))}</span>
							${actions
								.map(
									(a) => `<div class="equity-candidate-row">
										<strong translate="no">${esc(a.symbol)} · ${esc(t(({open:"市价开仓",close:"平仓",cancel_limit:"撤销挂单",place_limit:"GTX挂单",protection:"保护同步"})[a.type] || a.type))}</strong>
										<span class="equity-badge ${["expired","cancelled","unfilled","reconciling"].includes(a.state)?"":a.success?"equity-badge-ok":"equity-badge-bad"}">${esc(a.state==="reconciling"?t("待核验"):window.tradeReceiptLabel(a.state,a.source) || t(a.success?"成功":"失败"))}</span>
										<span translate="no">${esc(a.state==="reconciling" ? t("请勿重复提交") : a.state && a.orderId ? "#"+a.orderId : (window.QuantUI?.executionLabel?.(a.entryBlock) || t(a.message || "")))}</span>
									</div>`,
								)
								.join("")}
						</div>`
					: "";

				const rejectedHtml = rejected.length
					? `<div class="equity-cycle-meta"><span>${esc(t("硬风控拦截：{reasons}", { reasons: rejected.map((r) => budgetReasonLabel(r)).join("、") }))}</span></div>`
					: "";

				return `<details class="equity-cycle-item"${idx === 0 ? " open" : ""}>
					<summary class="equity-cycle-summary">
						<span class="equity-cycle-head-left">
							<span class="equity-cycle-status" data-status="${esc(cycle.status)}">${esc(cycleStatusLabel(cycle.status))}</span>
							<span class="equity-session-badge" data-session="${esc(cycle.session)}">${esc(sessionLabel(cycle.session))}</span>
							<strong translate="no">${esc(plan.select ? `${plan.select.symbol} ${plan.select.side.toUpperCase()}` : cycle.executionMode)}</strong>
						</span>
						<span class="equity-refresh-meta" translate="no">${esc(fmtTime(cycle.asOf))}</span>
					</summary>
					<div class="equity-cycle-body">
						<p class="equity-cycle-rationale" translate="no">${esc(plan.rationale || cycle.reason || "--")}</p>
						${plan.waitFor ? `<div class="equity-cycle-meta"><span>${esc(t("观察条件："))}<span translate="no">${esc(plan.waitFor)}</span></span></div>` : ""}
						<div class="equity-cycle-meta">
							<span>${esc(t("模型："))}<span translate="no">${esc(modelLabel(cycle.model))}</span></span>
							<span>${esc(t("耗时："))}<span translate="no">${esc(latency)}</span></span>
							${tokens ? `<span translate="no">${esc(tokens)}</span>` : ""}
							<span>${esc(t("模式："))}<span translate="no">${esc(cycle.executionMode)}</span></span>
						</div>
						${selectHtml}
						${rejectedHtml}
						${actionsHtml}
						${candHtml}
					</div>
				</details>`;
			})
			.join("");
	}

	function formatEquitySourceLabel(raw) {
		const key = String(raw || "").trim();
		if (!key || key === "--") return "--";
		const map = {
			xsec_momentum: "横截面动量 (L3/S3)",
			ibs_rsi2_daily: "蓝筹恐慌回归 (IBS+RSI2)",
			crypto_proxy_zscore: "BTC 跨市场残差 (COIN)",
			orb_30m_regular: "ORB 30m 开盘突破",
			us_equity_perp: "美股永续策略",
			us_equity_resting_gtx: "美股被动限价",
			dashboard_manual_add: "手动加仓",
			dashboard_manual_limit_add: "手动限价加仓",
			exchange_manual: "交易所手动（仅观测）",
			exchange_external_order: "交易所外部挂单",
			exchange_external_add: "交易所外部加仓",
			exchange_external_partial_close: "交易所部分平仓",
			dashboard_manual_cancel: "手动撤单",
			dashboard_manual_reprice: "手动改价",
			manual_close: "手动平仓",
			ttl_expired: "超时自动撤单",
			xsec_peer_unavailable: "对侧挂单失败，已申请撤回首腿",
			structure_invalidated: "结构失效撤单",
			price_ran_away: "偏离挂单价撤单",
			equity_max_holding_timeout: "持仓到期平仓",
			intraday_eod_closed: "收盘前自动平仓",
			weekend_close: "周末前自动平仓",
			stop_loss: "止损平仓",
			take_profit: "止盈平仓",
		};
		return map[key] ? t(map[key]) : key;
	}

	function renderLedger() {
		const positionsBody = el("equity-positions-body");
		const tradesBody = el("equity-trades-body");
		const positions = state.status?.state?.positions || [];
		const trades = state.status?.state?.trades || [];

		if (positionsBody) {
			if (!positions.length) {
				positionsBody.innerHTML = `<tr class="paper-empty-row"><td colspan="10">${esc(t("暂无美股永续持仓"))}</td></tr>`;
			} else {
				positionsBody.innerHTML = positions
					.map((p) => {
						const pnl = Number(p.unrealizedPnl || 0);
						const pnlCls = pnl > 0 ? "equity-positive" : pnl < 0 ? "equity-negative" : "";
						const mode = p.metadata?.executionMode || "dry_run";
						const hasStop = Boolean(p.stopLoss);
						const stopBadge =
							mode === "dry_run"
								? hasStop
									? `<span class="equity-badge equity-badge-info">${esc(t("模拟止损"))}</span>`
									: `<span class="equity-badge equity-badge-warn">${esc(t("无止损"))}</span>`
								: p.nativeStopOrderId
									? `<span class="equity-badge equity-badge-ok">${esc(t("原生止损已挂"))}</span>`
									: `<span class="equity-badge equity-badge-bad">${esc(t("待补挂止损"))}</span>`;
						const openedMs = Date.parse(p.openedAt);
						const hours = Number.isFinite(openedMs) ? Math.max(0, (Date.now() - openedMs) / 3600000) : 0;
						return `<tr>
							<td translate="no"><strong>${esc(p.symbol)}</strong></td>
							<td><span class="equity-badge ${p.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(p.side === "long" ? t("做多") : t("做空"))}</span></td>
							<td translate="no">${esc(fmtNum(p.leverage, 1))}x</td>
							<td translate="no">${esc(fmtNum(p.marginUsdt, 2))} USDT</td>
							<td translate="no">$${esc(fmtPrice(p.entryPrice))} / $${esc(fmtPrice(p.markPrice))}</td>
							<td translate="no">${p.stopLoss ? `$${esc(fmtPrice(p.stopLoss))}` : "--"} ${stopBadge}</td>
							<td translate="no">${p.takeProfit ? `$${esc(fmtPrice(p.takeProfit))}` : "--"}</td>
							<td translate="no">${esc(hours.toFixed(1))}h</td>
							<td class="${pnlCls}" translate="no">${pnl >= 0 ? "+" : ""}${esc(fmtNum(pnl, 2))} USDT</td>
							<td><span class="portfolio-action-group"><button type="button" class="cyber-btn tokenized-mini-btn portfolio-manage-btn" data-equity-manage-id="${esc(p.positionId)}">${esc(t("管理"))}</button><button type="button" class="cyber-btn tokenized-mini-btn" data-equity-close-id="${esc(p.positionId)}" data-equity-close-sym="${esc(p.symbol)}">${esc(t("平仓"))}</button></span></td>
						</tr>`;
					})
					.join("");
			}
		}

		if (tradesBody) {
			if (!trades.length) {
				tradesBody.innerHTML = `<tr class="paper-empty-row"><td colspan="8">${esc(t("暂无美股永续交易流水"))}</td></tr>`;
			} else {
				tradesBody.innerHTML = trades
					.map((tr) => {
						const mode = tr.metadata?.executionMode || "dry_run";
						return `<tr>
							<td translate="no">${esc(fmtTime(tr.timestamp))}</td>
							<td translate="no"><strong>${esc(tr.symbol)}</strong></td>
							<td>${esc(tr.type === "close" ? t("平仓") : t("开仓"))}</td>
							<td><span class="equity-badge ${tr.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(tr.side === "long" ? t("做多") : t("做空"))}</span></td>
							<td translate="no">$${esc(fmtPrice(tr.price))}</td>
							<td translate="no">${esc(fmtNum(tr.marginUsdt, 2))} USDT</td>
							<td translate="no"><span class="equity-badge equity-badge-info">${esc(mode)}</span></td>
							<td>${esc(formatEquitySourceLabel(tr.source))}</td>
						</tr>`;
					})
					.join("");
			}
		}

		renderRestingOrders();
	}

	function renderRestingOrders() {
		const tbody = el("equity-resting-orders-body");
		if (!tbody) return;
		const recent = Array.isArray(state.status?.recentRestingOrders)
			? state.status.recentRestingOrders
			: Array.isArray(state.status?.restingOrders)
				? state.status.restingOrders
				: [];
		if (!recent.length) {
			tbody.innerHTML = `<tr class="paper-empty-row"><td colspan="9">${esc(t("暂无美股限价挂单"))}</td></tr>`;
			return;
		}
		tbody.innerHTML = recent
			.map((o) => {
				const isActive = ["open", "preparing", "uncertain"].includes(o.status);
				const expMs = Date.parse(o.expiresAt);
				const remMin = Number.isFinite(expMs) ? Math.max(0, Math.ceil((expMs - Date.now()) / 60000)) : 0;
				const ttlText = isActive ? t("剩余 {min} 分", { min: remMin }) : fmtTime(o.updatedAt || o.expiresAt);
				const statusCls =
					o.status === "open"
						? "equity-badge-info"
						: o.status === "filled" || o.status === "partially_filled"
							? "equity-badge-ok"
							: o.status === "failed"
								? "equity-badge-bad"
								: "equity-badge-warn";
				const actionCell = isActive
					? `<span class="portfolio-action-group">${equityRestingActions(o)}</span>`
					: `<span class="text-dim">${esc(formatEquitySourceLabel(o.cancelReason))}</span>`;
				return `<tr>
					<td translate="no"><strong>${esc(o.symbol)}</strong></td>
					<td><span class="equity-badge ${o.side === "long" ? "equity-badge-ok" : "equity-badge-bad"}">${esc(o.side === "long" ? t("做多") : t("做空"))}</span></td>
					<td translate="no">$${esc(fmtPrice(o.limitPrice))} / SL $${esc(fmtPrice(o.stopLoss))}${o.takeProfit ? ` / TP $${esc(fmtPrice(o.takeProfit))}` : ""}</td>
					<td translate="no">${esc(fmtNum(o.marginUsdt, 2))} USDT (${esc(fmtNum(o.leverage, 0))}x)</td>
					<td translate="no">$${esc(fmtPrice(o.invalidationPrice))} / $${esc(fmtPrice(o.runawayPrice))}</td>
					<td translate="no">${esc(ttlText)}</td>
					<td><span class="equity-badge equity-badge-info" translate="no">${esc(o.executionMode || "dry_run")}</span> ${esc(formatEquitySourceLabel(o.strategy || o.source))}</td>
					<td><span class="equity-badge ${statusCls}">${esc(restingStatusLabel(o.status))}</span></td>
					<td>${actionCell}</td>
				</tr>`;
			})
			.join("");
	}

	function prefillLimitFormFromMarket() {
		const sym = state.selectedSymbol || "NVDAUSDT";
		const side = el("equity-limit-side")?.value === "short" ? "short" : "long";
		const summary = state.orderbook?.summary || {};
		const bid = Number(summary.bestBid || state.orderbook?.lastPrice || 0);
		const ask = Number(summary.bestAsk || state.orderbook?.lastPrice || 0);
		const refPx = side === "long" ? bid : ask;
		if (el("equity-limit-symbol")) el("equity-limit-symbol").value = sym;
		if (refPx > 0) {
			const limitPx = side === "long" ? refPx * 0.996 : refPx * 1.004;
			const stopPx = side === "long" ? limitPx * 0.975 : limitPx * 1.025;
			const tpPx = side === "long" ? limitPx * 1.06 : limitPx * 0.94;
			if (el("equity-limit-price")) el("equity-limit-price").value = limitPx.toFixed(2);
			if (el("equity-limit-stop")) el("equity-limit-stop").value = stopPx.toFixed(2);
			if (el("equity-limit-tp")) el("equity-limit-tp").value = tpPx.toFixed(2);
		}
		if (state.config?.maxLeverage && el("equity-limit-leverage")) {
			el("equity-limit-leverage").value = String(state.config.maxLeverage);
		}
	}

	async function placeManualRestingOrder() {
		const btn = el("equity-limit-submit");
		const payload = {
			symbol: String(el("equity-limit-symbol")?.value || "").trim().toUpperCase(),
			side: el("equity-limit-side")?.value === "short" ? "short" : "long",
			limitPrice: Number(el("equity-limit-price")?.value || 0),
			stopLoss: Number(el("equity-limit-stop")?.value || 0),
			takeProfit: Number(el("equity-limit-tp")?.value || 0) || undefined,
			marginUsdt: Number(el("equity-limit-margin")?.value || 0),
			leverage: Number(el("equity-limit-leverage")?.value || 2),
			ttlMinutes: Number(el("equity-limit-ttl")?.value || 120),
		};
		if (!payload.symbol || !(payload.limitPrice > 0) || !(payload.stopLoss > 0) || !(payload.marginUsdt > 0)) {
			toast("限价挂单", t("请完整填写合约、挂单价、止损价和保证金"), "warning");
			return;
		}
		if (btn) btn.disabled = true;
		try {
			const res = await fetch("/api/tokenized-stock-contracts/resting-orders", {
				method: "POST",
				headers: getAuthHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify(payload),
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data.success) {
				toast("限价挂单失败", data.error || data.result?.message || t("挂单未通过风控或盘口被动校验"), "error");
			} else {
				toast("限价挂单已提交", data.result?.message || t("美股被动限价单已挂出"), "success");
			}
			await load({ force: true });
		} finally {
			if (btn) btn.disabled = false;
		}
	}

	async function cancelRestingOrder(id, symbol) {
		if (!id) return;
		const matchedOrder = findEquityRestingOrder(id, symbol);
		if (!matchedOrder) return toast("待核验", t("未找到活动委托，请核对成交记录"), "warning");
		if (matchedOrder.source === "exchange_external_order") {
			if (!window.PositionOpsDrawer?.cancelOrder) return;
			await window.PositionOpsDrawer.cancelOrder({
				id: matchedOrder.exchangeOrderId || matchedOrder.id,
				symbol: matchedOrder.symbol || symbol,
				contract: matchedOrder.contract,
				price: matchedOrder.limitPrice,
				source: "exchange",
			});
			await load({ force: true });
			return;
		}
		const ok = await window.QuantUI?.Modal?.confirm?.({
			message: t("确认撤销 {symbol} 美股被动限价挂单？", { symbol: symbol || id }),
			detail: t("撤单前将自动核验交易所终态，若已成交则立即建仓并挂载原生止损。"),
			tone: "warning",
		});
		if (!ok) return;
		const res = await fetch(`/api/tokenized-stock-contracts/resting-orders/${encodeURIComponent(id)}/cancel`, {
			method: "POST",
			headers: getAuthHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify({ reason: "dashboard_manual_cancel" }),
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok || !data.success) {
			toast("撤单失败", data.error || data.result?.message || t("请稍后重试"), "error");
		} else {
			toast("撤单已处理", data.result?.message || t("美股限价挂单已撤销"), "success");
		}
		await load({ force: true });
	}

	function renderContext() {
		const container = el("equity-context-grid");
		if (!container) return;
		const latestBySymbol = state.status?.context?.latestBySymbol || {};
		const entries = Object.values(latestBySymbol);
		if (!entries.length) {
			container.innerHTML = `<div class="equity-empty">${esc(t("暂无标的上下文快照，点击“刷新上下文”拉取币安指数价、多周期趋势与美股新闻事件。"))}</div>`;
			return;
		}
		container.innerHTML = entries
			.map((snap) => {
				const riskCls =
					snap.eventRiskLevel === "high"
						? "equity-badge-bad"
						: snap.eventRiskLevel === "medium"
							? "equity-badge-warn"
							: "equity-badge-ok";
				const ref = snap.referencePrice;
				const refText = ref?.price
					? `$${fmtPrice(ref.price)} (${ref.provider === "binance_index" ? t("币安指数") : ref.provider || "ref"})`
					: "--";
				const eventTexts = (Array.isArray(snap.keyEvents) ? snap.keyEvents : [])
					.map((ev) => {
						if (typeof ev === "string") return ev.trim();
						if (ev && typeof ev === "object") {
							return String(ev.title || ev.summary || ev.event || ev.headline || ev.text || "").trim();
						}
						return "";
					})
					.filter((s) => s && s !== "[object Object]");
				const events = eventTexts.length
					? `<div class="equity-cycle-meta"><span>${esc(t("关键事件："))}<span translate="no">${esc(eventTexts.slice(0, 2).join("；"))}</span></span></div>`
					: "";
				return `<article class="equity-context-card">
					<div class="equity-context-head">
						<div>
							<strong translate="no">${esc(snap.contractSymbol)}</strong>
							<span class="equity-refresh-meta" translate="no"> → ${esc(snap.underlyingTicker)} (${esc(snap.underlyingName)})</span>
						</div>
						<span class="equity-badge ${riskCls}">${esc(riskLevelLabel(snap.eventRiskLevel))}</span>
					</div>
					<div class="equity-context-kv">
						<div><span>${esc(t("参考价"))}</span><strong translate="no">${esc(refText)}</strong></div>
						<div><span>${esc(t("整体偏向"))}</span><strong>${esc(biasLabel(snap.overallBias))}</strong></div>
						<div><span>${esc(t("趋势方向"))}</span><strong>${esc(trendLabel(snap.trendDirection))}</strong></div>
						<div><span>${esc(t("新闻方向"))}</span><strong>${esc(trendLabel(snap.newsDirection))}</strong></div>
						<div><span>${esc(t("映射质量"))}</span><strong>${esc(snap.mappingQuality === "configured" ? t("已映射") : t("回退"))}</strong></div>
						<div><span>${esc(t("更新时间"))}</span><strong translate="no">${esc(fmtTime(snap.completedAt))}</strong></div>
					</div>
					${events}
				</article>`;
			})
			.join("");
	}

	function applyConfigLockState() {
		const form = el("equity-config-form");
		const lockBtn = el("equity-config-lock-toggle");
		const lockStatus = el("equity-config-lock-status");
		const saveBtn = el("equity-config-save");
		const unlocked = state.configUnlocked;

		if (form) {
			form.querySelectorAll("input, select, textarea").forEach((field) => {
				if (field.dataset.keepEnabled === "true") {
					field.disabled = false;
					return;
				}
				field.disabled = !unlocked;
			});
		}
		if (saveBtn) saveBtn.disabled = !unlocked;
		if (lockBtn) setBound(lockBtn, unlocked ? "锁定只读" : "解锁编辑");
		if (lockStatus) {
			setBound(
				lockStatus,
				unlocked
					? "当前已解锁编辑，修改完成后请点击保存配置。"
					: "配置默认处于只读保护状态，防止误触修改交易模式或预算参数。",
			);
		}
	}

	function populateConfigForm() {
		const cfg = state.config || {};
		const ctx = state.contextConfig || {};
		const setVal = (id, v) => {
			const node = el(id);
			if (!node) return;
			if (node.type === "checkbox") node.checked = Boolean(v);
			else node.value = v ?? "";
		};
		setVal("equity-cfg-enabled", cfg.enabled);
		setVal("equity-cfg-watchlist", cfg.watchlist ?? "");
		setVal("equity-cfg-execution-mode", cfg.executionMode || "dry_run");
		setVal("equity-cfg-budget", cfg.budgetUsdt ?? 0);
		setVal("equity-cfg-max-leverage", cfg.maxLeverage ?? 2);
		setVal("equity-cfg-max-symbol-margin", cfg.maxSymbolMarginPct ?? 0.08);
		setVal("equity-cfg-max-total-margin", cfg.maxTotalMarginPct ?? 0.2);
		setVal("equity-cfg-risk-percent", cfg.riskPercent ?? 0.5);
		setVal("equity-cfg-stop-atr-mult", cfg.stopAtrMult ?? 2.0);
		setVal("equity-cfg-tp-r-mult", cfg.takeProfitRMultiple ?? 2.5);
		setVal("equity-cfg-max-holding-hours", cfg.maxHoldingHours ?? 72);
		setVal("equity-cfg-max-concurrent", cfg.maxConcurrentPositions ?? 2);
		setVal("equity-cfg-live-enabled", cfg.liveEnabled);
		setVal("equity-cfg-decision-mode", cfg.decisionMode || "quant_ai");
		setVal("equity-cfg-weekend-guard", cfg.weekendGuardMode || "block_new");
		setVal("equity-cfg-premarket-gate", cfg.preMarketGateMode || "balanced");
		setVal("equity-cfg-allow-overnight", Boolean(cfg.allowOvernightEntries));
		setVal("equity-cfg-premarket-ai", cfg.preMarketAiAdvisorEnabled !== false);
		setVal("equity-cfg-max-sector", cfg.maxSectorPositions ?? 1);
		setVal("equity-cfg-breakeven-r", cfg.breakevenRMultiple ?? 1.2);
		setVal("equity-cfg-resting-enabled", cfg.restingLimitEnabled !== false);
		setVal("equity-cfg-resting-max-concurrent", cfg.restingMaxConcurrent ?? 2);
		setVal("equity-cfg-resting-max-ttl", cfg.restingMaxTtlMinutes ?? 120);
		setVal("equity-cfg-resting-max-distance", cfg.restingMaxDistancePct ?? 3.0);
		const enabledStrats = Array.isArray(cfg.enabledStrategies) && cfg.enabledStrategies.length
			? cfg.enabledStrategies
			: ["xsec_momentum", "ibs_rsi2_daily", "crypto_proxy_zscore"];
		setVal("equity-cfg-strat-xsec", enabledStrats.includes("xsec_momentum"));
		setVal("equity-cfg-strat-ibs", enabledStrats.includes("ibs_rsi2_daily"));
		setVal("equity-cfg-strat-cross", enabledStrats.includes("crypto_proxy_zscore"));
		setVal("equity-cfg-context-enabled", ctx.enabled);
		if (cfg.watchlist && el("equity-bt-symbols") && !state.backtestResult) {
			el("equity-bt-symbols").value = cfg.watchlist;
		}
		syncSelectOptionLabels();
		setVal("equity-cfg-context-interval", ctx.intervalMinutes ?? 60);
		setVal("equity-cfg-context-lookback", ctx.lookbackHours ?? 72);
		setVal("equity-cfg-context-feeds", Array.isArray(ctx.feedUrls) ? ctx.feedUrls.join("\n") : "");

		const liveHint = el("equity-live-gate-hint");
		if (liveHint) {
			setBound(
				liveHint,
				state.liveExecutionAllowed
					? "服务器已允许正式盘切换，保存 live 配置时仍需逐字输入中文确认短语。"
					: "服务器未开启环境变量 TOKENIZED_STOCK_ALLOW_LIVE_EXECUTION=true，正式盘实盘闸门处于硬锁状态。",
			);
		}
		applyConfigLockState();
	}

	async function loadAuditView() {
		await loadCyclesPage(state.cyclesPage || 1);
		renderAuditWorkspace();
	}

	async function loadMarketPanels() {
		// Plan A: K-line & orderbook live exclusively in unified 「持仓/交易」 (#tab-portfolio)
		if (!el("equity-kline-canvas")) return;
		const sym = state.selectedSymbol || "NVDAUSDT";
		const tf = state.timeframe || "15m";
		const [candleRes, obRes] = await Promise.all([
			fetch(`/api/tokenized-stock-contracts/candles?symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(tf)}&limit=180`, {
				headers: getAuthHeaders(),
			})
				.then((r) => r.json())
				.catch(() => null),
			fetch(`/api/tokenized-stock-contracts/orderbook?symbol=${encodeURIComponent(sym)}&limit=10`, {
				headers: getAuthHeaders(),
			})
				.then((r) => r.json())
				.catch(() => null),
		]);
		if (candleRes?.success) {
			state.candles = candleRes.candles || [];
			renderCandles();
		}
		if (obRes?.success) {
			state.orderbook = obRes;
			renderOrderbook();
		}
	}

	async function load(options = {}) {
		if (state.loading && !options.force) return;
		state.loading = true;
		try {
			const refreshFlag = options.force ? "?refresh=1" : "";
			const [statusRes, catalogRes, configRes] = await Promise.all([
				fetch("/api/tokenized-stock-contracts/status", { headers: getAuthHeaders() })
					.then((r) => r.json())
					.catch(() => null),
				fetch(`/api/tokenized-stock-contracts/catalog${refreshFlag}`, { headers: getAuthHeaders() })
					.then((r) => r.json())
					.catch(() => null),
				fetch("/api/tokenized-stock-contracts/config", { headers: getAuthHeaders() })
					.then((r) => r.json())
					.catch(() => null),
			]);
			if (statusRes?.success) {
				state.status = statusRes;
				if (state.cyclesPage === 1) {
					state.cycles = Array.isArray(statusRes.cycles) ? statusRes.cycles : [];
					state.cyclesTotal = Number(statusRes.cyclesMeta?.total ?? state.cycles.length);
					state.cyclesTotalPages = Math.max(1, Number(statusRes.cyclesMeta?.totalPages ?? 1));
				}
				state.liveExecutionAllowed = statusRes.liveExecutionAllowed === true;
				state.liveExecutionPhrase = statusRes.liveExecutionPhrase || LIVE_PHRASE_DEFAULT;
				state.lastRefreshAt = new Date().toISOString();
				const firstWl = statusRes.settings?.watchlist?.[0]?.symbol;
				if (firstWl && !state.catalog) state.selectedSymbol = firstWl;
			}
			if (catalogRes?.success) {
				state.catalog = catalogRes;
			}
			if (configRes?.success) {
				state.config = configRes.config;
				state.contextConfig = configRes.context;
				if (!state.configUnlocked || options.syncConfigForm) populateConfigForm();
			}
			renderHeaderAndKpis();
			renderDashboardSummary();
			renderCatalogControls();
			renderChartLinkedOrders();
			renderQuantSignalsAndPerf();
			renderCycles();
			renderAuditWorkspace();
			renderLedger();
			renderContext();
			void loadRadar();
			if (state.activeTab === "ledger") void loadPerformance(state.perfMode);
			await loadMarketPanels();
			window.QuantI18n?.apply?.(root);
		} finally {
			state.loading = false;
		}
	}

	async function fetchDashboardSummaryOnly() {
		try {
			const res = await fetch("/api/tokenized-stock-contracts/status", { headers: getAuthHeaders() });
			if (!res.ok) return;
			const data = await res.json().catch(() => null);
			if (data?.success) {
				state.status = data;
				renderDashboardSummary();
			}
		} catch {}
	}

	const tr = (zh,en) => document.documentElement.lang.startsWith("en") ? en : zh;
	let observation, observationPreview, expiryTimer, observationBusy=false, dirty=false;
	const obs = id => el("eo-"+id);
	const postObservation = async (url,payload) => {
		const response=await fetch(url,{cache:"no-store",headers:getAuthHeaders({"Content-Type":"application/json"}),
			...(payload?{method:"POST",body:JSON.stringify(payload)}:{})});
		const data=await response.json();
		if(!response.ok || !data.success) throw Error(data.error||data.message||"HTTP "+response.status);
		return data;
	};
	function observationForm(){
		const host=el("equity-observation");
		if(!host)return;
		const previous=Array.from(host.querySelectorAll("input,select"));
		const select=(id,label,options)=>`<label>${label}<select id="eo-${id}" class="cyber-input">${Object.entries(options).map(([v,l])=>`<option value="${v}">${l}</option>`).join("")}</select></label>`;
		const number=(id,label,min,max,step=1)=>`<label>${label}<input id="eo-${id}" class="cyber-input" type="number" required min="${min}" ${max?'max="'+max+'"':''} step="${step}"></label>`;
		host.innerHTML=`<div class="eo-head"><h2 class="equity-card-title">${tr("美股永续 · 观察与推荐","US equity perpetuals · Observation")}</h2><span id="eo-scope"></span></div>
			<p class="equity-card-sub">${tr("全目录仅供观察。推荐不会修改交易白名单、调用 AI 或下单。","Catalog observation never changes trading access, calls AI or places orders.")}</p>
			<form id="eo-form"><div class="eo-grid">
			${select("equityDiscoveryMode",tr("发现方式","Discovery"),{off:tr("关闭自动观察","Automatic observation off"),observe:tr("只读观察","Observe only"),authorized:tr("授权范围供数","Authorized strategy data")})}
			${select("equityObserveScope",tr("观察范围","Coverage"),{selected:tr("白名单与自选","Allowlist and watchlist"),catalog:tr("已核验全目录","Verified catalog")})}
			${select("profile",tr("推荐模板","Profile"),{balanced:tr("均衡精选","Balanced"),high_liquidity:tr("高流动性","High liquidity"),momentum:tr("趋势动量","Momentum"),low_vol_etf:tr("宽基与蓝筹","Indexes and blue chips")})}
			${select("refresh",tr("刷新方式","Refresh"),{manual:tr("手动","Manual"),cycle:tr("跟随美股评估周期","After equity evaluations")})}
			${number("minVolume24hUsdt",tr("最低 24h 成交额 · USDT","Min 24h turnover · USDT"),0,null,"any")}
			${number("maxSpreadBps",tr("最大价差 · bps","Max spread · bps"),2,50,"any")}
			${number("limit",tr("最多推荐","Max results"),3,10)}
			${number("maxPerSector",tr("每行业上限","Max per sector"),1,10)}
			</div><div class="eo-actions"><label><input type="checkbox" id="eo-excludeLeveragedInverse"> ${tr("排除杠杆及反向产品","Exclude leveraged and inverse products")}</label>
			<button type="button" class="cyber-btn" id="eo-reset">${tr("读取已保存设置","Reload settings")}</button>
			<button type="button" class="cyber-btn" id="eo-save">${tr("预览偏好变更","Preview preferences")}</button>
			<button class="cyber-btn" id="eo-probe">${tr("刷新推荐","Refresh results")}</button></div></form>
			<div id="eo-message" role="status"></div><div id="eo-supply"></div><div id="eo-results"></div>`;
		obs("form").onsubmit=e=>{e.preventDefault();void requestObservation("probe");};
		obs("reset").onclick=()=>void requestObservation("load");
		obs("save").onclick=()=>void requestObservation(observationPreview?"apply":"preview");
		obs("form").oninput=()=>{
			dirty=true;
			resetPreview();
			state.recommendedWatchlist=null;
			renderWatchlistRecommendation();
			obs("message").textContent=tr("当前为未保存偏好。刷新只试算，不保存。","Unsaved preferences. Refresh runs a preview only.");
		};
		let profile=obs("profile").value;
		const defaultVolume=name=>name==="high_liquidity"?30000000:10000000;
		obs("profile").onfocus=()=>{profile=obs("profile").value;};
		obs("profile").onchange=()=>{
			const volume=obs("minVolume24hUsdt");
			if(volume.valueAsNumber===defaultVolume(profile))volume.value=defaultVolume(obs("profile").value);
			profile=obs("profile").value;
		};
		obs("equityDiscoveryMode").onchange=()=>syncRefresh();
		obs("results").onclick=event=>{
			const button=event.target.closest("[data-eo-action]");
			const r=state.recommendedWatchlist;
			if(!r||!button)return;
			if(Date.now()>=r.expiresAt)return renderWatchlistRecommendation();
			const row=r.items.find(item=>item.baseSymbol===button.dataset.base);
			if(!row)return;
			openEquityPolicy([row.baseSymbol],{scope:r.scope,revision:r.revision,expiresAt:r.expiresAt,action:button.dataset.eoAction});
		};
		if(previous.length && observation){
			for(const field of previous){
				const target=el(field.id);
				if(field.type==="checkbox")target.checked=field.checked;
				else target.value=field.value;
			}
			const scopeEl = obs("scope");
			if (scopeEl) {
				scopeEl.textContent = formatObservationScope(observation.scope, observation.revision);
				scopeEl.title = observation.scope + " · v" + observation.revision;
			}
			resetPreview();
			syncRefresh();
			if(dirty)obs("message").textContent=tr("偏好尚未保存","Unsaved preferences");
		}
		obs("form").inert=!!observationBusy;
	}
	function renderSupply(){
		const target=obs("supply"),limits=observation?.limits,report=observation?.strategy;
		if(!target||!limits)return;
		const active=observation.equityDiscoveryMode==="authorized";
		const preview=obs("equityDiscoveryMode").value==="authorized"&&!active;
		const status={ranked:tr("已完成排名","Ranked"),incomplete:tr("样本不全，暂停再平衡","Incomplete sample · Rebalance paused"),
			disabled:tr("策略未启用","Disabled"),outside_window:tr("非再平衡时段","Outside window"),
			insufficient:tr("有效样本不足","Insufficient sample"),not_due:tr("未到再平衡日","Not due")};
		const proxy={aligned:tr("已对齐","Aligned"),misaligned:tr("时间未对齐，跳过信号","Not aligned · Signal skipped"),pending:tr("缺少数据","Unavailable"),unused:tr("本轮未使用","Unused")};
		const lines=[tr("共享合约上限","Shared contract limit")+" "+limits.concurrent+" / "+tr("每行业","Per sector")+" "+limits.sector];
		if(limits.xsecEnabled)lines.push(tr("横截面动量 · 共用合约名额，豁免行业上限","Cross-sectional momentum · Shared contract slots, sector limit waived"));
		if(limits.proxyEnabled)lines.push(tr("加密代理 · BTC 仅作只读基准，COIN 适用时段例外","Crypto proxy · BTC read-only, session exception for COIN"));
		const title=preview?tr("待保存 · 授权范围供数","Unsaved · Authorized strategy data"):active?tr("已配置 · 授权范围供数","Configured · Authorized strategy data"):tr("策略供数 · 原独立链路","Strategy data · Original source");
		target.innerHTML=`<div class="eo-head"><strong>${title}</strong>${report?'<span>'+tr("最近评估","Last evaluation")+' · '+new Date(report.at).toLocaleString()+'</span>':''}</div>
			<div class="eo-meta">${tr("供数仅限交易白名单内的有效标的。推荐数量不限制策略样本，原交易开关与实盘许可继续生效。","Only eligible allowlisted instruments feed strategies. Recommendation limits do not cap the sample. Existing trading gates apply.")}</div>
			<div class="eo-limits">${lines.map(line=>'<span>'+esc(line)+'</span>').join("")}</div>`;
		if(!report||preview){
			if(active&&!preview)target.insertAdjacentHTML("beforeend",'<div class="eo-meta">'+tr("等待授权后的首次评估","Waiting for the first authorized evaluation")+'</div>');
			return;
		}
		const warning=report.xsec==="incomplete"||report.proxy==="misaligned"||report.directory!=="available";
		const details=[tr("评估 / 准入","Evaluated / eligible")+" "+report.evaluated.length+" / "+report.eligible.length,
			tr("横截面","Ranking")+" · "+(status[report.xsec]||report.xsec),tr("代理基准","Proxy")+" · "+(proxy[report.proxy]||report.proxy)];
		if(report.reads)details.push(tr("同轮复用","Reused reads")+" "+report.reads.reused);
		if(report.directory!=="available")details.push(tr("目录为空或不可用","Empty or unavailable directory"));
		if(report.window?.close===null)details.push(tr("交易日历未核验","Unknown calendar"));
		if(report.missing.length)details.push(tr("缺失","Missing")+" · "+report.missing.join(", "));
		target.insertAdjacentHTML("beforeend",'<div class="eo-limits" data-warning="'+warning+'">'+details.map(line=>'<span>'+esc(line)+'</span>').join("")+'</div>');
	}
	function syncRefresh(){
		renderSupply();
		obs("probe").disabled=!observation?.active;
		obs("refresh").disabled=obs("equityDiscoveryMode").value==="off";
		if(obs("refresh").disabled)obs("refresh").value="manual";
	}
	function resetPreview(){
		observationPreview=null;
		obs("save").textContent=tr("预览偏好变更","Preview preferences");
	}
	function populateObservation(data){
		observation=data;
		dirty=false;
		resetPreview();
		const scopeEl = obs("scope");
		if (scopeEl) {
			scopeEl.textContent = formatObservationScope(data.scope, data.revision);
			scopeEl.title = data.scope + " · v" + data.revision;
		}
		for(const [key,value] of Object.entries({...data.recommendation,equityDiscoveryMode:data.equityDiscoveryMode,equityObserveScope:data.equityObserveScope})){
			if(key==="excludeLeveragedInverse")obs(key).checked=value;
			else obs(key).value=value;
		}
		syncRefresh();
		state.recommendedWatchlist=data.result;
		obs("message").textContent=data.active?tr("1 bps = 0.01%。仅在原美股评估运行时跟随刷新。","1 bps = 0.01%. Cycle refresh requires an existing equity evaluation."):tr("当前环境未启用币安美股模块","Binance equity module unavailable");
		renderWatchlistRecommendation();
	}
	async function requestObservation(action){
		if(observationBusy)return;
		const form=obs("form");
		if(!form)return;
		if(action!=="load" && (!observation || !form.reportValidity()))return;
		observationBusy=true;
		form.inert=true;
		obs("message").textContent=tr("正在读取…","Loading…");
		const endpoint="/api/market-discovery/";
		try{
			if(action==="load")return populateObservation(await postObservation(endpoint+"equity"));
			const {scope,revision,assetClass}=observation;
			const equityObserveScope=obs("equityObserveScope").value;
			const equityDiscoveryMode=obs("equityDiscoveryMode").value;
			const recommendation={profile:obs("profile").value,refresh:obs("refresh").value,
				excludeLeveragedInverse:obs("excludeLeveragedInverse").checked};
			for(const key of ["limit","maxSpreadBps","minVolume24hUsdt","maxPerSector"])recommendation[key]=obs(key).valueAsNumber;
			if(recommendation.maxPerSector>recommendation.limit)throw Error(tr("每行业上限不能超过推荐数量","Sector limit exceeds result limit"));
			if(action==="probe"){
				const data=await postObservation("/api/tokenized-stock-contracts/watchlist/recommend",{scope,revision,equityObserveScope,...recommendation});
				state.recommendedWatchlist=data.result;
				obs("message").textContent=dirty?tr("试算结果 · 偏好尚未保存","Preview · Unsaved preferences"):"";
				renderWatchlistRecommendation();
			}else if(action==="preview"){
				const result=await postObservation(endpoint+"policy/preview",{scope,revision,assetClass,equityDiscoveryMode,equityObserveScope,recommendation});
				if(result.requiresConfirmation||result.added.length||result.removed.length)throw Error("Unexpected access change");
				const changes=[];
				for(const [key,value] of Object.entries({equityDiscoveryMode,equityObserveScope,...recommendation})){
					const before=observation[key]??observation.recommendation[key];
					if(before===value)continue;
					const field=obs(key);
					const name=field.parentElement.childNodes;
					const label=(field.type==="checkbox"?name[1]:name[0]).textContent.trim();
					const display=v=>typeof v==="boolean"?(v?tr("是","Yes"):tr("否","No")):
						Array.from(field.options||[]).find(o=>o.value===v)?.textContent??v;
					changes.push(label+" "+display(before)+" → "+display(value));
				}
				if(!changes.length){
					obs("message").textContent=tr("偏好未变化","No changes");
					return;
				}
				observationPreview=result.previewId;
				obs("save").textContent=tr("确认保存偏好","Confirm preferences");
				obs("message").textContent=tr("仅更新供数和推荐设置，不变更交易范围。","Update data and recommendation settings without changing trading access.")+" · v"+revision+" → v"+(revision+1)+" · "+changes.join(" · ");
			}else{
				await postObservation(endpoint+"policy/apply",{previewId:observationPreview,expectedRevision:revision});
				const data=await postObservation(endpoint+"equity");
				if(data.scope!==scope||data.revision!==revision+1)throw Error("policy_changed");
				populateObservation(data);
				obs("message").textContent=tr("偏好已保存，交易范围未变","Preferences saved. Trading access unchanged.");
			}
		}catch(error){
			resetPreview();
			state.recommendedWatchlist=null;
			renderWatchlistRecommendation();
			obs("message").textContent=tr("请重新读取设置 · ","Reload settings · ")+error.message;
		}finally{obs("form").inert=false;observationBusy=false;}
	}
	function renderWatchlistRecommendation(){
		const box=obs("results");
		if(!box)return;
		clearTimeout(expiryTimer);
		const r=state.recommendedWatchlist;
		if(!r){box.textContent="";return;}
		if(r.expiresAt<=Date.now()){box.textContent=tr("推荐已过期，请刷新。","Results expired. Refresh to continue.");return;}
		expiryTimer=setTimeout(renderWatchlistRecommendation,r.expiresAt-Date.now()+10);
		const names={
			missing_quote:"缺盘口",stale_quote:"报价过期或时间未知",invalid_quote:"异常盘口",spread_exceeded:"价差超限",
			missing_turnover:"成交额缺失",insufficient_turnover:"成交额不足",explicit_deny:"禁止开仓",unclassified:"产品待核验",
			newly_listed_cooling:"新上市观察期(<30天)",leveraged_inverse:"杠杆或反向",sector_limit:"行业已满",limit:"数量已满",probe_limit:"未探测",
			missing_price:"缺价格",outside_profile:"模板范围外",outside_allowlist:"未授权",manage_only:"仅管理",listed:"名单内"
		};
		const label=k=>tr(names[k]||k,k.replaceAll("_"," "));
		const c=r.coverage;
		const coverage=[[tr("推荐","Picks"),r.items.length],[tr("已核验盘口","Verified books"),c.verified],
			[tr("探测 / 上限","Probes / cap"),c.probed+" / "+c.probeLimit],[tr("观察 / 目录","Observed / catalog"),c.observed+" / "+c.catalog]];
		const tags=Object.entries(r.excluded).map(([k,n])=>esc(label(k))+" "+n).join(" · ");
		const button=(action,text,base)=>`<button type="button" class="cyber-btn" data-eo-action="${action}" data-base="${esc(base)}">${text}</button>`;
		const empty=r.directoryStatus==="unavailable"?tr("目录不可用","Catalog unavailable"):r.directoryStatus==="empty"?tr("目录为空","Empty catalog"):
			!c.observed?tr("观察范围为空，请添加自选或选择全目录。","Choose catalog or add watched symbols."):tr("已探测范围内暂无合格结果","No qualifying results in the checked sample");
		box.innerHTML=`<div class="eo-stats">${coverage.map(([k,v])=>`<div>${k}<strong>${v}</strong></div>`).join("")}</div>
		<div class="eo-meta">Binance · ${esc(r.source)} · ${esc(r.executionMode)} · ${esc(r.criteriaSummary)} · ${new Date(r.generatedAt).toLocaleTimeString()} – ${new Date(r.expiresAt).toLocaleTimeString()}</div>
		${!r.items.length?`<p>${empty}</p>`:""}
		${r.items.map(i=>`<div class="eo-pick"><strong>${esc(i.symbol)}</strong><span>${esc(tr(i.sector,i.sectorId))} · ${esc(label(i.access))}</span><span>${fmtNum(i.quoteVolume24h/1e6,2)}M USDT · ${fmtNum(i.spreadBps)} bps</span>
		<div>${button("observe",tr("加入观察","Watch"),i.baseSymbol)}${i.access==="listed"?"":button("allow",tr("白名单草稿","Allowlist draft"),i.baseSymbol)}${button("deny",tr("禁止草稿","Deny draft"),i.baseSymbol)}</div></div>`).join("")}
		${tags?`<details><summary>${tr("排除明细","Exclusions")} · ${tags}</summary>${r.rows.filter(i=>i.excluded).map(i=>`<div class="eo-meta">${esc(i.symbol)} · ${esc(label(i.access))} · ${esc(label(i.excluded))} · ${i.quoteVolume24h===null?"—":fmtNum(i.quoteVolume24h,0)} USDT · ${i.spreadBps===null?"—":fmtNum(i.spreadBps)} bps</div>`).join("")}</details>`:""}`;
	}
	function jumpToUsEquityTab(symbol) {
		if (symbol) state.selectedSymbol = symbol;
		const navBtn = document.querySelector('[data-tab="tab-tokenized-equities"]');
		if (navBtn) navBtn.click();
		setTab("dashboard");
		void load({ force: false });
	}

	function jumpToUsEquityBacktest() {
		const navBtn = document.querySelector('[data-tab="tab-intelligent-backtest"]');
		if (navBtn) navBtn.click();
		setTimeout(() => {
			if (window.scannerLab && typeof window.scannerLab.activate === "function") {
				window.scannerLab.activate("us_equity");
			} else {
				el("lab-us-equity")?.click();
			}
		}, 30);
	}

	function syncBacktestPanel() {
		syncSelectOptionLabels();
		const wl = state.config?.watchlist || (state.status?.settings?.watchlist || []).map((w) => w.symbol).join(",");
		if (window.usEquityBacktestLab && typeof window.usEquityBacktestLab.activate === "function") {
			window.usEquityBacktestLab.activate({ watchlist: wl });
		}
		const labEl = el("us-equity-lab");
		if (labEl) window.QuantI18n?.apply?.(labEl);
	}

	async function runDecisionNow() {
		const btn = el("equity-decision-run");
		if (btn) {
			btn.disabled = true;
			btn.textContent = t("决策运行中...");
		}
		try {
			const res = await fetch("/api/tokenized-stock-contracts/decision/run", {
				method: "POST",
				headers: getAuthHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({}),
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data.success) {
				toast("美股组合决策", data.error || data.result?.message || t("运行失败"), "error");
			} else {
				const status=data.result?.cycle?.status || data.result?.status;
                const warn=["partial","reconciling","failed"].includes(status);
                toast("美股组合决策",warn?cycleStatusLabel(status):data.result?.message || t("本轮美股永续组合决策已完成"), warn?"warning":"success");
			}
			await load({ force: true });
		} finally {
			if (btn) {
				btn.disabled = false;
				btn.textContent = t("立即运行组合决策");
			}
		}
	}

	async function runContextNow() {
		const btn = el("equity-context-run");
		if (btn) {
			btn.disabled = true;
			btn.textContent = t("刷新中...");
		}
		try {
			const res = await fetch("/api/tokenized-stock-contracts/context/run", {
				method: "POST",
				headers: getAuthHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify({}),
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data.success) {
				toast("标的上下文", data.error || data.result?.error || t("上下文刷新失败"), "error");
			} else {
				toast("标的上下文", t("美股标的上下文已更新"), "success");
			}
			await load({ force: true });
		} finally {
			if (btn) {
				btn.disabled = false;
				btn.textContent = t("刷新上下文");
			}
		}
	}

	async function closePosition(positionId, symbol) {
		if (!positionId) return;
		const ok = await window.QuantUI?.Modal?.confirm?.({
			message: t("确认平仓 {symbol} 美股永续持仓？", { symbol: symbol || positionId }),
			detail: t("平仓后将按当前模式结算，并自动撤销该持仓关联的币安原生止损单。"),
			tone: "warning",
		});
		if (!ok) return;
		const res = await fetch(`/api/tokenized-stock-contracts/positions/${encodeURIComponent(positionId)}/close`, {
			method: "POST",
			headers: getAuthHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify({ percent: 100 }),
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok || !data.success) {
			toast("平仓失败", data.error || data.result?.message || t("请检查持仓状态"), "error");
		} else {
			toast("平仓完成", data.result?.message || t("美股永续持仓已平仓"), "success");
		}
		await load({ force: true });
	}

	async function saveConfig() {
		if (!state.configUnlocked) return;
		const executionMode = el("equity-cfg-execution-mode")?.value || "dry_run";
		const liveEnabled = Boolean(el("equity-cfg-live-enabled")?.checked);
		const requestingLive = executionMode === "live" || liveEnabled;
		const wasAlreadyLive = state.config?.executionMode === "live" && state.config?.liveEnabled === true;

		let confirmation = "";
		if (requestingLive && !wasAlreadyLive) {
			if (!state.liveExecutionAllowed) {
				toast("禁止启用正式盘", t("服务器未开启环境变量 TOKENIZED_STOCK_ALLOW_LIVE_EXECUTION=true，请先在服务端授权后再启用。"), "error");
				return;
			}
			const phrase = state.liveExecutionPhrase || LIVE_PHRASE_DEFAULT;
			const confirmed = await window.QuantUI?.Modal?.confirm?.({
				message: t("您即将启用币安美股永续正式盘实盘执行，将使用真实 USDT 资金下单。"),
				detail: t("确认后所有美股开仓均会强制挂载币安原生止损。请逐字输入下方确认短语继续。"),
				phrase,
				tone: "danger",
			});
			if (!confirmed) return;
			confirmation = phrase;
		}

		const enabledStrategies = [];
		if (el("equity-cfg-strat-xsec")?.checked) enabledStrategies.push("xsec_momentum");
		if (el("equity-cfg-strat-ibs")?.checked) enabledStrategies.push("ibs_rsi2_daily");
		if (el("equity-cfg-strat-cross")?.checked) enabledStrategies.push("crypto_proxy_zscore");

		const payload = {
			enabled: Boolean(el("equity-cfg-enabled")?.checked),
			executionMode,
			budgetUsdt: Number(el("equity-cfg-budget")?.value ?? 0),
			maxLeverage: Number(el("equity-cfg-max-leverage")?.value || 2),
			maxSymbolMarginPct: Number(el("equity-cfg-max-symbol-margin")?.value || 0.08),
			maxTotalMarginPct: Number(el("equity-cfg-max-total-margin")?.value || 0.2),
			riskPercent: Number(el("equity-cfg-risk-percent")?.value || 0.5),
			stopAtrMult: Number(el("equity-cfg-stop-atr-mult")?.value || 2.0),
			takeProfitRMultiple: Number(el("equity-cfg-tp-r-mult")?.value || 2.5),
			maxHoldingHours: Number(el("equity-cfg-max-holding-hours")?.value || 72),
			maxConcurrentPositions: Number(el("equity-cfg-max-concurrent")?.value || 2),
			decisionMode: el("equity-cfg-decision-mode")?.value || "quant_ai",
			enabledStrategies,
			weekendGuardMode: el("equity-cfg-weekend-guard")?.value || "block_new",
			preMarketGateMode: el("equity-cfg-premarket-gate")?.value || "balanced",
			maxSectorPositions: Number(el("equity-cfg-max-sector")?.value || 1),
			allowOvernightEntries: Boolean(el("equity-cfg-allow-overnight")?.checked),
			preMarketAiAdvisorEnabled: Boolean(el("equity-cfg-premarket-ai")?.checked),
			breakevenRMultiple: Number(el("equity-cfg-breakeven-r")?.value ?? 1.2),
			restingLimitEnabled: Boolean(el("equity-cfg-resting-enabled")?.checked),
			restingMaxConcurrent: Number(el("equity-cfg-resting-max-concurrent")?.value || 2),
			restingMaxTtlMinutes: Number(el("equity-cfg-resting-max-ttl")?.value || 120),
			restingMaxDistancePct: Number(el("equity-cfg-resting-max-distance")?.value || 3.0),
			liveEnabled,
			confirmation,
			context: {
				contextEnabled: Boolean(el("equity-cfg-context-enabled")?.checked),
				contextIntervalMinutes: Number(el("equity-cfg-context-interval")?.value || 60),
				contextLookbackHours: Number(el("equity-cfg-context-lookback")?.value || 72),
				contextFeedUrls: String(el("equity-cfg-context-feeds")?.value || ""),
			},
		};

		const btn = el("equity-config-save");
		if (btn) btn.disabled = true;
		try {
			const res = await fetch("/api/tokenized-stock-contracts/config", {
				method: "POST",
				headers: getAuthHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify(payload),
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data.success) {
				toast("保存失败", data.error || t("配置校验未通过"), "error");
				return;
			}
			state.config = data.config;
			state.contextConfig = data.context;
			state.configUnlocked = false;
			populateConfigForm();
			toast("配置已保存", t("美股永续参数与风控配置已生效"), "success");
			await load({ force: true });
		} finally {
			applyConfigLockState();
		}
	}

	function handlePresetClick(presetId, mode) {
		const presets = state.catalog?.presets || state.status?.presets || [];
		const group = presets.find((p) => p.id === presetId);
		if (!group) return;
		const symbols = (group.availableSymbols && group.availableSymbols.length ? group.availableSymbols : group.symbols) || [];
		if (!symbols.length) return;
		if (mode === "config") {
			if (!state.configUnlocked) {
				toast("配置已锁定", t("请先点击“解锁编辑”后再应用预设分组"), "warning");
				return;
			}
			openEquityPolicy(symbols);
			return;
		}
		state.selectedSymbol = symbols[0];
		state.searchQuery = "";
		const searchInput = el("equity-symbol-search");
		if (searchInput) searchInput.value = "";
		renderCatalogControls();
		void loadMarketPanels();
	}

	function handleStrategyPresetClick(presetKey) {
		if (!state.configUnlocked) {
			toast("配置已锁定", t("请先点击“解锁编辑”后再套用策略方案"), "warning");
			return;
		}
		const setVal = (id, v) => {
			const node = el(id);
			if (!node) return;
			if (node.type === "checkbox") node.checked = Boolean(v);
			else node.value = String(v);
		};
		if (presetKey === "three_engine_b" || presetKey === "dual_engine_a") {
			const isPlanB = presetKey === "three_engine_b";
			setVal("equity-cfg-strat-xsec", true);
			setVal("equity-cfg-strat-ibs", true);
			setVal("equity-cfg-strat-cross", isPlanB);
			setVal("equity-cfg-risk-percent", 1.0);
			setVal("equity-cfg-stop-atr-mult", 2.5);
			setVal("equity-cfg-tp-r-mult", 2.5);
			setVal("equity-cfg-breakeven-r", 0);
			setVal("equity-cfg-max-holding-hours", 360);
			setVal("equity-cfg-max-concurrent", 8);
			setVal("equity-cfg-max-sector", 4);
			setVal("equity-cfg-max-symbol-margin", 0.22);
			setVal("equity-cfg-max-total-margin", 0.8);
			setVal("equity-cfg-weekend-guard", "block_new");
			setVal("equity-cfg-allow-overnight", false);
			setVal("equity-cfg-premarket-gate", "off");
			setVal("equity-cfg-resting-enabled", true);
			setVal("equity-cfg-resting-max-concurrent", 6);
			setVal("equity-cfg-resting-max-ttl", 45);
			setVal("equity-cfg-resting-max-distance", 3.0);
			syncSelectOptionLabels();
			toast(
				"已填入策略方案",
				isPlanB
					? t("已填入方案B三引擎参数（横截面动量+蓝筹IBS+BTC残差回归），请核对后点击“保存配置”生效")
					: t("已填入方案A纯美股双引擎参数（横截面动量+蓝筹IBS），请核对后点击“保存配置”生效"),
				"success",
			);
			return;
		}
	}

	function openEquityPolicy(observed = [],target=null) {
		const panel = el("global-symbol-filter-panel");
		if (!panel) return;
		panel.dataset.asset = "tokenized_equity_derivative";
		panel.pendingTarget=target;
		panel.pendingObservations = observed;
		window.TradingAuditUI.openConfigPanel("tab-account-risk", panel.id);
		window.scannerManager?.loadSymbolFilter(panel.dataset.asset);
	}

	function bindEvents() {
		el("equity-policy-open")?.addEventListener("click", () => openEquityPolicy());
		root.addEventListener("click", (event) => {
			const tabBtn = event.target.closest("[data-equity-tab-target]");
			if (tabBtn) {
				setTab(tabBtn.dataset.equityTabTarget);
				return;
			}
			const radarTabBtn = event.target.closest("[data-equity-radar-tab]");
			if (radarTabBtn) {
				state.radarTab = radarTabBtn.dataset.equityRadarTab || "matrix";
				renderRadar();
				return;
			}
			if (event.target.matches("[data-radar-select]")) return;
			if (event.target.id === "radar-migration") {
				openEquityPolicy();
				return;
			}
			if (event.target.id === "radar-add") {
				void addRadarDraft([...radarSelection]);
				return;
			}
			const radarAllowBtn = event.target.closest("[data-radar-allow-base]");
			if (radarAllowBtn) {
				event.stopPropagation();
				void addRadarDraft([radarAllowBtn.dataset.radarAllowBase]);
				return;
			}
			const auditChipBtn = event.target.closest("[data-equity-audit-status]");
			if (auditChipBtn) {
				state.auditStatusFilter = auditChipBtn.dataset.equityAuditStatus || "all";
				renderAuditWorkspace();
				return;
			}
			const auditRowBtn = event.target.closest("[data-equity-audit-cycle-id]");
			if (auditRowBtn) {
				state.selectedAuditCycleId = auditRowBtn.dataset.equityAuditCycleId;
				renderAuditWorkspace();
				return;
			}
			const perfModeBtn = event.target.closest("[data-equity-perf-mode]");
			if (perfModeBtn) {
				void loadPerformance(perfModeBtn.dataset.equityPerfMode || "all");
				return;
			}
			const stratPresetBtn = event.target.closest("[data-equity-strategy-preset]");
			if (stratPresetBtn) {
				handleStrategyPresetClick(stratPresetBtn.dataset.equityStrategyPreset);
				return;
			}
			const presetBtn = event.target.closest("[data-equity-preset-id]");
			if (presetBtn) {
				handlePresetClick(presetBtn.dataset.equityPresetId, presetBtn.dataset.equityPresetMode);
				return;
			}
			const manageBtn = event.target.closest("[data-equity-manage-id]");
			if (manageBtn) {
				event.stopPropagation();
				const pos = (state.status?.state?.positions || []).find((p) => p.positionId === manageBtn.dataset.equityManageId);
				if (pos && window.PositionOpsDrawer) {
					window.PositionOpsDrawer.openPosition({ ...pos, assetClass: "us_equity" }, "protection");
				}
				return;
			}
			const modRestBtn = event.target.closest("[data-equity-modify-resting-id]");
			if (modRestBtn) {
				event.stopPropagation();
				const ord = findEquityRestingOrder(modRestBtn.dataset.equityModifyRestingId, modRestBtn.dataset.equityModifyRestingSym);
				if (ord && ord.source !== "exchange_external_order" && window.PositionOpsDrawer) {
					window.PositionOpsDrawer.openModifyRestingOrder({ ...ord, source: "us_equity_resting", isEquity: true });
				}
				return;
			}
			const closeBtn = event.target.closest("[data-equity-close-id]");
			if (closeBtn) {
				void closePosition(closeBtn.dataset.equityCloseId, closeBtn.dataset.equityCloseSym);
				return;
			}
			const cancelRestBtn = event.target.closest("[data-equity-cancel-resting-id]");
			if (cancelRestBtn) {
				event.stopPropagation();
				void cancelRestingOrder(cancelRestBtn.dataset.equityCancelRestingId, cancelRestBtn.dataset.equityCancelRestingSym);
				return;
			}
			const focusRow = event.target.closest("[data-equity-focus-symbol]");
			if (focusRow && !event.target.closest("button")) {
				const sym = focusRow.dataset.equityFocusSymbol;
				if (sym) {
					state.selectedSymbol = sym;
					if (typeof window.monitor?.openTradeSymbol === "function") {
						window.monitor.openTradeSymbol(sym, { isEquity: true });
					}
				}
				return;
			}
		});

		const auditPane = el("ai-view-equity");
		auditPane?.addEventListener("click", (event) => {
			const auditChipBtn = event.target.closest("[data-equity-audit-status]");
			if (auditChipBtn) {
				state.auditStatusFilter = auditChipBtn.dataset.equityAuditStatus || "all";
				renderAuditWorkspace();
				return;
			}
			const auditRowBtn = event.target.closest("[data-equity-audit-cycle-id]");
			if (auditRowBtn) {
				state.selectedAuditCycleId = auditRowBtn.dataset.equityAuditCycleId;
				renderAuditWorkspace();
				return;
			}
		});

		el("equity-jump-portfolio")?.addEventListener("click", () => {
			if (typeof window.monitor?.openTradeSymbol === "function") {
				window.monitor.openTradeSymbol(state.selectedSymbol || "NVDAUSDT", { isEquity: true, filterAsset: "us_equity" });
			} else if (window.QuantUI?.AppNav?.go) {
				window.QuantUI.AppNav.go({ tab: "tab-portfolio" });
			}
		});
		el("equity-jump-audit")?.addEventListener("click", () => {
			window.AiDecisionWorkbench?.openEquityAudit?.();
		});
		el("equity-jump-analytics")?.addEventListener("click", () => {
			window.QuantAnalytics?.openUsEquity?.("all");
		});
		el("equity-kpi-positions")?.closest(".equity-kpi-card")?.addEventListener("click", () => {
			if (typeof window.monitor?.openTradeSymbol === "function") {
				window.monitor.openTradeSymbol(state.selectedSymbol || "NVDAUSDT", { isEquity: true, filterAsset: "us_equity" });
			}
		});

		el("dash-open-us-equity")?.addEventListener("click", () => jumpToUsEquityTab());
		el("dash-open-us-equity-decision")?.addEventListener("click", () => jumpToUsEquityTab());
		el("dash-equity-items")?.addEventListener("click", (event) => {
			const row = event.target.closest("[data-dash-equity-symbol]");
			if (row) jumpToUsEquityTab(row.dataset.dashEquitySymbol);
		});
		el("equity-cycles-prev")?.addEventListener("click", () => {
			if (state.cyclesPage > 1) void loadCyclesPage(state.cyclesPage - 1);
		});
		el("equity-cycles-next")?.addEventListener("click", () => {
			if (state.cyclesPage < state.cyclesTotalPages) void loadCyclesPage(state.cyclesPage + 1);
		});
		el("equity-audit-prev")?.addEventListener("click", () => {
			if (state.cyclesPage > 1) void loadCyclesPage(state.cyclesPage - 1);
		});
		el("equity-audit-next")?.addEventListener("click", () => {
			if (state.cyclesPage < state.cyclesTotalPages) void loadCyclesPage(state.cyclesPage + 1);
		});
		el("equity-open-audit-tab")?.addEventListener("click", () => setTab("audit"));
		el("equity-audit-refresh")?.addEventListener("click", () => void loadCyclesPage(state.cyclesPage));
		el("equity-audit-run")?.addEventListener("click", () => void runDecisionNow());
		el("equity-audit-search")?.addEventListener("input", (event) => {
			state.auditSearch = event.target.value || "";
			renderAuditWorkspace();
		});
		window.addEventListener("quant:equity-policy-saved", () => {
			radarResult = "";
			void loadRadar();
		});
		el("equity-radar-refresh")?.addEventListener("click", () => void loadRadar());
		el("equity-radar-search")?.addEventListener("input", (event) => {
			state.radarSearch = event.target.value || "";
			renderRadar();
		});
		el("equity-radar-watchlist-only")?.addEventListener("change", (event) => {
			state.radarWatchlistOnly = Boolean(event.target.checked);
			renderRadar();
		});
		el("equity-perf-refresh")?.addEventListener("click", () => void loadPerformance(state.perfMode));
		el("equity-manual-open-btn")?.addEventListener("click", () => {
			const sym = state.selectedSymbol || "NVDAUSDT";
			const existingPos = (state.status?.state?.positions || []).find((p) => p.symbol === sym);
			window.ManualOpenDrawer?.open?.({
				symbol: sym,
				isEquity: true,
				latestPrice: state.chartKit?.getLatestPrice?.() || state.orderbook?.lastPrice || 0,
				existingPosition: existingPos ? { ...existingPos, assetClass: "us_equity" } : null,
				chartHostKind: "equity",
			});
		});

		el("equity-refresh-all")?.addEventListener("click", () => void load({ force: true }));
		el("equity-jump-backtest")?.addEventListener("click", () => jumpToUsEquityBacktest());
		el("equity-market-reload")?.addEventListener("click", () => void loadMarketPanels());
		el("equity-decision-run")?.addEventListener("click", () => void runDecisionNow());
		el("equity-context-run")?.addEventListener("click", () => void runContextNow());
		window.addEventListener("quant:config-updated", () => {
			if (!state.configUnlocked) void load({ force: true });
		});
		el("equity-limit-prefill")?.addEventListener("click", () => prefillLimitFormFromMarket());
		el("equity-limit-submit")?.addEventListener("click", () => void placeManualRestingOrder());

		el("equity-config-save")?.addEventListener("click", () => void saveConfig());
		el("equity-config-lock-toggle")?.addEventListener("click", () => {
			state.configUnlocked = !state.configUnlocked;
			if (!state.configUnlocked) populateConfigForm();
			else applyConfigLockState();
		});

		el("equity-symbol-search")?.addEventListener("input", (event) => {
			state.searchQuery = event.target.value || "";
			renderCatalogControls();
		});

		el("equity-symbol-select")?.addEventListener("change", (event) => {
			state.selectedSymbol = event.target.value || "NVDAUSDT";
			renderChartLinkedOrders();
			void loadMarketPanels();
		});

		el("equity-timeframe-select")?.addEventListener("change", (event) => {
			state.timeframe = event.target.value || "15m";
			void loadMarketPanels();
		});

		const syncPlaceholder = () => {
			const searchEl = el("equity-symbol-search");
			if (searchEl) searchEl.placeholder = t("搜索 NVDA / TSLA");
			const radarSearchEl = el("equity-radar-search");
			if (radarSearchEl) radarSearchEl.placeholder = t("筛选标的或板块");
			const auditSearchEl = el("equity-audit-search");
			if (auditSearchEl) auditSearchEl.placeholder = t("搜索标的或理由");
			syncSelectOptionLabels();
		};
		syncPlaceholder();

		document.addEventListener("quant:locale", () => {
			syncPlaceholder();
			renderHeaderAndKpis();
			renderDashboardSummary();
			renderCatalogControls();
			renderChartOverlays();
			renderChartLinkedOrders();
			renderOrderbook();
			renderQuantSignalsAndPerf();
			renderRadar();
			renderCycles();
			renderAuditWorkspace();
			renderPerformance();
			renderLedger();
			renderContext();
			observationForm();
			renderWatchlistRecommendation();
			applyConfigLockState();
			window.QuantI18n?.apply?.(root);
			const labEl = el("us-equity-lab");
			if (labEl) window.QuantI18n?.apply?.(labEl);
		});
	}

	observationForm();
	bindEvents();
	applyConfigLockState();
	// Hydrate main dashboard US Equity summary panel on initial page load & keep fresh every 30s
	setTimeout(() => void fetchDashboardSummaryOnly(), 600);
	setInterval(() => {
		const dashActive = document.getElementById("tab-dashboard")?.classList.contains("active");
		if (dashActive) void fetchDashboardSummaryOnly();
	}, 30000);

	function normalizeBaseEquitySym(raw) {
		return String(raw || "").trim().toUpperCase().replace(/[_-]?USDT$/i, "");
	}

	function focusSymbol(symbol) {
		const base = normalizeBaseEquitySym(symbol);
		if (!base) return;
		const full = `${base}USDT`;
		state.selectedSymbol = full;
		const sel = el("equity-symbol-select");
		if (sel && Array.from(sel.options).some((o) => o.value === full)) {
			sel.value = full;
		}
		renderChartLinkedOrders();
		void loadMarketPanels();
	}

	function setPositionOpsPricePicker(callback, hoverCallback, options) {
		state.chartKit?.setPricePicker(callback, hoverCallback, options);
	}

	function setPositionOpsPickerMagnet(enabled) {
		state.chartKit?.setPricePickerMagnet?.(Boolean(enabled));
	}

	function setManualOpenOrderPlan(plan) {
		if (!state.chartKit) return;
		if (!plan || normalizeBaseEquitySym(plan.symbol) !== normalizeBaseEquitySym(state.selectedSymbol)) {
			state.chartKit.setOrderPlan(null);
			return;
		}
		state.chartKit.setOrderPlan(plan);
	}

	function getLatestChartPrice() {
		return state.chartKit?.getLatestPrice?.() || 0;
	}

	function getVisibleChartPriceRange() {
		return state.chartKit?.getVisiblePriceRange?.() || null;
	}

	function setPositionOpsPreviewLines(spec) {
		if (!state.chartKit) return;
		if (!spec || normalizeBaseEquitySym(spec.symbol) !== normalizeBaseEquitySym(state.selectedSymbol)) {
			state.chartKit.setPreviewLines(null);
			return;
		}
		state.chartKit.setPreviewLines({
			stopLoss: spec.stopLoss,
			takeProfit: spec.takeProfit,
			limitPrice: spec.limitPrice,
			limitLabel: spec.limitLabel,
			activeTarget: spec.activeTarget,
		});
	}

	window.UsEquityPerp = {
		load,
		syncDashboardCounts,
		loadAuditView,
		refresh: (opts = {}) => load({ force: true, ...opts }),
		setTab,
		focusSymbol,
		resizeChart,
		syncBacktestPanel,
		jumpToBacktest: jumpToUsEquityBacktest,
		setPositionOpsPricePicker,
		setPositionOpsPickerMagnet,
		setPositionOpsPreviewLines,
		setManualOpenOrderPlan,
		getLatestChartPrice,
		getVisibleChartPriceRange,
		getState: () => state,
	};
})();
