/**
 * quant.ai - 市场扫描器前端控制
 */

class ScannerManager {
	constructor() {
		this.statusUpdateInterval = null;
		this.filtersUpdateInterval = null;
		this.authToken = null;
		this.signalFilters = { symbol: '', minGrade: 'B', showCandidates: true };
		this.attributionFilters = { symbol: '', route: '' };
		this.attributionPage = 1;
		this.attributionPageSize = 100;
		this.autoScroll = true;
		this.collapseDuplicates = true; // 优化：默认开启折叠重复信号
		this.positionCycleCandidateCollapsed = true;
		this.forwardCalibrationCollapsed = true;
		this.executionFunnelCollapsed = true;
		this.attributionCollapsed = true;
		this.executionFunnelFilters = {
			symbol: '',
			route: '',
			reasonCode: '',
			hours: 24,
		};
		this.forwardValidationBuckets = [];
		this.forwardValidationFilters = {
			symbol: '',
			regime: '',
			confidence: '',
			pageSize: 8,
			mergeSymbol: true,
		};
		this.forwardValidationPage = 1;
		this.filterNameMap = {};
		this.defaultFilterNameMap = {
			macd_cross: 'MACD交叉检测',
			bollinger_squeeze_breakout: '波动率突破（布林挤压）',
			orderbook_imbalance: '订单簿失衡',
			divergence: '价格与指标背离',
			candle_pattern: 'K线形态反转',
			volume_ratio: '量比异常',
			breakout: '高爆发检测',
			momentum_surge: '大动能检测',
			ma_alignment: '均线排列一致性',
			open_interest_anomaly: '持仓量异动',
			rsi_extreme: 'RSI极值检测',
			trend_channel: '趋势通道识别',
		};
		this._filters = [];
		this._activeFilterId = null;
		// 中文注释：符号过滤器“已发现币种”视图状态（默认显示部分，支持筛选与展开）
		this.discoveredShowAll = false; // 中文注释：是否显示全部
		this.discoveredFilterQuery = ''; // 中文注释：筛选关键字（大写匹配）
		this.discoveredDefaultCount = 50; // 中文注释：默认显示的数量上限
		this._symbolFilterConfig = null; // 中文注释：缓存最近一次加载的符号过滤配置，用于本地重渲染
		this._scannerConfigLoadPromise = null;

		this._symbolFilterLoaded = false;
		this._agentAdminLoaded = false;
		this._liveActive = false;
		this._statusLoading = false;
		this._forwardCalibrationLoading = false;
		this._forwardCalibrationLastLoad = 0;
		this._symbolRegimeValidationLoading = false;
		this._symbolRegimeValidationLastLoad = 0;
		this._forwardCalibrationHitRateText = '--';
		this._lastStatusLoadAt = 0;
		this._lastFiltersLoadAt = 0;
		this._lastPositionCandidatesLoadAt = 0;
		this._lastExecutionFunnelLoadAt = 0;
		this._positionCandidatesLoading = false;
		this._executionFunnelLoading = false;
		this._scalpOptimizationLoading = false;
		this._lastScalpOptimizationLoadAt = 0;
		this.scannerConfigSaveScopes = new Map();
		this._scannerConfigDirtyBound = false;
		this.scannerConfigScopeDefinitions = {
			'scanner-admission': {
				label: '准入配置',
				buttonId: 'scanner-admission-save',
				ids: [
					'scanner-min-grade', 'scanner-bridge-min-grade', 'scanner-llm-min-grade',
					'scanner-llm-max-per-minute', 'scanner-llm-high-value-only',
					'scanner-position-cycle-llm-min-grade', 'scanner-position-cycle-llm-min-score',
					'scanner-position-cycle-llm-max-per-hour',
					'scanner-llm-min-forward-win', 'scanner-llm-min-rr',
					'scanner-llm-max-uncertainty', 'scanner-llm-require-forward-pass',
					'scanner-llm-opportunity-review-enabled', 'scanner-llm-opportunity-score-min',
					'scanner-pre-llm-open-gate-enabled', 'scanner-pre-llm-gate-leverage',
					'scanner-pre-llm-gate-amount', 'scanner-reflection-gate-enabled',
					'scanner-reflection-min-accuracy', 'scanner-reflection-min-samples',
					'scanner-reflection-action',
				],
			},
			'scanner-direct-open': {
				label: '直开 / 短周期 / 量化配置',
				buttonId: 'scanner-direct-open-save',
				prefixes: ['direct-open-', 'scalp-', 'short-cycle-'],
			},
			'scanner-auto': {
				label: '扫描端AI配置',
				buttonId: 'scanner-auto-save',
				prefixes: ['scanner-auto-'],
			},
			'scanner-runtime': {
				label: '扫描器运行参数',
				buttonId: 'scanner-runtime-save',
				ids: [
					'scanner-rest-enabled', 'scanner-ws-enabled', 'scanner-rest-interval',
					'scanner-process-interval', 'scanner-signal-cooldown',
					'scanner-alert-limit-enabled', 'scanner-alert-limit-scope',
					'scanner-alert-limit-window', 'scanner-alert-max-per-scope',
					'cache-funding-ttl', 'cache-oi-ttl',
				],
			},
			'scanner-anti-chase': {
				label: '反追价配置',
				buttonId: 'scanner-anti-chase-save',
				ids: [
					'price-spike-percent', 'volume-spike-multiplier', 'anti-chase-mode',
					'anti-chase-ema-deviation-pct', 'anti-chase-consecutive-move-pct',
				],
			},
			'scanner-tiered': {
				label: '分层扫描配置',
				buttonId: 'scanner-tiered-save',
				prefixes: ['tiered-'],
			},
			'scanner-aggregator': {
				label: '聚合器配置',
				buttonId: 'scanner-aggregator-save',
				prefixes: ['agg-', 'forward-'],
				dataAttributes: ['forwardRegime', 'thresholdKey'],
			},
			'scanner-dedup': {
				label: '去重器配置',
				buttonId: 'scanner-dedup-save',
				prefixes: ['dedup-'],
			},
		};
	}

	/**
	 * 初始化
	 */
	init() {
		// 绑定按钮事件
		this.bindScannerConfigDirtyTracking();
		const updateScalpBootstrapControls = () => this.updateScalpBootstrapControls();
		for (const id of [
			'scalp-quant-enabled',
			'scalp-quant-execution-mode',
			'scalp-quant-aggressive-direct-enabled',
			'scalp-paper-validation-enabled',
			'scalp-testnet-validation-enabled',
		]) {
			document.getElementById(id)?.addEventListener('change', updateScalpBootstrapControls);
		}
		this.updateScalpBootstrapControls();
		this.bindModeControls();

		// 初始化阶段只绑定事件；信号流和重数据由当前可见页签按需启动。
		this.bindRuntimeParamHandlers();

		// 绑定符号过滤保存按钮
		const symbolFilterSaveBtn = document.getElementById('scanner-symbol-filter-save');
		if (symbolFilterSaveBtn) {
			symbolFilterSaveBtn.addEventListener('click', () => this.saveSymbolFilter());
		}

		// 绑定市场扫描器内跳转至全局币种名单按钮
		const openGlobalSymbolsBtn = document.getElementById('scanner-open-global-symbols-btn');
		if (openGlobalSymbolsBtn) {
			openGlobalSymbolsBtn.addEventListener('click', () => {
				if (window.TradingAuditUI?.openConfigPanel) {
					window.TradingAuditUI.openConfigPanel('tab-account-risk', 'global-symbol-filter-panel');
					return;
				}
				document.querySelector('#tab-config .tab-btn[data-tab="tab-account-risk"]')?.click();
				const panel = document.getElementById('global-symbol-filter-panel');
				if (panel) {
					panel.open = true;
					panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
				}
			});
		}

		// 绑定去重器保存按钮
		const dedupSave = document.getElementById('scanner-dedup-save');
		if (dedupSave) {
			dedupSave.addEventListener('click', () => this.saveDeduplicatorConfig());
		}

		// 绑定准入设置保存按钮
		const admissionSave = document.getElementById('scanner-admission-save');
		if (admissionSave) {
			admissionSave.addEventListener('click', () => this.saveScannerAdmissionConfig());
		}

		document.getElementById('agent-admin-refresh')?.addEventListener('click', () => this.loadAgentAdmin());
		document.getElementById('agent-token-create')?.addEventListener('click', () => this.createAgentToken());
		document.getElementById('agent-token-filter-apply')?.addEventListener('click', () => this.loadAgentAdmin());
		document.getElementById('agent-token-filter-reset')?.addEventListener('click', () => this.resetAgentTokenFilters());
		['agent-token-filter-status', 'agent-token-filter-scope', 'agent-token-filter-paper', 'agent-token-filter-limit'].forEach((id) => {
			document.getElementById(id)?.addEventListener('change', () => this.loadAgentAdmin());
		});
		document.getElementById('agent-token-filter-keyword')?.addEventListener('keydown', (event) => {
			if (event.key === 'Enter') this.loadAgentAdmin();
		});
		document.addEventListener('click', (event) => {
			const btn = event.target?.closest?.('[data-agent-job-cancel]');
			if (btn) {
				this.cancelAgentJob(btn.getAttribute('data-agent-job-cancel') || '');
				return;
			}
			const retryBtn = event.target?.closest?.('[data-agent-job-retry]');
			if (retryBtn) this.retryAgentJob(retryBtn.getAttribute('data-agent-job-retry') || '');
		});
		document.getElementById('agent-job-filter-apply')?.addEventListener('click', () => this.loadAgentAdmin());
		document.getElementById('agent-job-filter-reset')?.addEventListener('click', () => this.resetAgentJobFilters());
		['agent-job-filter-status', 'agent-job-filter-limit'].forEach((id) => {
			document.getElementById(id)?.addEventListener('change', () => this.loadAgentAdmin());
		});
		['agent-job-filter-kind', 'agent-job-filter-token'].forEach((id) => {
			document.getElementById(id)?.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') this.loadAgentAdmin();
			});
		});
		document.getElementById('agent-audit-filter-apply')?.addEventListener('click', () => this.loadAgentAdmin());
		document.getElementById('agent-audit-filter-reset')?.addEventListener('click', () => this.resetAgentAuditFilters());
		['agent-audit-filter-scope', 'agent-audit-filter-status', 'agent-audit-filter-limit'].forEach((id) => {
			document.getElementById(id)?.addEventListener('change', () => this.loadAgentAdmin());
		});
		['agent-audit-filter-token', 'agent-audit-filter-route'].forEach((id) => {
			document.getElementById(id)?.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') this.loadAgentAdmin();
			});
		});
		const runtimeSave = document.getElementById('scanner-runtime-save');
		if (runtimeSave) {
			runtimeSave.addEventListener('click', () => this.saveScannerRuntimeParams());
		}
		const antiChaseSave = document.getElementById('scanner-anti-chase-save');
		if (antiChaseSave) {
			antiChaseSave.addEventListener('click', () => this.saveAntiChaseParams());
		}
		// 中文注释：绑定聚合器配置保存按钮
		const aggregatorSave = document.getElementById('scanner-aggregator-save');
		if (aggregatorSave) {
			aggregatorSave.addEventListener('click', () => this.saveAggregatorConfig());
		}

		// 绑定直接开仓配置保存按钮
		document.addEventListener('click', (event) => {
			const btn = event.target?.closest?.('[data-action="apply-regime-recommendation"]');
			if (!btn) return;
			const regime = btn.getAttribute('data-regime');
			const encoded = btn.getAttribute('data-recommendation') || '';
			try {
				const recommendation = JSON.parse(decodeURIComponent(encoded));
				this.applyForwardRegimeRecommendation(regime, recommendation);
			} catch (e) {
				this.showToast('ERROR', '应用行情状态建议失败', 'error');
			}
		});

		const directOpenSave = document.getElementById('scanner-direct-open-save');
		if (directOpenSave) {
			directOpenSave.addEventListener('click', () => this.saveDirectOpenConfig());
		}
		document.getElementById('scalp-quant-optimization-refresh')?.addEventListener('click', () => this.loadScalpQuantOptimizationProposals({ force: true, interactive: true }));
		document.getElementById('scalp-quant-optimization-generate')?.addEventListener('click', () => this.generateScalpQuantOptimizationProposal());
		document.addEventListener('click', (event) => {
			const applyBtn = event.target?.closest?.('[data-scalp-optimization-apply]');
			if (applyBtn) {
				this.applyScalpQuantOptimizationProposal(applyBtn.getAttribute('data-scalp-optimization-apply') || '');
				return;
			}
			const rejectBtn = event.target?.closest?.('[data-scalp-optimization-reject]');
			if (rejectBtn) this.rejectScalpQuantOptimizationProposal(rejectBtn.getAttribute('data-scalp-optimization-reject') || '');
		});
		const autoSave = document.getElementById('scanner-auto-save');
		if (autoSave) {
			autoSave.addEventListener('click', () => this.saveScannerAutoConfig());
		}

		// 绑定分层扫描配置保存按钮
		const tieredSave = document.getElementById('scanner-tiered-save');
		if (tieredSave) {
			tieredSave.addEventListener('click', () => this.saveTieredScanConfig());
		}

		// 绑定信号清理操作入口
		const cleanPrev = document.getElementById('sig-clean-preview');
		const cleanExec = document.getElementById('sig-clean-execute');
		if (cleanPrev) cleanPrev.addEventListener('click', () => this.cleanupSignals(true));
		if (cleanExec) cleanExec.addEventListener('click', () => this.cleanupSignals(false));
		document.getElementById('scanner-execution-funnel-refresh')?.addEventListener('click', () => this.loadExecutionFunnel({ force: true }));
		document.getElementById('scanner-attribution-refresh')?.addEventListener('click', () => this.loadSignalAttribution());
		const funnelSymbol = document.getElementById('scanner-funnel-symbol-filter');
		const funnelRoute = document.getElementById('scanner-funnel-route-filter');
		const funnelReason = document.getElementById('scanner-funnel-reason-filter');
		const funnelHours = document.getElementById('scanner-funnel-hours');
		const deb = (fn, ms = 280) => {
			if (window.QuantUI?.debounce) return window.QuantUI.debounce(fn, ms);
			let t = null;
			return (...a) => {
				if (t) clearTimeout(t);
				t = setTimeout(() => { t = null; fn(...a); }, ms);
			};
		};
		if (funnelSymbol)
			funnelSymbol.addEventListener('input', deb(() => {
				this.executionFunnelFilters.symbol = funnelSymbol.value.trim().toUpperCase();
				this.loadExecutionFunnel();
			}, 300));
		if (funnelRoute)
			funnelRoute.addEventListener('change', () => {
				this.executionFunnelFilters.route = funnelRoute.value;
				this.loadExecutionFunnel();
			});
		if (funnelReason)
			funnelReason.addEventListener('input', deb(() => {
				this.executionFunnelFilters.reasonCode = funnelReason.value.trim();
				this.loadExecutionFunnel();
			}, 300));
		if (funnelHours)
			funnelHours.addEventListener('change', () => {
				this.executionFunnelFilters.hours = Number.parseInt(funnelHours.value || '24', 10) || 24;
				this.loadExecutionFunnel({ force: true });
			});
		const attributionSymbol = document.getElementById('scanner-attribution-symbol-filter');
		const attributionRoute = document.getElementById('scanner-attribution-route-filter');
		const attributionPrev = document.getElementById('scanner-attribution-prev');
		const attributionNext = document.getElementById('scanner-attribution-next');
		if (attributionSymbol)
			attributionSymbol.addEventListener('input', deb(() => {
				this.attributionFilters.symbol = attributionSymbol.value.trim().toUpperCase();
				this.attributionPage = 1;
				this.loadSignalAttribution();
			}, 300));
		if (attributionRoute)
			attributionRoute.addEventListener('change', () => {
				this.attributionFilters.route = attributionRoute.value;
				this.attributionPage = 1;
				this.loadSignalAttribution();
			});
		if (attributionPrev)
			attributionPrev.addEventListener('click', () => {
				if (this.attributionPage <= 1) return;
				this.attributionPage -= 1;
				this.loadSignalAttribution();
			});
		if (attributionNext)
			attributionNext.addEventListener('click', () => {
				this.attributionPage += 1;
				this.loadSignalAttribution();
			});

		// 绑定信号筛选控件
		const sym = document.getElementById('scan-symbol');
		const grade = document.getElementById('scan-min-grade');
		const showCand = document.getElementById('scan-show-candidates');
		const autoScroll = document.getElementById('scan-auto-scroll');
		const collapseDup = document.getElementById('scan-collapse-duplicates');
		const clearBtn = document.getElementById('scan-clear');
		document.getElementById('scanner-history-retry')?.addEventListener('click', () => this.loadSignals());
		const positionCycleToggle = document.getElementById('position-cycle-candidate-toggle');
		const forwardToggle = document.getElementById('forward-calibration-toggle');
		const forwardSymbolFilter = document.getElementById('forward-validation-symbol-filter');
		const forwardRegimeFilter = document.getElementById('forward-validation-regime-filter');
		const forwardConfidenceFilter = document.getElementById('forward-validation-confidence-filter');
		const forwardPageSize = document.getElementById('forward-validation-page-size');
		const forwardReset = document.getElementById('forward-validation-reset');
		const forwardPrev = document.getElementById('forward-validation-prev');
		const forwardNext = document.getElementById('forward-validation-next');
		const forwardMergeSymbol = document.getElementById('forward-validation-merge-symbol');
		if (sym)
			sym.addEventListener('input', deb(() => {
				this.signalFilters.symbol = sym.value.trim().toUpperCase();
				this.refreshSignalView();
			}, 320));
		const pauseStreamBtn = document.getElementById('scan-pause-stream');
		if (pauseStreamBtn) {
			pauseStreamBtn.addEventListener('click', () => {
				this.streamPaused = !this.streamPaused;
				pauseStreamBtn.setAttribute('aria-pressed', String(this.streamPaused));
				pauseStreamBtn.classList.toggle('ops-btn-warning', this.streamPaused);
				if (this.streamPaused) {
					this._pausedStreamCount = 0;
					pauseStreamBtn.textContent = '继续推送';
				} else {
					const backlog = this._pausedStreamCount || 0;
					this._pausedStreamCount = 0;
					pauseStreamBtn.textContent = '暂停推送';
					if (backlog > 0) this.loadSignals();
				}
			});
		}
		document.getElementById('scanner-signals-container')?.addEventListener('click', (event) => {
			const klineBtn = event.target?.closest?.('[data-action="signal-view-kline"]');
			if (klineBtn) {
				window.QuantUI?.AppNav?.go({ tab: 'tab-portfolio', symbol: klineBtn.dataset.symbol || '', focus: 'trade-kline-chart' });
				return;
			}
			const aiBtn = event.target?.closest?.('[data-action="signal-view-ai"]');
			if (aiBtn) {
				window.QuantUI?.AppNav?.go({ tab: 'tab-ai-logs', symbol: aiBtn.dataset.symbol || '' });
			}
		});
		// 中文注释：恢复本地选择的等级过滤（仅前端展示用）
		try {
			const savedMin = localStorage.getItem('scanner:minGrade');
			if (savedMin && grade) {
				grade.value = savedMin;
				this.signalFilters.minGrade = savedMin;
			}
		} catch {}
		if (grade)
			grade.addEventListener('change', () => {
				this.signalFilters.minGrade = grade.value;
				try {
					localStorage.setItem('scanner:minGrade', grade.value);
				} catch {}
				this.refreshSignalView();
			});
		if (showCand) {
			this.signalFilters.showCandidates = showCand.checked;
			showCand.addEventListener('change', () => {
				this.signalFilters.showCandidates = showCand.checked;
				this.refreshSignalView();
			});
		}
		if (autoScroll)
			autoScroll.addEventListener('change', () => {
				this.autoScroll = autoScroll.checked;
			});
		if (collapseDup)
			collapseDup.addEventListener('change', () => {
				this.collapseDuplicates = collapseDup.checked;
				this.refreshSignalView();
			});
		if (clearBtn)
			clearBtn.addEventListener('click', () => {
				this._signalRead?.controller.abort();
				this._signalRead = null;
				const container = document.getElementById('scanner-signals-container');
				if (container) container.innerHTML = '<div class="mono text-dim" style="text-align: center; padding: 20px;">暂无信号</div>';
			});
		if (positionCycleToggle) positionCycleToggle.addEventListener('click', () => this.togglePositionCycleCandidatePanel());
		if (forwardToggle) forwardToggle.addEventListener('click', () => this.toggleForwardCalibrationPanel());
		document.getElementById('scanner-execution-funnel-toggle')?.addEventListener('click', () => this.toggleExecutionFunnelPanel());
		document.getElementById('scanner-attribution-toggle')?.addEventListener('click', () => this.toggleAttributionPanel());
		this.applyPositionCycleCandidateCollapsedState();
		this.applyForwardCalibrationCollapsedState();
		this.applyExecutionFunnelCollapsedState();
		this.applyAttributionCollapsedState();
		if (forwardSymbolFilter)
			forwardSymbolFilter.addEventListener('input', () => {
				this.forwardValidationFilters.symbol = forwardSymbolFilter.value.trim().toUpperCase();
				this.forwardValidationPage = 1;
				this.renderSymbolRegimeValidation();
			});
		if (forwardRegimeFilter)
			forwardRegimeFilter.addEventListener('change', () => {
				this.forwardValidationFilters.regime = forwardRegimeFilter.value;
				this.forwardValidationPage = 1;
				this.renderSymbolRegimeValidation();
			});
		if (forwardConfidenceFilter)
			forwardConfidenceFilter.addEventListener('change', () => {
				this.forwardValidationFilters.confidence = forwardConfidenceFilter.value;
				this.forwardValidationPage = 1;
				this.renderSymbolRegimeValidation();
			});
		if (forwardPageSize)
			forwardPageSize.addEventListener('change', () => {
				this.forwardValidationFilters.pageSize = Number.parseInt(forwardPageSize.value || '8', 10) || 8;
				this.forwardValidationPage = 1;
				this.renderSymbolRegimeValidation();
			});
		if (forwardMergeSymbol)
			forwardMergeSymbol.addEventListener('change', () => {
				this.forwardValidationFilters.mergeSymbol = forwardMergeSymbol.checked;
				this.forwardValidationPage = 1;
				this.renderSymbolRegimeValidation();
			});
		if (forwardReset)
			forwardReset.addEventListener('click', () => {
				this.forwardValidationFilters = {
					symbol: '',
					regime: '',
					confidence: '',
					pageSize: 8,
					mergeSymbol: true,
				};
				this.forwardValidationPage = 1;
				if (forwardSymbolFilter) forwardSymbolFilter.value = '';
				if (forwardRegimeFilter) forwardRegimeFilter.value = '';
				if (forwardConfidenceFilter) forwardConfidenceFilter.value = '';
				if (forwardPageSize) forwardPageSize.value = '8';
				if (forwardMergeSymbol) forwardMergeSymbol.checked = true;
				this.renderSymbolRegimeValidation();
			});
		if (forwardPrev)
			forwardPrev.addEventListener('click', () => {
				this.forwardValidationPage = Math.max(1, this.forwardValidationPage - 1);
				this.renderSymbolRegimeValidation();
			});
		if (forwardNext)
			forwardNext.addEventListener('click', () => {
				this.forwardValidationPage += 1;
				this.renderSymbolRegimeValidation();
			});

		// 中文注释：绑定“过滤器批量预设”快捷选择栏事件
		try {
			const presetSelect = document.getElementById('filter-preset-select');
			const presetPreviewBtn = document.getElementById('filter-preset-preview');
			const presetApplyBtn = document.getElementById('filter-preset-apply');
			if (presetPreviewBtn) {
				presetPreviewBtn.addEventListener('click', async () => {
					// 中文注释：预览前确保已加载最新过滤器列表
					await this.loadFilters();
					const key = String(presetSelect?.value || 'conservative');
					this.openPresetPreviewModal(key);
				});
			}
			if (presetApplyBtn) {
				presetApplyBtn.addEventListener('click', async () => {
					// 中文注释：直接弹出预览确认，用户在弹窗中确认“仅应用已启用过滤器”等选项
					await this.loadFilters();
					const key = String(presetSelect?.value || 'conservative');
					this.openPresetPreviewModal(key, true);
				});
			}
		} catch (e) {
			console.warn('绑定批量预设事件失败:', e);
		}
	}

	/**
	 * 设置认证令牌
	 */
	async loadSignalOverviewLegacyDisabled() {
		const statusTask = this.updateStatus();
		const quickRelease = new Promise((resolve) => setTimeout(resolve, 700));
		Promise.allSettled([
			statusTask,
			this.loadFilters(),
			this.loadSignals(),
			this.loadExecutionFunnel(),
			this.loadSignalAttribution(),
			this.loadSignalOutcomes(),
			this.loadPositionCycleCandidates(),
		]).catch((error) => console.warn('扫描页辅助数据加载失败:', error));
		this.setLiveActive(true);
		await Promise.race([statusTask.catch(() => undefined), quickRelease]);
	}

	async loadSignalOverview() {
		const statusTask = this.updateStatus();
		const quickRelease = new Promise((resolve) => setTimeout(resolve, 700));
		const stagger = (delayMs, task) => {
			setTimeout(() => {
				if (!this._liveActive || document.visibilityState === 'hidden') return;
				Promise.resolve()
					.then(task)
					.catch((error) => console.warn('扫描页辅助数据加载失败:', error));
			}, delayMs);
		};
		void this.loadSignals();
		stagger(400, () => this.loadFilters({ silent: true }));
		stagger(650, () => this.loadPositionCycleCandidates({ silent: true }));
		stagger(900, () => this.loadSignalAttribution());
		stagger(1150, () => !this.forwardCalibrationCollapsed && this.loadSignalOutcomes());
		stagger(1400, () => this.loadExecutionFunnel({ silent: true }));
		this.setLiveActive(true);
		await Promise.race([statusTask.catch(() => undefined), quickRelease]);
	}

	async loadSignalOutcomes() {
		try {
			const res = await fetch('/api/scanner/forward-evaluations?pageSize=50');
			const data = await res.json();
			if (!data.success) return;
			const rows = data.evaluations || [];
			const tbody = document.getElementById('scanner-outcome-body');
			if (!tbody) return;
			const deduped = new Map();
			rows
				.filter((item) => item.outcome)
				.forEach((item) => {
					const key = item.id || JSON.stringify([item.symbol, item.timestamp, item.decision, item.candidate?.marketData?.priceSource]);
					const existing = deduped.get(key);
					if (!existing || Number(item.timestamp || 0) > Number(existing.timestamp || 0)) deduped.set(key, item);
				});
			const withOutcome = Array.from(deduped.values()).sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
			const summary = document.getElementById('scanner-outcome-summary');
			if (summary) summary.textContent = `最近 ${withOutcome.length} 条，已结算 ${withOutcome.filter(item => item.outcome?.status === 'resolved').length} 条`;
			tbody.innerHTML = withOutcome.length
				? withOutcome
						.slice(0, 30)
						.map((item) => {
							const outcome = item.outcome || {};
							const success = outcome.success === true;
							const status = outcome.status || '-';
							const formatMetric = value => value !== null && value !== undefined && Number.isFinite(Number(value)) ? Number(value).toFixed(3) : '—';
							const reason = outcome.evidence?.reason || '';
							return `
          <tr>
            <td>${this.escapeHtml(this.formatTime(item.timestamp))}</td>
            <td>${this.escapeHtml(item.symbol || '-')}</td>
            <td>${this.escapeHtml(item.decision || '-')}</td>
            <td>${formatMetric(outcome.returnPct)}</td>
            <td>${formatMetric(outcome.mfePct)}</td>
            <td>${formatMetric(outcome.maePct)}</td>
            <td title="${this.escapeHtml(reason)}">${success ? '方向命中' : this.escapeHtml(status)}${reason ? `：${this.escapeHtml(reason)}` : ''}</td>
          </tr>
        `;
						})
						.join('')
				: '<tr><td colspan="7" style="text-align:center;">暂无前瞻样本明细</td></tr>';
		} catch (e) {
			console.error('加载前瞻样本明细失败:', e);
		}
	}

	async loadSignalAttribution() {
		try {
			const query = new URLSearchParams();
			const limit = Number(this.attributionPageSize || 100);
			const page = Math.max(1, Number(this.attributionPage || 1));
			query.set('limit', String(limit));
			query.set('offset', String((page - 1) * limit));
			if (this.attributionFilters.symbol) query.set('symbol', this.attributionFilters.symbol);
			if (this.attributionFilters.route) query.set('route', this.attributionFilters.route);
			const res = await fetch(`/api/scanner/signal-attribution?${query.toString()}`);
			const data = await res.json();
			if (!data.success) return;
			const attribution = data.attribution || {};
			const stats = attribution.stats || {};
			const recent = attribution.recent || [];
			const total = Number(attribution.total || recent.length || 0);
			const totalPages = Math.max(1, Math.ceil(total / limit));
			if (this.attributionPage > totalPages) {
				this.attributionPage = totalPages;
				return this.loadSignalAttribution();
			}
			const symbolFilter = (this.attributionFilters.symbol || '').replace(/[_-]?USDT$/, '');
			const routeFilter = this.attributionFilters.route || '';
			const filteredRecent = recent.filter((item) => {
				const symbol = String(item.symbol || '')
					.toUpperCase()
					.replace(/[_-]?USDT$/, '');
				if (symbolFilter && symbol !== symbolFilter) return false;
				if (routeFilter && item.route !== routeFilter) return false;
				return true;
			});
			const statsEl = document.getElementById('scanner-attribution-stats');
			if (statsEl) {
				const entries = Object.entries(stats)
					.sort((a, b) => Number(b[1]) - Number(a[1]))
					.slice(0, 8);
				const labels = attribution.statsLabels || {};
				statsEl.innerHTML = entries.length
					? entries
							.map(
								([key, count]) => `
          <div class="stat-row"><span class="stat-label" title="${this.escapeHtml(key)}">${this.escapeHtml(labels[key] || key)}</span><span class="stat-val">${count}</span></div>
        `,
							)
							.join('')
					: '<div class="stat-row"><span class="stat-label">归因状态</span><span class="stat-val">暂无数据</span></div>';
			}
			const summary = document.getElementById('scanner-attribution-summary');
			if (summary) summary.textContent = `第 ${this.attributionPage}/${totalPages} 页 / 当前 ${filteredRecent.length} 条 / 总计 ${total} 条`;
			const pageInfo = document.getElementById('scanner-attribution-page-info');
			if (pageInfo) pageInfo.textContent = `第 ${this.attributionPage} / ${totalPages} 页，共 ${total} 条`;
			const prev = document.getElementById('scanner-attribution-prev');
			const next = document.getElementById('scanner-attribution-next');
			if (prev) prev.disabled = this.attributionPage <= 1;
			if (next) next.disabled = this.attributionPage >= totalPages;
			const tbody = document.getElementById('scanner-attribution-body');
			if (tbody) {
				tbody.innerHTML = filteredRecent.length
					? filteredRecent
							.map(
								(item) => `
          <tr>
            <td>${this.escapeHtml(this.formatTime(item.timestamp))}</td>
            <td>${this.escapeHtml(item.symbol || '-')}</td>
            <td>${this.escapeHtml(item.grade || '-')}</td>
            <td title="${this.escapeHtml(item.route || '-')}">${this.escapeHtml(item.routeLabel || item.route || '-')}</td>
            <td title="${this.escapeHtml([item.reasonCode, item.reason].filter(Boolean).join('：'))}">${this.escapeHtml(item.reasonLabel || item.reasonCode || item.reason || '-')}</td>
          </tr>
        `,
							)
							.join('')
					: '<tr><td colspan="5" style="text-align:center;">暂无归因记录</td></tr>';
			}
		} catch (e) {
			console.error('加载信号归因失败:', e);
		}
	}

	setLiveActive(active) {
		const nextActive = !!active && document.visibilityState !== 'hidden';
		if (nextActive === this._liveActive) return;
		this._liveActive = nextActive;
		if (nextActive) {
			this.startLiveUpdates();
			return;
		}
		this.stopLiveUpdates();
	}

	startLiveUpdates() {
		if (!this.statusUpdateInterval) {
			this.statusUpdateInterval = setInterval(() => this.updateStatus(), 8000);
		}
		if (!this.filtersUpdateInterval) {
			this.filtersUpdateInterval = setInterval(() => this.loadFilters({ silent: true }), 60000);
		}
		this.subscribeSignalStream();
	}

	stopLiveUpdates() {
		this._signalRead?.controller.abort();
		this._signalRead = null;
		if (this.statusUpdateInterval) {
			clearInterval(this.statusUpdateInterval);
			this.statusUpdateInterval = null;
		}
		if (this.filtersUpdateInterval) {
			clearInterval(this.filtersUpdateInterval);
			this.filtersUpdateInterval = null;
		}
		if (this.signalStream) {
			try {
				this.signalStream.close();
			} catch {}
			this.signalStream = null;
		}
	}

	matchesScannerConfigScope(target, definition) {
		if (!target?.matches?.('input, select, textarea')) return false;
		const id = String(target.id || '');
		if (definition.ids?.includes(id)) return true;
		if (definition.prefixes?.some((prefix) => id.startsWith(prefix))) return true;
		if (definition.dataAttributes?.some((name) => target.dataset?.[name] !== undefined)) return true;
		return false;
	}

	bindScannerConfigDirtyTracking() {
		if (this._scannerConfigDirtyBound) return;
		for (const [scopeId, definition] of Object.entries(this.scannerConfigScopeDefinitions)) {
			this.scannerConfigSaveScopes.set(scopeId, {
				label: definition.label,
				dirty: false,
			});
			this.setScannerConfigSaveStatus(scopeId, 'clean', '已加载');
		}
		const markDirty = (event) => {
			for (const [scopeId, definition] of Object.entries(this.scannerConfigScopeDefinitions)) {
				if (!this.matchesScannerConfigScope(event.target, definition)) continue;
				this.markScannerConfigScopeDirty(scopeId);
				break;
			}
		};
		document.addEventListener('input', markDirty, true);
		document.addEventListener('change', markDirty, true);
		this._scannerConfigDirtyBound = true;
	}

	setScannerConfigSaveStatus(scopeId, state, text) {
		const status = document.querySelector(`[data-scanner-config-status-for="${scopeId}"]`);
		if (!status) return;
		status.classList.remove('is-dirty', 'is-saving', 'is-saved', 'is-error');
		if (state && state !== 'clean') status.classList.add(`is-${state}`);
		status.textContent = text;
	}

	markScannerConfigScopeDirty(scopeId) {
		const definition = this.scannerConfigScopeDefinitions[scopeId] || {};
		const state = this.scannerConfigSaveScopes.get(scopeId) || { label: definition.label || '配置', dirty: false };
		state.dirty = true;
		this.scannerConfigSaveScopes.set(scopeId, state);
		this.setScannerConfigSaveStatus(scopeId, 'dirty', '有未保存修改');
	}

	markScannerConfigScopeClean(scopeId, text = '已保存并生效') {
		const definition = this.scannerConfigScopeDefinitions[scopeId] || {};
		const state = this.scannerConfigSaveScopes.get(scopeId) || { label: definition.label || '配置', dirty: false };
		state.dirty = false;
		this.scannerConfigSaveScopes.set(scopeId, state);
		this.setScannerConfigSaveStatus(scopeId, text === '已加载' ? 'clean' : 'saved', text);
	}

	beginScannerConfigSave(scopeId, overlayText = '') {
		const definition = this.scannerConfigScopeDefinitions[scopeId] || {};
		const button = definition.buttonId ? document.getElementById(definition.buttonId) : null;
		const state = {
			scopeId,
			label: definition.label || '配置',
			button,
			originalText: QuantI18n.sourceText(button) || '',
		};
		this.setScannerConfigSaveStatus(scopeId, 'saving', '保存中...');
		if (button) {
			button.disabled = true;
			button.textContent = '保存中...';
		}
		this.showOverlay(overlayText || `保存${state.label}...`);
		return state;
	}

	finishScannerConfigSave(state, text = '已保存并生效') {
		if (!state) return;
		this.markScannerConfigScopeClean(state.scopeId, text);
		this.hideOverlay();
		if (state.button) {
			state.button.disabled = false;
			state.button.textContent = state.originalText || '保存并生效';
		}
	}

	failScannerConfigSave(state, message = '保存失败') {
		if (!state) return;
		this.markScannerConfigScopeDirty(state.scopeId);
		this.setScannerConfigSaveStatus(state.scopeId, 'error', message || '保存失败');
		this.hideOverlay();
		if (state.button) {
			state.button.disabled = false;
			state.button.textContent = state.originalText || '保存并生效';
		}
	}

	ensureScannerConfigLoaded() {
		if (this._scannerConfigLoadPromise && (!this._scannerConfigLoadSettled || this.scannerAdmissionConfigLoaded)) return this._scannerConfigLoadPromise;
		this._scannerConfigLoadSettled = false;
		this._scannerConfigLoadPromise = Promise.allSettled([
			this.loadScannerAdmissionConfig(),
			this.loadAggregatorConfig(),
			this.loadTieredScanConfig(),
			this.loadAntiChaseRuntime(),
			this.loadDeduplicatorConfig(),
			this.loadScalpQuantOptimizationProposals({ silent: true }),
		]);
		const pending = this._scannerConfigLoadPromise;
		void pending.then(() => {
			if (this._scannerConfigLoadPromise === pending) this._scannerConfigLoadSettled = true;
			if (!this.scannerAdmissionConfigLoaded && this._scannerConfigLoadPromise === pending) this._scannerConfigLoadPromise = null;
		});
		return this._scannerConfigLoadPromise;
	}

	async ensureSymbolFilterLoaded() {
		if (this._symbolFilterLoaded) return true;
		const loaded = await this.loadSymbolFilter();
		if (loaded) this._symbolFilterLoaded = true;
		return loaded;
	}

	async ensureFilterConfigLoaded() {
		await this.loadFilters();
	}

	async ensureAgentAdminLoaded() {
		if (this._agentAdminLoaded) return;
		await this.loadAgentAdmin();
		this._agentAdminLoaded = true;
	}

	setAuthToken(token) {
		this.authToken = token;
	}

	/**
	 * 获取认证头
	 */
	getAuthHeaders() {
		const headers = {
			'Content-Type': 'application/json',
		};
		const token = this.authToken || sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token');
		if (token) {
			if (!this.authToken) this.authToken = token;
			headers['Authorization'] = `Bearer ${token}`;
		}
		return headers;
	}

	// 中文注释：解析令牌过期时间，兼容毫秒时间戳与ISO字符串
	parseExpiryMs(val) {
		try {
			if (!val) return undefined;
			const s = String(val).trim();
			if (/^\d{10,}$/.test(s)) {
				const n = Number(s);
				return Number.isFinite(n) ? n : undefined;
			}
			const ms = Date.parse(s);
			return Number.isFinite(ms) ? ms : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * 前端认证校验与触发登录
	 * 中文注释：
	 * 1) 若已有未过期令牌则直接通过；
	 * 2) 若主模块已登录（兼容旧版无令牌）也允许通过；
	 * 3) 否则弹出登录弹窗并等待一次性登录成功回调；超时返回 false。
	 */
	async ensureAuthenticated() {
		try {
			// 尝试读取令牌与过期时间（若存在则要求未过期；兼容 localStorage 持久化登录态）
			const token = this.authToken || sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token');
			const expMs = this.parseExpiryMs(sessionStorage.getItem('auth_token_exp') || localStorage.getItem('auth_token_exp'));
			if (token && (!expMs || Date.now() < expMs)) {
				if (!this.authToken) this.setAuthToken(token);
				return true;
			}

			if (window.monitor && window.monitor.isLoggedIn) {
				window.monitor.clearAuthSession?.('会话已失效，请重新登录', 'error');
			}

			// 未认证：弹出登录，并等待一次性回调（最多30秒）
			if (window.monitor && typeof window.monitor.toggleLogin === 'function') {
				return await new Promise((resolve) => {
					try {
						// 设置一次性登录成功回调：登录成功后读取令牌并设置到本模块
						window.monitor._onAuthSuccess = () => {
							try {
								const newToken = sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token');
								if (newToken) this.setAuthToken(newToken);
							} finally {
								// 清理一次性回调引用
								window.monitor._onAuthSuccess = null;
							}
							resolve(true);
						};
					} catch {}
					// 打开登录弹窗
					try {
						window.monitor.toggleLogin();
					} catch {}
					// 超时兜底：避免长时间等待
					setTimeout(() => resolve(false), 30000);
				});
			}

			// 兜底：没有主模块时，直接尝试打开登录弹窗（若存在）
			try {
				const modal = document.getElementById('login-modal');
				if (modal && !modal.open) modal.showModal();
			} catch {}
			this.showToast('AUTH', '请先登录后再进行操作', 'error');
			return false;
		} catch (e) {
			this.showToast('AUTH', '认证流程异常：' + e.message, 'error');
			return false;
		}
	}

	/**
	 * 更新扫描器状态
	 */
	async updateStatus() {
		if (this._statusLoading) return;
		this._statusLoading = true;
		try {
			const response = await fetch('/api/scanner/status');
			const data = await response.json();

			if (!response.ok || !data.success || !data.status) {
				throw new Error(data.error || '未取得扫描器状态');
			}

			const stats = data.status;
			const portfolioSource = stats.portfolioSource === true;
			const title = document.getElementById('scanner-title');
			if (title) window.QuantI18n.bind(title, portfolioSource ? '组合行情扫描' : '独立扫描交易');

			// 更新状态指示器
			const statusText = document.getElementById('scanner-status-text');
			if (statusText) {
				statusText.textContent = (stats.isRunning ? '运行中' : '已停止') + (stats.marketDataSource === 'binance_mainnet' ? ` · 主网行情 / ${stats.executionEnvironment === 'testnet' ? '测试网' : '主网'}执行` : '');
				statusText.className = stats.isRunning ? 'status-badge running' : 'status-badge stopped';
			}

			// 更新统计数据
			const runtime = String(stats.runtimeFormatted || '--').replace(/(\d)[ \t]+(?=[天小分秒])/g, '$1\u00a0');
			this.updateElement('scanner-runtime', runtime);
			this.updateElement('scanner-symbols', stats.dataAggregator?.totalSymbols || 0);
            this.updateElement('scanner-total-signals', stats.signals?.totalSignals || 0);
            this.updateElement('scanner-s-signals', stats.signals?.signalsByGrade?.S || 0);
            this.updateElement('scanner-a-signals', stats.signals?.signalsByGrade?.A || 0);
			this.updateElement('scanner-enabled-filters', stats.filterRegistry?.enabled || 0);
			const forwardWait = stats.signalAggregator?.aggregator?.forwardWaitTotal || 0;
			const forwardBlocked = stats.signalAggregator?.aggregator?.forwardBlockedTotal || 0;
			this.updateElement('scanner-forward-wait', forwardWait);
			this.updateElement('scanner-forward-blocked', forwardBlocked);
			await this.updateForwardCalibration(forwardWait, forwardBlocked);
			this.renderDirectOpenRankingStatus(stats.directOpenRanking);
			this.renderScalpQuantStatus(stats.scalpQuant);
			this.renderScalpOptimizationSchedulerStatus(stats.scalpQuantOptimizationScheduler);
			this.loadScalpQuantOptimizationProposals({ silent: true }).catch((error) => console.warn('刷新短线量化优化提案失败:', error));
			this.loadPositionCycleCandidates({ silent: true }).catch((error) => console.warn('刷新中长周期候选池失败:', error));
			this.loadExecutionFunnel({ silent: true }).catch((error) => console.warn('刷新执行漏斗失败:', error));

			// 更新按钮状态
			const startBtn = document.getElementById('scanner-start-btn');
			const stopBtn = document.getElementById('scanner-stop-btn');

			if (portfolioSource) {
				// Mode changes use the existing confirmation control. Pipeline toggles keep both quant engines alive.
				if (startBtn) {
					startBtn.style.borderColor = '#888';
					startBtn.style.color = '#888';
					startBtn.disabled = true;
				}
				if (stopBtn) {
					stopBtn.style.borderColor = '#888';
					stopBtn.style.color = '#888';
					stopBtn.disabled = true;
				}
			} else if (stats.isRunning) {
				if (startBtn) {
					startBtn.style.borderColor = '#888';
					startBtn.style.color = '#888';
					startBtn.disabled = true;
				}
				if (stopBtn) {
					stopBtn.style.borderColor = 'var(--neon-red)';
					stopBtn.style.color = 'var(--neon-red)';
					stopBtn.disabled = document.documentElement.dataset.configLocked === '1';
				}
			} else {
				if (startBtn) {
					startBtn.style.borderColor = 'var(--neon-green)';
					startBtn.style.color = 'var(--neon-green)';
					startBtn.disabled = document.documentElement.dataset.configLocked === '1';
				}
				if (stopBtn) {
					stopBtn.style.borderColor = '#888';
					stopBtn.style.color = '#888';
					stopBtn.disabled = true;
				}
			}
		} catch (error) {
			const statusText = document.getElementById('scanner-status-text');
			if (statusText) {
				statusText.textContent = '扫描器状态读取失败';
				statusText.className = 'workspace-read-status';
			}
			for (const id of ['runtime', 'symbols', 'total-signals', 's-signals', 'a-signals', 'enabled-filters']) {
				this.updateElement('scanner-' + id, '--');
			}
			console.error('更新扫描器状态失败:', error);
		} finally {
			this._statusLoading = false;
		}
	}

	/**
	 * 更新DOM元素内容
	 */
	updateElement(id, value) {
		const element = document.getElementById(id);
		if (element) {
			element.textContent = value;
		}
	}

	setElementHtml(id, html) {
		const element = document.getElementById(id);
		if (element) element.innerHTML = html;
	}

	setShortCycleStatusTone(id, tone = 'muted') {
		const element = document.getElementById(id);
		const card = element?.closest?.('.short-cycle-status-card');
		if (!card) return;
		card.classList.remove('tone-muted', 'tone-active', 'tone-good', 'tone-warning', 'tone-danger');
		card.classList.add(`tone-${tone}`);
	}

	renderDirectOpenRankingStatus(ranking = {}) {
		const config = ranking.config || {};
		const state = ranking.state || {};
		const recent = Array.isArray(state.recentWindows) ? state.recentWindows : [];
		const last = recent[0] || null;
		const pending = Number(state.pendingCount || 0);
		const enabled = config.enabled !== false;
		const windowSeconds = Math.max(1, Math.round(Number(config.windowMs || 0) / 1000));
		const stateText = enabled
			? `${state.flushing ? '处理中' : pending > 0 ? '排队中' : '等待'} · ${windowSeconds}s窗口 · Top${Number(config.topN || 0)}`
			: '已关闭';
		const pendingText = pending > 0 ? `${pending} 条候选${state.hasTimer ? ' · 计时中' : ''}` : '无排队';
		const windowText = last ? `${new Date(last.flushedAt).toLocaleTimeString()} · 入选${Number(last.selected || 0)} · 限制${Number(last.rejected || 0)}` : '暂无窗口';
		const reasonCounts = {};
		if (last && Array.isArray(last.candidates)) {
			for (const item of last.candidates) {
				if (item.status !== 'rejected') continue;
				const key = item.reasonCode || 'other';
				reasonCounts[key] = (reasonCounts[key] || 0) + 1;
			}
		}
		const reasonLabels = {
			direct_open_ranking_topn_limit: 'TopN',
			direct_open_ranking_direction_limit: '方向',
			direct_open_ranking_cluster_limit: '板块',
			direct_open_ranking_not_selected: '未入选',
			other: '其他',
		};
		const reasonText =
			Object.entries(reasonCounts)
				.map(([key, count]) => `${reasonLabels[key] || key}:${count}`)
				.join(' / ') || '--';

		this.updateElement('direct-open-ranking-state', stateText);
		this.updateElement('direct-open-ranking-pending', pendingText);
		this.updateElement('direct-open-ranking-last-window', windowText);
		this.updateElement('direct-open-ranking-last-reason', reasonText);
		this.setShortCycleStatusTone('direct-open-ranking-state', enabled ? (state.flushing || pending > 0 ? 'active' : 'good') : 'muted');
		this.setShortCycleStatusTone('direct-open-ranking-pending', pending > 0 ? 'warning' : 'muted');
		this.setShortCycleStatusTone('direct-open-ranking-last-window', last ? 'active' : 'muted');
		this.setShortCycleStatusTone('direct-open-ranking-last-reason', reasonText === '--' ? 'muted' : 'warning');
		this.renderShortCycleFrequencyStatus(ranking.shortCycleFrequency || {});
	}

	renderScalpQuantStatus(stats = {}) {
		if (!stats || Object.keys(stats).length === 0) {
			this.updateElement('scalp-quant-summary', '--');
			this.updateElement('scalp-quant-blockers', '--');
			this.setShortCycleStatusTone('scalp-quant-summary', 'muted');
			this.setShortCycleStatusTone('scalp-quant-blockers', 'muted');
			return;
		}
		const total = Number(stats.totalCandidates || 0);
		const passed = Number(stats.passed || 0);
		const emitted = Number(stats.emitted || 0);
		const attempts = Number(stats.directOpenAttempts || 0);
		const orders = Number(stats.orders || 0);
		this.updateElement('scalp-quant-summary', `候选${total} / 通过${passed} / 信号${emitted} / 直开${attempts} / 订单${orders}`);
		this.setShortCycleStatusTone('scalp-quant-summary', orders > 0 || attempts > 0 ? 'active' : passed > 0 ? 'good' : 'muted');
		const blockers = stats.blockedByReason || {};
		const reasonLabels = {
			scalp_quant_score_below_min: '评分不足',
			scalp_quant_insufficient_direction_evidence: '证据不足',
			scalp_quant_direction_conflict: '方向冲突',
			scalp_quant_spread_too_wide: '价差过大',
			scalp_quant_depth_too_thin: '深度不足',
			scalp_quant_rsi_oversold_short: 'RSI保护',
			scalp_quant_rsi_overbought_long: 'RSI保护',
			scalp_quant_momentum_not_confirmed: '动量不足',
			scalp_quant_cooldown: '冷却',
			scalp_quant_rate_limited: '限流',
			scalp_quant_ranking_not_selected: '未入选',
		};
		const text = Object.entries(blockers)
			.sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0))
			.slice(0, 3)
			.map(([key, count]) => `${reasonLabels[key] || key}:${count}`)
			.join(' / ');
		this.updateElement('scalp-quant-blockers', text || '--');
		this.setShortCycleStatusTone('scalp-quant-blockers', text ? 'warning' : 'muted');
	}

	renderScalpOptimizationSchedulerStatus(status = {}) {
		if (!status || Object.keys(status).length === 0) {
			this.updateElement('scalp-optimization-scheduler-state', '--');
			this.updateElement('scalp-optimization-last-run', '--');
			this.updateElement('scalp-optimization-last-result', '--');
			this.renderScalpAutoModeStatus(null);
			return;
		}
		const stateText = status.running
			? '运行中'
			: status.scheduled
				? '已排程'
				: '未排程';
		const result = status.lastResult || {};
		const resultText = result.status
			? `${this.formatScalpOptimizationStatus(result.status)}${result.reasonCode ? ` / ${result.reasonCode}` : ''}`
			: '--';
		this.updateElement('scalp-optimization-scheduler-state', stateText);
		this.updateElement('scalp-optimization-last-run', status.lastRunAt ? this.formatTime(status.lastRunAt) : '--');
		this.updateElement('scalp-optimization-last-result', resultText);
		this.renderScalpAutoModeStatus(result.autoMode || status.autoMode || null);
	}

	renderScalpAutoModeStatus(autoMode) {
		if (!autoMode || !autoMode.decision) {
			this.updateElement('scalp-auto-mode-current', '--');
			this.updateElement('scalp-auto-mainnet', '--');
			this.updateElement('scalp-auto-last-action', '--');
			this.updateElement('scalp-auto-llm-result', '--');
			return;
		}
		const decision = autoMode.decision || {};
		const modeText = `${decision.previousMode || '--'} → ${decision.nextMode || '--'}`;
		const mainnetText = decision.isTestnet ? '测试网' : (decision.mainnetAllowed ? '主网已允许' : '主网未允许');
		const actionLabels = {
			hold: '保持',
			switch_to_direct: '切换Direct',
			switch_to_paper: '降级Paper',
			review_unfavorable: '自动复核',
		};
		const actionText = `${actionLabels[decision.action] || decision.action || '--'}${decision.reasonCode ? ` / ${decision.reasonCode}` : ''}`;
		const llmText = autoMode.appliedProposal
			? `已应用 ${autoMode.appliedProposal.id || ''}`.trim()
			: autoMode.proposal
				? `已提案 ${autoMode.proposal.id || ''}`.trim()
				: (decision.needsReview ? '待复核' : '--');
		this.updateElement('scalp-auto-mode-current', modeText);
		this.updateElement('scalp-auto-mainnet', mainnetText);
		this.updateElement('scalp-auto-last-action', actionText);
		this.updateElement('scalp-auto-llm-result', autoMode.error ? `失败：${autoMode.error}` : llmText);
	}

	formatScalpOptimizationKey(key) {
		const labels = {
			SCANNER_SCALP_QUANT_MIN_SCORE: '量化最低分',
			SCANNER_SCALP_QUANT_COOLDOWN_MS: '量化冷却',
			SCANNER_SCALP_QUANT_MAX_PER_MINUTE: '每分钟上限',
			SCANNER_SCALP_QUANT_TOP_N: 'Top N',
			SCANNER_SCALP_QUANT_RANKING_WINDOW_MS: '排序窗口',
			SCANNER_SCALP_MIN_EDGE_BPS: '最小Edge',
			SCANNER_SCALP_MAX_SPREAD_BPS: '最大价差',
			SCANNER_SCALP_MIN_DEPTH_10BPS_USDT: '10bps深度',
			SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES: '资金费黑窗',
			SCANNER_SCALP_MAX_PAYING_FUNDING_RATE: '最大支付资金费',
			SCANNER_SCALP_STRATEGY_FAMILIES: '策略族白名单',
			SCANNER_SCALP_RISK_MAX_LEVERAGE: 'Scalp最大杠杆',
			SCANNER_SCALP_RISK_MAX_POSITION_PERCENT: 'Scalp最大仓位',
			SCANNER_SCALP_RISK_STOP_LOSS_PCT: 'Scalp止损幅度',
			SCANNER_SCALP_RISK_TAKE_PROFIT_PCT: 'Scalp止盈幅度',
			SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES: '连续亏损阈值',
			SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES: '亏损暂停',
			SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT: '日亏损上限',
			SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED: '自动复核提案',
			SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES: '复核间隔',
			SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES: '复盘窗口',
			SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT: '复核样本',
			SCANNER_SCALP_OPTIMIZATION_USE_LLM: '复核使用LLM',
			SCANNER_SCALP_AUTO_DIRECT_ENABLED: '自动切换Paper/Direct',
			SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET: '允许主网自动Direct',
			SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES: '自动Direct最小样本',
			SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE: '自动Direct最低胜率',
			SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT: '自动Direct最低净收益',
			SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE: '不达标自动复核',
			SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES: '自动应用Guard参数',
		};
		return labels[key] || key || '-';
	}

	formatScalpOptimizationStatus(status) {
		const labels = {
			proposed: '待审批',
			applied: '已应用',
			rejected: '已拒绝',
		};
		return labels[status] || status || '-';
	}

	formatScalpOptimizationStatusClass(status) {
		const normalized = String(status || '').toLowerCase();
		if (normalized === 'applied') return 'is-applied';
		if (normalized === 'rejected') return 'is-rejected';
		return 'is-proposed';
	}

	formatScalpOptimizationValue(value) {
		if (typeof value === 'number') {
			return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)));
		}
		if (typeof value === 'boolean') return value ? '开启' : '关闭';
		if (value && typeof value === 'object') return JSON.stringify(value);
		return String(value ?? '-');
	}

	buildScalpOptimizationChips(rows, options = {}) {
		const list = Array.isArray(rows) ? rows : Object.entries(rows || {}).map(([key, value]) => ({ key, value }));
		if (list.length === 0) {
			return `<span class="scalp-optimization-chip is-empty">${this.escapeHtml(options.emptyText || '无')}</span>`;
		}
		const visible = list.slice(0, options.limit || 4);
		const chips = visible
			.map((row) => {
				const key = row.key || row[0] || '-';
				const value = row.value ?? row[1] ?? row.reason ?? '';
				const text = options.reasonMode
					? `${this.formatScalpOptimizationKey(key)}：${value || '被 guard 拦截'}`
					: `${this.formatScalpOptimizationKey(key)}=${this.formatScalpOptimizationValue(value)}`;
				const className = options.reasonMode ? 'scalp-optimization-chip is-rejected' : 'scalp-optimization-chip';
				return `<span class="${className}">${this.escapeHtml(text)}</span>`;
			})
			.join('');
		const more = list.length > visible.length
			? `<span class="scalp-optimization-chip is-empty">+${list.length - visible.length}</span>`
			: '';
		return chips + more;
	}

	setScalpOptimizationActionBusy(action, busy) {
		const configs = {
			refresh: {
				id: 'scalp-quant-optimization-refresh',
				label: '刷新提案',
				busyLabel: '刷新中...',
			},
			generate: {
				id: 'scalp-quant-optimization-generate',
				label: '生成LLM提案',
				busyLabel: '生成中...',
			},
		};
		for (const config of Object.values(configs)) {
			const button = document.getElementById(config.id);
			if (!button) continue;
			if (!button.dataset.originalText) button.dataset.originalText = QuantI18n.sourceText(button) || config.label;
			const isActive = config === configs[action];
			button.disabled = busy;
			button.setAttribute('aria-busy', busy && isActive ? 'true' : 'false');
			button.textContent = busy && isActive ? config.busyLabel : button.dataset.originalText || config.label;
		}
	}

	renderScalpQuantOptimizationProposals(proposals = []) {
		const container = document.getElementById('scalp-quant-optimization-list');
		if (!container) return;
		if (!Array.isArray(proposals) || proposals.length === 0) {
			container.innerHTML = `
				<div class="scalp-optimization-empty">
					暂无短线量化优化提案。生成后会进入待审批队列，应用前仍会经过 guard 过滤。
				</div>
			`;
			return;
		}
		const visibleProposals = proposals.slice(0, 20);
		const pendingCount = proposals.filter((item) => item.status === 'proposed').length;
		const appliedCount = proposals.filter((item) => item.status === 'applied').length;
		const rejectedCount = proposals.filter((item) => item.status === 'rejected').length;
		const summaryHtml = `
			<div class="scalp-optimization-list-summary">
				<span>共 ${proposals.length} 条 / 待审批 ${pendingCount} / 已应用 ${appliedCount} / 已拒绝 ${rejectedCount}</span>
				<span>最多展示 20 条，列表可滚动</span>
			</div>
		`;
		const itemHtml = visibleProposals.map((item) => {
			const guard = item.guard || {};
			const proposal = item.proposal || {};
			const approved = guard.approvedUpdates || {};
			const rejected = Array.isArray(guard.rejectedUpdates) ? guard.rejectedUpdates : [];
			const warnings = Array.isArray(guard.warnings) ? guard.warnings : [];
			const warningText = warnings.length ? warnings.join(' / ') : '';
			const canApply = item.status === 'proposed' && Object.keys(approved).length > 0;
			return `
				<div class="scalp-optimization-item">
					<div class="scalp-optimization-item-main">
						<div class="scalp-optimization-item-meta">
							<span class="scalp-optimization-status ${this.formatScalpOptimizationStatusClass(item.status)}">${this.escapeHtml(this.formatScalpOptimizationStatus(item.status))}</span>
							<span>${this.escapeHtml(this.formatTime(item.createdAt))}</span>
							<span>${this.escapeHtml(item.source || '-')}</span>
						</div>
						<div class="scalp-optimization-item-summary">${this.escapeHtml(proposal.summary || '短线量化优化提案')}</div>
						<div class="scalp-optimization-param-grid">
							<div class="scalp-optimization-param-cell">
								<div class="scalp-optimization-param-title">可应用</div>
								<div class="scalp-optimization-chips">${this.buildScalpOptimizationChips(approved, { emptyText: '无可应用参数' })}</div>
							</div>
							<div class="scalp-optimization-param-cell">
								<div class="scalp-optimization-param-title">Guard 拒绝</div>
								<div class="scalp-optimization-chips">${this.buildScalpOptimizationChips(rejected, { emptyText: '无拒绝项', reasonMode: true, limit: 3 })}</div>
							</div>
						</div>
						${warningText ? `<div class="scalp-optimization-detail">提示：${this.escapeHtml(warningText)}</div>` : ''}
					</div>
					<div class="scalp-optimization-item-actions">
						<button class="cyber-btn secondary" data-scalp-optimization-reject="${this.escapeHtml(item.id)}" ${item.status !== 'proposed' ? 'disabled' : ''}>拒绝</button>
						<button class="cyber-btn" data-scalp-optimization-apply="${this.escapeHtml(item.id)}" ${canApply ? '' : 'disabled'}>应用</button>
					</div>
				</div>
			`;
		}).join('');
		const moreHtml = proposals.length > visibleProposals.length
			? `<div class="scalp-optimization-more-hint">还有 ${proposals.length - visibleProposals.length} 条未展示，可继续刷新或调整后端查询上限。</div>`
			: '<div class="scalp-optimization-more-hint">列表按最新提案排序，超过可视高度时在此区域内滚动。</div>';
		container.innerHTML = summaryHtml + itemHtml + moreHtml;
	}

	async loadScalpQuantOptimizationProposals(options = {}) {
		const now = Date.now();
		const force = options.force === true;
		const interactive = options.interactive === true && !options.silent;
		if (!force && this._scalpOptimizationLoading) return;
		if (!force && this._lastScalpOptimizationLoadAt && now - this._lastScalpOptimizationLoadAt < 20000) return;
		this._scalpOptimizationLoading = true;
		if (interactive) {
			this.setScalpOptimizationActionBusy('refresh', true);
			this.showOverlay('刷新短线量化优化提案...');
		}
		try {
			const response = await fetch('/api/scanner/scalp-quant/optimization/proposals?limit=20');
			const data = await response.json();
			if (!data.success) {
				if (!options.silent) this.showToast('SCANNER', data.message || '短线量化优化提案加载失败', 'error');
				return;
			}
			this._lastScalpOptimizationLoadAt = Date.now();
			this.renderScalpQuantOptimizationProposals(data.proposals || []);
		} catch (error) {
			if (!options.silent) this.showToast('NETWORK ERROR', `短线量化优化提案加载失败: ${error.message}`, 'error');
		} finally {
			this._scalpOptimizationLoading = false;
			if (interactive) {
				this.hideOverlay();
				this.setScalpOptimizationActionBusy('refresh', false);
			}
		}
	}

	async generateScalpQuantOptimizationProposal() {
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			this.setScalpOptimizationActionBusy('generate', true);
			this.showOverlay('正在生成短线量化 LLM 提案...');
			const response = await fetch('/api/scanner/scalp-quant/optimization/proposals', {
				method: 'POST',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ sinceMinutes: 240, limit: 120, useLlm: true }),
			});
			const data = await response.json();
			if (!data.success) {
				this.showToast('ERROR', data.message || '生成短线量化优化提案失败', 'error');
				return;
			}
			this.showToast('SCANNER', '短线量化优化提案已生成，需人工审批后才会生效', 'success');
			await this.loadScalpQuantOptimizationProposals({ force: true });
		} catch (error) {
			this.showToast('NETWORK ERROR', `生成短线量化优化提案失败: ${error.message}`, 'error');
		} finally {
			this.hideOverlay();
			this.setScalpOptimizationActionBusy('generate', false);
		}
	}

	showScalpOptimizationApplyConfirm(id) {
		return new Promise((resolve) => {
			const modal = document.getElementById('scalp-optimization-apply-confirm-modal');
			const text = document.getElementById('scalp-optimization-apply-confirm-text');
			const okBtn = document.getElementById('scalp-optimization-apply-confirm-ok');
			const cancelBtn = document.getElementById('scalp-optimization-apply-confirm-cancel');
			if (!modal || !okBtn || !cancelBtn) {
				this.showToast('ERROR', '确认框未加载，已取消应用', 'error');
				resolve(false);
				return;
			}
			if (text) {
				text.textContent = `确认应用短线量化优化提案 ${id}？仅应用 guard 允许的参数，不会自动切换为实盘直开。`;
			}
			const cleanup = (confirmed) => {
				modal.classList.remove('show');
				okBtn.onclick = null;
				cancelBtn.onclick = null;
				resolve(confirmed);
			};
			okBtn.onclick = () => cleanup(true);
			cancelBtn.onclick = () => cleanup(false);
			modal.classList.add('show');
		});
	}

	async applyScalpQuantOptimizationProposal(id) {
		if (!id) return;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			const confirmed = await this.showScalpOptimizationApplyConfirm(id);
			if (!confirmed) return;
			this.showOverlay('应用短线量化优化提案...');
			const response = await fetch(`/api/scanner/scalp-quant/optimization/proposals/${encodeURIComponent(id)}/apply`, {
				method: 'POST',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({}),
			});
			const data = await response.json();
			if (!data.success) {
				this.showToast('ERROR', data.message || '应用短线量化优化提案失败', 'error');
				return;
			}
			this.showToast('SCANNER', '短线量化优化提案已应用', 'success');
			await this.loadScannerAdmissionConfig();
			await this.loadScalpQuantOptimizationProposals({ force: true });
			await this.updateStatus();
		} catch (error) {
			this.showToast('NETWORK ERROR', `应用短线量化优化提案失败: ${error.message}`, 'error');
		} finally {
			this.hideOverlay();
		}
	}

	async rejectScalpQuantOptimizationProposal(id) {
		if (!id) return;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			const response = await fetch(`/api/scanner/scalp-quant/optimization/proposals/${encodeURIComponent(id)}/reject`, {
				method: 'POST',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({}),
			});
			const data = await response.json();
			if (!data.success) {
				this.showToast('ERROR', data.message || '拒绝短线量化优化提案失败', 'error');
				return;
			}
			this.showToast('SCANNER', '短线量化优化提案已拒绝', 'success');
			await this.loadScalpQuantOptimizationProposals({ force: true });
		} catch (error) {
			this.showToast('NETWORK ERROR', '拒绝短线量化优化提案失败: ' + error.message, 'error');
		}
	}

	formatEffectiveFrequencyPolicy(policy) {
		if (!policy) return '--';
		const grade = policy.effectiveDirectOpenMinGrade || '-';
		const cooldownMin = Math.round(Number(policy.cooldownMs || 0) / 60000);
		const rate = Number(policy.rateLimitPerMinute || 0);
		const topN = Number(policy.topN || 0);
		return `等级${grade} · ${cooldownMin}m冷却 · ${rate}/min · Top${topN}`;
	}

	renderShortCycleFrequencyStatus(frequency = {}) {
		const policies = frequency.policies || {};
		this.updateElement('short-cycle-effective-scalp', this.formatEffectiveFrequencyPolicy(policies.scalp));
		this.updateElement('short-cycle-effective-short-term', this.formatEffectiveFrequencyPolicy(policies.short_term));
		const medium = this.formatEffectiveFrequencyPolicy(policies.medium_term);
		const longTerm = this.formatEffectiveFrequencyPolicy(policies.long_term);
		this.updateElement('short-cycle-effective-longer', `M ${medium} / L ${longTerm}`);
		const remainingMs = Number(frequency.lossPressureRemainingMs || 0);
		const stats = frequency.lossStats || {};
		const lossText = remainingMs > 0
			? `暂停 ${Math.ceil(remainingMs / 60000)}m · 亏${Number(stats.losses || 0)}/${Number(stats.total || 0)}`
			: `无暂停 · 亏${Number(stats.losses || 0)}/${Number(stats.total || 0)}`;
		this.updateElement('short-cycle-loss-pressure', lossText);
		this.setShortCycleStatusTone('short-cycle-effective-scalp', policies.scalp ? 'good' : 'muted');
		this.setShortCycleStatusTone('short-cycle-effective-short-term', policies.short_term ? 'good' : 'muted');
		this.setShortCycleStatusTone('short-cycle-effective-longer', policies.medium_term || policies.long_term ? 'active' : 'muted');
		this.setShortCycleStatusTone('short-cycle-loss-pressure', remainingMs > 0 ? 'danger' : 'good');
	}

	async loadPositionCycleCandidates(options = {}) {
		const now = Date.now();
		const force = options.force === true;
		if (!force && this._positionCandidatesLoading) return;
		if (!force && this._lastPositionCandidatesLoadAt && now - this._lastPositionCandidatesLoadAt < 15000) return;
		this._positionCandidatesLoading = true;
		try {
			const response = await fetch('/api/scanner/position-cycle-candidates?limit=12');
			const data = await response.json();
			if (!data.success) {
				if (!options.silent) this.showToast('SCANNER', data.message || '中长周期候选池加载失败', 'error');
				return;
			}
			this._lastPositionCandidatesLoadAt = Date.now();
			this.renderPositionCycleCandidates(data);
		} catch (error) {
			if (!options.silent) console.error('加载中长周期候选池失败:', error);
		} finally {
			this._positionCandidatesLoading = false;
		}
	}

	renderPositionCycleCandidates(data = {}) {
		const stats = data.stats || {};
		const candidates = Array.isArray(data.candidates) ? data.candidates : [];
		const byStatus = stats.byStatus || {};
		this.updateElement('position-cycle-candidate-total', Number(stats.total || 0));
		this.updateElement('position-cycle-candidate-pending', Number(stats.pending || 0));
		this.updateElement('position-cycle-candidate-opened', Number(byStatus.opened || 0));
		this.updateElement(
			'position-cycle-candidate-last',
			stats.lastUpdatedAt ? this.formatTime(stats.lastUpdatedAt) : '--',
		);
		const profileLabels = {
			medium_term: '中期',
			long_term: '长期',
		};
		const statusLabels = {
			created: '待复核',
			promoted_to_llm: '已交LLM',
			opened: '已开仓',
			rejected: '已拒绝',
			expired: '已过期',
			closed_feedback: '已反馈',
		};
		const summary = `${Number(byStatus.created || 0)} 待复核 / ${Number(byStatus.promoted_to_llm || 0)} 复核或执行中 / ${Number(byStatus.closed_feedback || 0)} 已反馈`;
		this.updateElement('position-cycle-candidate-summary', summary);
		const body = document.getElementById('position-cycle-candidates-list');
		if (!body) return;
		if (!candidates.length) {
			body.innerHTML = '<tr><td colspan="9" style="text-align:center;">暂无候选</td></tr>';
			return;
		}
		body.innerHTML = candidates
			.map((item) => {
				const evidence = item.evidence && typeof item.evidence === 'object' ? item.evidence : {};
				const feedback = item.feedback && typeof item.feedback === 'object' ? item.feedback : {};
				const timeframes = Array.isArray(item.timeframes) && item.timeframes.length
					? item.timeframes.join(',')
					: '-';
				const primaryTimeframe = evidence.timeframe || (Array.isArray(item.timeframes) ? item.timeframes[0] : '') || '-';
				const sourceReason = [
					evidence.timeframeSource || evidence.source || '',
					feedback.review ? '' : feedback.reasonCode || evidence.reasonCode || '',
				].filter(Boolean).join(' / ') || '-';
				const review = feedback.review || {};
				const reviewLabels = { no_action: '未开仓', failed: '复核失败', not_started: '未启动' };
				const statusLabel = item.status === 'rejected' && reviewLabels[review.state] ? reviewLabels[review.state] :
					item.status === 'promoted_to_llm' && review.state === 'running' ? '复核中' :
					item.status === 'promoted_to_llm' && review.state === 'execution_pending' ? '待核对' : statusLabels[item.status] || item.status || '-';
				const llmFeedback = item.status === 'opened' ? feedback.reason || '已形成关联仓位' :
					item.status === 'expired' && review.state === 'running' ? '复核未取得结果，候选已过期' :
					feedback.reason || review.reason || feedback.reasonCode || item.linkedPositionUid || '-';
				return `
					<tr>
						<td>${this.escapeHtml(this.formatTime(item.updatedAt || item.createdAt))}</td>
						<td>${this.escapeHtml(item.symbol || '-')}</td>
						<td>${this.escapeHtml(this.formatExecutionDirection(item.side))}</td>
						<td>${this.escapeHtml(profileLabels[item.targetProfile] || item.targetProfile || '-')}</td>
						<td>${this.escapeHtml(item.grade || '-')} / ${Number(item.score || 0).toFixed(1)}</td>
						<td>${this.escapeHtml(statusLabel)}</td>
						<td>${this.escapeHtml(primaryTimeframe)}</td>
						<td title="${this.escapeHtml(timeframes)}">${this.escapeHtml(sourceReason)}</td>
						<td>${this.escapeHtml(llmFeedback)}</td>
					</tr>
				`;
			})
			.join('');
	}

	applyPositionCycleCandidateCollapsedState() {
		const panel = document.getElementById('position-cycle-candidate-panel');
		const caret = document.getElementById('position-cycle-candidate-caret');
		if (panel) panel.classList.toggle('collapsed', this.positionCycleCandidateCollapsed);
		if (caret) caret.textContent = this.positionCycleCandidateCollapsed ? '展开' : '收起';
	}

	togglePositionCycleCandidatePanel() {
		this.positionCycleCandidateCollapsed = !this.positionCycleCandidateCollapsed;
		this.applyPositionCycleCandidateCollapsedState();
	}

	applyForwardCalibrationCollapsedState() {
		const panel = document.getElementById('forward-calibration-panel');
		const caret = document.getElementById('forward-calibration-caret');
		if (panel) panel.classList.toggle('collapsed', this.forwardCalibrationCollapsed);
		if (caret) caret.textContent = this.forwardCalibrationCollapsed ? '展开' : '收起';
	}

	toggleForwardCalibrationPanel() {
		this.forwardCalibrationCollapsed = !this.forwardCalibrationCollapsed;
		if (!this.forwardCalibrationCollapsed) void this.loadSignalOutcomes();
		this.applyForwardCalibrationCollapsedState();
	}

	applyExecutionFunnelCollapsedState() {
		const panel = document.getElementById('scanner-execution-funnel-panel');
		const caret = document.getElementById('scanner-execution-funnel-caret');
		if (panel) panel.classList.toggle('collapsed', this.executionFunnelCollapsed);
		if (caret) caret.textContent = this.executionFunnelCollapsed ? '展开' : '收起';
	}

	toggleExecutionFunnelPanel() {
		this.executionFunnelCollapsed = !this.executionFunnelCollapsed;
		this.applyExecutionFunnelCollapsedState();
		if (!this.executionFunnelCollapsed) this.loadExecutionFunnel({ force: true });
	}

	applyAttributionCollapsedState() {
		const panel = document.getElementById('scanner-attribution-panel');
		const caret = document.getElementById('scanner-attribution-caret');
		if (panel) panel.classList.toggle('collapsed', this.attributionCollapsed);
		if (caret) caret.textContent = this.attributionCollapsed ? '展开' : '收起';
	}

	toggleAttributionPanel() {
		this.attributionCollapsed = !this.attributionCollapsed;
		this.applyAttributionCollapsedState();
	}

	updateForwardCalibrationSummary(wait, blocked, hitRateText) {
		const summary = document.getElementById('forward-calibration-summary');
		if (summary) summary.textContent = `等待 ${wait} / 阻止 ${blocked} / 命中 ${hitRateText || '--'}`;
	}

	async loadExecutionFunnel(options = {}) {
		const now = Date.now();
		const force = options.force === true;
		if (this.executionFunnelCollapsed && !force) {
			if (!this._lastExecutionFunnelLoadAt) {
				const summary = document.getElementById('scanner-execution-funnel-summary');
				if (summary) summary.textContent = '展开后加载所选时间窗口的完整执行漏斗；统计不会截断。';
			}
			return;
		}
		if (!force && this._executionFunnelLoading) return;
		if (!force && this._lastExecutionFunnelLoadAt && now - this._lastExecutionFunnelLoadAt < 30000) return;
		this._executionFunnelLoading = true;
		try {
			const filters = this.executionFunnelFilters || {};
			const query = new URLSearchParams();
			query.set('hours', String(filters.hours || 24));
			query.set('limit', '160');
			if (filters.symbol) query.set('symbol', filters.symbol);
			if (filters.route) query.set('route', filters.route);
			if (filters.reasonCode) query.set('reasonCode', filters.reasonCode);
			const res = await fetch(`/api/scanner/execution-funnel?${query.toString()}`);
			const data = await res.json();
			if (!data.success) {
				this.renderLifecycleCosts(null);
				if (!options.silent) this.showToast('SCANNER', data.message || '执行漏斗加载失败', 'error');
				return;
			}
			this._lastExecutionFunnelLoadAt = Date.now();
			this.renderExecutionFunnel(data.funnel || {});
		} catch (e) {
				this.renderLifecycleCosts(null);
			console.error('加载执行漏斗失败:', e);
			if (!options.silent) this.showToast('NETWORK ERROR', '执行漏斗加载失败: ' + e.message, 'error');
		} finally {
			this._executionFunnelLoading = false;
		}
	}

	formatExecutionRate(value) {
		const num = Number(value);
		if (!Number.isFinite(num)) return '--';
		return `${(num * 100).toFixed(num >= 0.1 ? 1 : 2)}%`;
	}

	formatExecutionDirection(value) {
		const key = String(value || '').toLowerCase();
		if (key === 'long') return '多';
		if (key === 'short') return '空';
		return '-';
	}

	formatGateAction(value) {
		const key = String(value || '').toLowerCase();
		const map = {
			pass: '通过',
			degrade: '降级',
			wait: '等待',
			block: '阻止',
			dedup: '去重',
			rate_limit: '限流',
		};
		return map[key] || key || '-';
	}

	formatGateStage(value) {
		const key = String(value || '').toLowerCase();
		const map = {
			aggregator: '聚合器',
			market_scanner: '扫描器',
			scalp_quant: '短线量化',
			forward: '前瞻',
			bridge: '桥接',
			pre_trade: '开仓前',
			execution: '执行',
			direct_open: '直开',
			auto_ai: '扫描端AI',
			llm: '主LLM',
			paper: '影子账户',
			order: '订单',
			open_position: '开仓工具',
			emission: '信号发射',
		};
		return map[key] || value || '-';
	}

	formatGateRiskFamily(value) {
		const key = String(value || '').toLowerCase();
		const map = {
			signal_quality: '信号质量',
			direction_conflict: '方向冲突',
			liquidity: '流动性',
			price_extension: '价格延伸',
			forward_quality: '前瞻质量',
			dedup: '去重',
			market_timing: '市场时机',
			system_guard: '系统保护',
			risk_limit: '风控限制',
			portfolio_exposure: '组合暴露',
			execution_error: '执行异常',
			short_cycle: '短周期策略',
		};
		return map[key] || value || '-';
	}

	formatExecutionLinkMode(value) {
		const key = String(value || '');
		if (key === 'signal_id_or_symbol_time_window') return '信号ID或币种时间窗口';
		if (key === 'symbol_time_window') return '币种时间窗口';
		return key || '-';
	}

	renderExecutionStageMeta(item = {}) {
		const rate = Number(item.displayRate);
		const label = String(item.displayRateLabel || '');
		const baseLabel = item.displayRateBaseLabel ? String(item.displayRateBaseLabel) : '';
		const baseCount = Number(item.displayRateBaseCount);
		const titleParts = [];
		if (label) titleParts.push(label);
		if (baseLabel && Number.isFinite(baseCount)) titleParts.push(`${baseLabel} ${baseCount}`);
		const title = titleParts.join(' / ');
		if (Number.isFinite(rate)) {
			return `
        <span class="scanner-stage-meta" title="${this.escapeHtml(title)}">
          <span class="scanner-stage-rate">${this.escapeHtml(this.formatExecutionRate(rate))}</span>
          <span class="scanner-stage-basis">${this.escapeHtml(label || '占比')}</span>
        </span>
      `;
		}
		return `
      <span class="scanner-stage-meta is-count-only" title="${this.escapeHtml(title)}">
        <span class="scanner-stage-basis">${this.escapeHtml(label || '事件数')}</span>
      </span>
    `;
	}

	renderGateStatGrid(elementId, rows, emptyLabel) {
		const el = document.getElementById(elementId);
		if (!el) return;
		el.innerHTML = rows.length
			? rows
					.slice(0, 6)
					.map((item) => {
						const label = String(item.label || '-');
						return `
          <div class="stat-row">
            <span class="stat-label scanner-gate-text" title="${this.escapeHtml(label)}">${this.escapeHtml(label)}</span>
            <span class="stat-val">${Number(item.count || 0)}</span>
          </div>
        `;
					})
					.join('')
			: `<div class="stat-row"><span class="stat-label">${this.escapeHtml(emptyLabel)}</span><span class="stat-val">暂无数据</span></div>`;
	}

	renderLifecycleCosts(report, afterFunding) {
		const target = document.getElementById('scanner-lifecycle-before-funding');
		if (!target) return;
		if (!report) {
			target.textContent = '收益与回撤数据不可用，请刷新漏斗。';
			return;
		}
		if (!report.byEnvironment.length) {
			target.textContent = report.unscopedClosed ? `账户未知的已平仓 ${report.unscopedClosed} 笔，无法计算账户收益与回撤。` : '所选窗口暂无可归属到账户的已平仓记录。';
			return;
		}
		const origins = {quantRegular: '常规量化', quantCadence: '节奏验证', scanner: '扫描', other: '其他', unknown: '归属未知'};
		const amount = value => Number.isFinite(value) ? value.toFixed(4) : '—';
		const count = value => Number.isSafeInteger(value) && value >= 0 ? value : '—';
		const fundedAccounts = new Map((afterFunding?.byEnvironment ?? []).map(account => [account.environment, account]));
		const row = (account, label, metrics, funded) => `<tr><td>${this.escapeHtml(account)}</td><th scope="row">${label}</th><td>${count(metrics.verified)} / ${count(metrics.closed)}</td><td>${amount(metrics.grossUsdt)}</td><td>${amount(metrics.feeUsdt)}</td><td>${amount(metrics.netBeforeFundingUsdt)}</td><td>${amount(metrics.maxRealizedDrawdownUsdt)}</td><td>${funded ? `${count(funded.verified)} / ${count(funded.closed)}` : '—'}</td><td>${amount(funded?.netUsdt)}</td><td>${amount(funded?.maxRealizedDrawdownUsdt)}</td></tr>`;
		const rows = report.byEnvironment.flatMap(({environment, total, byOrigin}) => {
			const [exchange, network, account] = environment.split(':');
			const label = `${exchange} · ${network === 'live' ? '正式盘' : '测试网'} · ${account.slice(-6)}`;
			const funded = fundedAccounts.get(environment);
			return [row(label, '合计', total, funded?.total), ...Object.entries(origins).map(([key, name]) => row(label, name, byOrigin[key], funded?.byOrigin[key]))];
		});
		target.innerHTML = `<table class="cyber-table"><caption>已实现收益与回撤（USDT），金额按各列已核验仓位计算。账户未知的已平仓 ${count(report.unscopedClosed)} 笔。</caption><thead><tr><th>账户</th><th>来源</th><th>成交已核验 / 已平仓</th><th>毛盈亏</th><th>双边手续费</th><th>资金费前盈亏</th><th>资金费前最大回撤</th><th>资金费已核验 / 已平仓</th><th>资金费后盈亏</th><th>资金费后最大回撤</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
	}

	renderExecutionFunnel(funnel = {}) {
		this.renderLifecycleCosts(funnel.historicalEntries?.beforeFunding, funnel.historicalEntries?.afterFunding);
		const quantSummary = document.getElementById('quant-signal-cohort-summary');
		if (quantSummary) {
			const quant = funnel.quantSignalCohort;
			quantSummary.textContent = quant ? `量化信号队列：${quant.signalCount} 个信号，${quant.signalsWithRecordedEntry} 个关联账本开仓、${quant.terminalZeroFill} 个终态零成交、${quant.executionUnresolved} 个执行待核验、${quant.noLinkedOrder} 个无关联订单、${quant.ambiguous} 个关联有歧义。无关联不代表拒绝，零成交不计为仓位或亏损。信号状态仅反映读取快照，不能还原历史拦截状态。` : '量化信号队列不可用';
		}
		const cohortSummary = document.getElementById('scanner-signal-cohort-summary');
		if (cohortSummary) {
			const cohort = funnel.scannerSignalCohort;
			cohortSummary.textContent = cohort
				? `扫描信号队列：${cohort.signalCount} 个信号，${cohort.signalsWithRecordedEntry} 个通过中期候选关联到开仓，${cohort.candidateOnly} 个仅关联候选，${cohort.noLinkedCandidate} 个未关联候选，${cohort.ambiguous} 个关联有歧义。结果观察至 ${new Date(cohort.window.outcomesUntil).toLocaleString()}。未关联不等于拒绝；此队列不覆盖量化或无候选直开链路。下方事件比例不是队列转化率。`
				: '信号队列不可用；下方为活动事件统计，不能解释为信号转化率。';
		}
		const coverageTable = document.getElementById('scanner-funnel-coverage-table');
		if (coverageTable) {
			const rows = funnel.coverage?.sourceWatermarks;
			const statusLabels = {read: '读取成功', missing: '来源不存在', failed: '读取失败'};
			coverageTable.innerHTML = Array.isArray(rows) ? `<table><thead><tr><th>记录来源</th><th>状态</th><th>保留条数</th><th>最早时间（UTC）</th><th>最新时间（UTC）</th><th>无效时间</th></tr></thead><tbody>${rows.map(row => `<tr><td>${this.escapeHtml(row.source)}</td><td>${this.escapeHtml(statusLabels[row.status] || '未知')}</td><td>${row.retainedRows == null ? '未知' : this.escapeHtml(String(row.retainedRows))}</td><td>${this.escapeHtml(row.firstRetainedAt || '未知')}</td><td>${this.escapeHtml(row.lastRetainedAt || '未知')}</td><td>${row.invalidTimestampRows == null ? '未知' : this.escapeHtml(String(row.invalidTimestampRows))}</td></tr>`).join('')}</tbody></table>` : '此响应未提供保留范围，历史完整性未知';
		}
		const totals = funnel.totals || {};
		const unique = funnel.uniqueTotals || {};
		const summary = document.getElementById('scanner-execution-funnel-summary');
		if (summary) {
			const events = Number(totals.events || 0);
			const signals = Number(unique.signals || 0);
			const positionCycleCandidates = Number(unique.positionCycleCandidates || 0);
			const orders = Number(unique.orders || 0);
			const coverage = funnel.coverage;
			const missing = [...(coverage?.missingSources || []), ...(coverage?.failedSources || [])];
			const status = coverage?.complete === false ? `数据不完整（${missing.join('、')}），以下为已读取部分：` : '';
			const history = funnel.historicalEntries;
			const historyText = history ? ` / 独立账本统计：期内新开仓 ${history.openedLifecycleCount}（扫描 ${history.byOwner.scanner}、量化 ${history.byOwner.quant}、未知 ${history.byOwner.unknown}；仅聚合账本 ${history.aggregateOnlyLifecycleCount}）/ 期末仍持有 ${history.openAtWindowEnd}（不按事件路由和原因筛选）` : ' / 历史开仓数据不可用';
			summary.textContent = `${status}事件 ${events} / 唯一信号 ${signals} / 真实中长期候选 ${positionCycleCandidates} / 唯一订单 ${orders}${historyText}`;
		}
		const stagesEl = document.getElementById('scanner-execution-funnel-stages');
		const stages = Array.isArray(funnel.stages) ? funnel.stages : [];
		if (stagesEl) {
			const visibleStages = stages.filter((item) => item.stage !== 'candidate' || Number(item.count || 0) > 0);
			stagesEl.innerHTML = visibleStages.length
				? visibleStages
						.map(
							(item) => {
								const stageLabel = item.stage === 'position_cycle' ? '中长期路由事件' : item.label || item.stage || '-';
								return `
          <div class="stat-row scanner-stage-cell">
            <span class="scanner-stage-head">
              <span class="stat-label">${this.escapeHtml(stageLabel)}</span>
              <span class="scanner-stage-count">${Number(item.count || 0)} 事件</span>
            </span>
            ${this.renderExecutionStageMeta(item)}
          </div>
        `;
							},
						)
						.join('')
				: '<div class="stat-row"><span class="stat-label">漏斗状态</span><span class="stat-val">暂无数据</span></div>';
		}
		const routesEl = document.getElementById('scanner-execution-funnel-routes');
		const routes = Array.isArray(funnel.routes) ? funnel.routes : [];
		const reasons = Array.isArray(funnel.reasonCodes) ? funnel.reasonCodes : [];
		if (routesEl) {
			const routeRows = routes.slice(0, 4).map((item) => ({
				label: item.label || item.route || '-',
				count: item.count,
			}));
			const reasonRows = reasons.slice(0, 4).map((item) => ({
				label: item.label || item.reasonCode || '-',
				count: item.count,
			}));
			const rows = [...routeRows, ...reasonRows];
			routesEl.innerHTML = rows.length
				? rows
						.map(
							(item) => `
          <div class="stat-row">
            <span class="stat-label" title="${this.escapeHtml(item.label)}">${this.escapeHtml(item.label)}</span>
            <span class="stat-val">${Number(item.count || 0)}</span>
          </div>
        `,
						)
						.join('')
				: '<div class="stat-row"><span class="stat-label">路由分布</span><span class="stat-val">暂无数据</span></div>';
		}
		const gateEvents = funnel.gateEvents || {};
		const gateStageActions = Array.isArray(gateEvents.byStageAction) ? gateEvents.byStageAction : [];
		this.renderGateStatGrid(
			'scanner-gate-stage-actions',
			gateStageActions.map((item) => ({
				label: item.label || `${item.stageLabel || this.formatGateStage(item.stage)} / ${item.actionLabel || this.formatGateAction(item.action)}`,
				count: item.count,
			})),
			'阶段/动作',
		);
		const gateRiskFamilies = Array.isArray(gateEvents.byRiskFamily) ? gateEvents.byRiskFamily : [];
		this.renderGateStatGrid(
			'scanner-gate-risk-families',
			gateRiskFamilies.map((item) => ({
				label: item.label || this.formatGateRiskFamily(item.riskFamily),
				count: item.count,
			})),
			'风险族',
		);
		const gateGradeFlow = Array.isArray(gateEvents.originalToEffectiveGrade) ? gateEvents.originalToEffectiveGrade : [];
		this.renderGateStatGrid(
			'scanner-gate-grade-flow',
			gateGradeFlow.map((item) => ({
				label: `${item.originalGrade || '-'} -> ${item.effectiveGrade || '-'}`,
				count: item.count,
			})),
			'等级流转',
		);
		const gateTbody = document.getElementById('scanner-gate-events-body');
		const recentGateEvents = Array.isArray(gateEvents.recent) ? gateEvents.recent : [];
		if (gateTbody) {
			gateTbody.innerHTML = recentGateEvents.length
				? recentGateEvents
						.slice(0, 60)
						.map((item) => {
							const reason = item.reasonLabel || item.reasonCode || '-';
							const families = Array.isArray(item.riskFamilies) && item.riskFamilies.length
								? (Array.isArray(item.riskFamilyLabels) && item.riskFamilyLabels.length ? item.riskFamilyLabels : item.riskFamilies.map((family) => this.formatGateRiskFamily(family))).join(', ')
								: '-';
							const stageLabel = item.stageLabel || this.formatGateStage(item.stage);
							const gateLabel = item.gateIdLabel || item.gateId || '-';
							const actionLabel = item.actionLabel || this.formatGateAction(item.action);
							const gradeFlow = `${item.originalGrade || '-'} -> ${item.effectiveGrade || '-'}`;
							return `
          <tr>
            <td>${this.escapeHtml(this.formatTime(item.createdAt))}</td>
            <td title="${this.escapeHtml(item.stage || '-')}">${this.escapeHtml(stageLabel)}</td>
            <td title="${this.escapeHtml(item.gateId || '-')}"><span class="scanner-gate-text">${this.escapeHtml(gateLabel)}</span></td>
            <td title="${this.escapeHtml(item.action || '-')}">${this.escapeHtml(actionLabel)}</td>
            <td>${this.escapeHtml(item.symbol || '-')}</td>
            <td>${this.escapeHtml(this.formatExecutionDirection(item.side))}</td>
            <td>${this.escapeHtml(gradeFlow)}</td>
            <td title="${this.escapeHtml(item.reasonCode || '-')}"><span class="scanner-gate-text">${this.escapeHtml(reason)}</span></td>
            <td title="${this.escapeHtml(Array.isArray(item.riskFamilies) ? item.riskFamilies.join(', ') : '-')}"><span class="scanner-gate-text">${this.escapeHtml(families)}</span></td>
          </tr>
        `;
						})
						.join('')
				: '<tr><td colspan="9" style="text-align:center;">暂无 Gate 事件</td></tr>';
		}
		const linkMode = document.getElementById('scanner-execution-funnel-linkmode');
		if (linkMode) linkMode.textContent = `关联方式 ${this.formatExecutionLinkMode(funnel.linkMode || 'symbol_time_window')}`;
		const tbody = document.getElementById('scanner-execution-funnel-body');
		const events = Array.isArray(funnel.recentEvents) ? funnel.recentEvents : [];
		if (tbody) {
			tbody.innerHTML = events.length
				? events
						.slice(0, 80)
						.map((item) => {
							const score = Number.isFinite(Number(item.score)) ? Number(item.score).toFixed(2) : '-';
							const reasonTitle = [item.reasonCode, item.detail?.reason || item.detail?.decision].filter(Boolean).join('：');
							return `
          <tr>
            <td>${this.escapeHtml(this.formatTime(item.createdAt))}</td>
            <td>${this.escapeHtml(item.stageLabel || item.stage || '-')}</td>
            <td>${this.escapeHtml(item.symbol || '-')}</td>
            <td>${this.escapeHtml(item.grade || '-')}</td>
            <td>${this.escapeHtml(this.formatExecutionDirection(item.direction))}</td>
            <td title="${this.escapeHtml(item.route || '-')}">${this.escapeHtml(item.routeLabel || item.route || '-')}</td>
            <td title="${this.escapeHtml(reasonTitle)}">${this.escapeHtml(item.reasonLabel || item.reasonCode || '-')}</td>
            <td class="mono">${this.escapeHtml(score)}</td>
          </tr>
        `;
						})
						.join('')
				: '<tr><td colspan="8" style="text-align:center;">暂无执行漏斗事件</td></tr>';
		}
	}

	formatForwardRegime(regime) {
		const key = String(regime || '').trim();
		const map = {
			trend_up: '上涨趋势',
			trend_down: '下跌趋势',
			range: '震荡区间',
			breakout: '突破行情',
			fake_breakout_risk: '假突破风险',
			high_volatility: '高波动',
			low_liquidity: '低流动性',
			unclear: '不明确',
		};
		return map[key] || key || '-';
	}

	getForwardRegimeKeys() {
		return ['range', 'trend_up', 'trend_down', 'breakout', 'fake_breakout_risk', 'high_volatility', 'low_liquidity', 'unclear'];
	}

	renderForwardRegimeThresholdEditor(thresholds = {}) {
		const grid = document.getElementById('forward-regime-thresholds-grid');
		if (!grid) return;
		const keys = this.getForwardRegimeKeys();
		const header = `
      <div class="forward-regime-header">
        <div class="stat-label">行情状态</div>
        <div class="stat-label">最低胜率</div>
        <div class="stat-label">最低RR</div>
        <div class="stat-label">最大不确定性</div>
      </div>
    `;
		const rows = keys
			.map((key) => {
				const t = thresholds[key] || {};
				return `
        <div class="forward-regime-row">
          <div class="forward-regime-name mono">${this.formatForwardRegime(key)}</div>
          <div class="forward-regime-field">
            <span class="stat-label">最低胜率</span>
            <input data-forward-regime="${key}" data-threshold-key="minWinProbability" type="number" class="cyber-input" min="0" max="1" step="0.01" value="${t.minWinProbability ?? ''}" placeholder="继承全局">
          </div>
          <div class="forward-regime-field">
            <span class="stat-label">最低RR</span>
            <input data-forward-regime="${key}" data-threshold-key="minRiskReward" type="number" class="cyber-input" min="0" step="0.05" value="${t.minRiskReward ?? ''}" placeholder="继承全局">
          </div>
          <div class="forward-regime-field">
            <span class="stat-label">最大不确定性</span>
            <input data-forward-regime="${key}" data-threshold-key="maxUncertainty" type="number" class="cyber-input" min="0" max="1" step="0.01" value="${t.maxUncertainty ?? ''}" placeholder="继承全局">
          </div>
        </div>
      `;
			})
			.join('');
		grid.innerHTML = header + rows;
	}

	collectForwardRegimeThresholds() {
		const result = {};
		const inputs = document.querySelectorAll('[data-forward-regime][data-threshold-key]');
		inputs.forEach((input) => {
			const regime = input.getAttribute('data-forward-regime');
			const key = input.getAttribute('data-threshold-key');
			const raw = String(input.value || '').trim();
			if (!regime || !key || raw === '') return;
			const value = Number.parseFloat(raw);
			if (!Number.isFinite(value)) return;
			if (!result[regime]) result[regime] = {};
			result[regime][key] = value;
		});
		return result;
	}

	applyForwardRegimeRecommendation(regime, recommendation) {
		if (!regime || !recommendation) return;
		const mapping = {
			minWinProbability: recommendation.suggestedMinWinProbability,
			minRiskReward: recommendation.suggestedMinRiskReward,
			maxUncertainty: recommendation.suggestedMaxUncertainty,
		};
		let applied = 0;
		for (const [key, value] of Object.entries(mapping)) {
			if (value === undefined || value === null || !Number.isFinite(Number(value))) continue;
			const input = document.querySelector(`[data-forward-regime="${CSS.escape(regime)}"][data-threshold-key="${key}"]`);
			if (input) {
				input.value = String(Number(value));
				applied++;
			}
		}
		if (applied > 0) {
			const thresholds = this.collectForwardRegimeThresholds();
			const regimeEl = document.getElementById('forward-regime-thresholds');
			if (regimeEl) regimeEl.value = JSON.stringify(thresholds, null, 2);
			this.showToast('SCANNER', `已填入${this.formatForwardRegime(regime)}建议，保存聚合器配置后生效`, 'success');
		} else {
			this.showToast('SCANNER', '该分组暂无可应用的阈值建议', 'info');
		}
	}

	async updateForwardCalibration(forwardWait = 0, forwardBlocked = 0) {
		const now = Date.now();
		this.updateForwardCalibrationSummary(forwardWait, forwardBlocked, this._forwardCalibrationHitRateText || '--');
		if (this._forwardCalibrationLoading) return;
		if (now - this._forwardCalibrationLastLoad < 30000) return;
		this._forwardCalibrationLoading = true;
		this._forwardCalibrationLastLoad = now;
		try {
			const response = await fetch('/api/scanner/forward-calibration?pageSize=500');
			const data = await response.json();
			if (!data.success) return;
			this._forwardCalibrationLastLoad = Date.now();
			const summary = data.summary || {};
			const total = Number(summary.total || 0);
			const hitRateText = (summary.protocolScope === 'legacy_unverified' ? '旧协议：' : '') + this.formatLegacyForwardMetric(summary,'successRate','success',1,100);
			this._forwardCalibrationHitRateText = hitRateText;
			this.updateElement('scanner-forward-hit-rate', hitRateText);
			this.updateForwardCalibrationSummary(forwardWait, forwardBlocked, hitRateText);
			this.updateElement('scanner-forward-avg-return',this.formatLegacyForwardMetric(summary,'avgReturnPct','returnPct'));
			this.updateElement('scanner-forward-path',`${this.formatLegacyForwardMetric(summary,'avgMfePct','mfePct')} / ${this.formatLegacyForwardMetric(summary,'avgMaePct','maePct')}`);
			const rec = summary.recommendation || {};
			const parts = [];
			if (rec.suggestedMinWinProbability !== undefined) parts.push(`胜率≥${(Number(rec.suggestedMinWinProbability) * 100).toFixed(1)}%`);
			if (rec.suggestedMinRiskReward !== undefined) parts.push(`RR≥${Number(rec.suggestedMinRiskReward).toFixed(2)}`);
			if (rec.suggestedMaxUncertainty !== undefined) parts.push(`不确定≤${Number(rec.suggestedMaxUncertainty).toFixed(2)}`);
			const prefix = rec.confidence ? `${rec.confidence}: ` : '';
			this.updateElement('scanner-forward-advice', total > 0 ? `${prefix}${parts.length ? parts.join(' / ') : rec.notes?.[0] || '保持'}` : '--');
			await this.updateSymbolRegimeValidation();
		} catch {
		} finally {
			this._forwardCalibrationLoading = false;
		}
	}

	async updateSymbolRegimeValidation() {
		const now = Date.now();
		if (this._symbolRegimeValidationLoading) return;
		if (now - this._symbolRegimeValidationLastLoad < 60000) return;
		this._symbolRegimeValidationLoading = true;
		this._symbolRegimeValidationLastLoad = now;
		try {
			const response = await fetch('/api/scanner/forward-symbol-regime-validation?pageSize=1000');
			const data = await response.json();
			if (!data.success) return;
			this._symbolRegimeValidationLastLoad = Date.now();
			this.forwardValidationBuckets = Array.isArray(data.validation?.buckets) ? data.validation.buckets : [];
			this.renderSymbolRegimeValidation();
		} catch {
		} finally {
			this._symbolRegimeValidationLoading = false;
		}
	}

	getFilteredSymbolRegimeBuckets() {
		const filters = this.forwardValidationFilters || {};
		const symbol = String(filters.symbol || '')
			.trim()
			.toUpperCase();
		const regime = String(filters.regime || '').trim();
		const confidence = String(filters.confidence || '').trim();
		const filtered = (this.forwardValidationBuckets || []).filter((bucket) => {
			const bucketSymbol = String(bucket.symbol || '').toUpperCase();
			if (symbol && !bucketSymbol.includes(symbol)) return false;
			if (regime && String(bucket.regime || '') !== regime) return false;
			if (confidence && String(bucket.confidence || '') !== confidence) return false;
			return true;
		});
		return filters.mergeSymbol === false ? filtered : this.mergeSymbolRegimeBuckets(filtered);
	}

	getForwardBucketRank(bucket) {
		const confidenceRank = { high: 3, medium: 2, low: 1 };
		const confidence = confidenceRank[String(bucket.confidence || 'low')] || 0;
		const hasAdvice =
			bucket.recommendation &&
			(bucket.recommendation.suggestedMinWinProbability !== undefined || bucket.recommendation.suggestedMinRiskReward !== undefined || bucket.recommendation.suggestedMaxUncertainty !== undefined)
				? 1
				: 0;
		return [confidence, hasAdvice, Number(bucket.total || 0), Number(bucket.avgReturnPct || 0), Number(bucket.successRate || 0)];
	}

	isForwardBucketBetter(next, current) {
		const a = this.getForwardBucketRank(next);
		const b = this.getForwardBucketRank(current);
		for (let i = 0; i < a.length; i++) {
			if (a[i] !== b[i]) return a[i] > b[i];
		}
		return false;
	}

	mergeSymbolRegimeBuckets(buckets) {
		const bySymbol = new Map();
		const counts = new Map();
		for (const bucket of buckets) {
			const symbol = String(bucket.symbol || '-');
			counts.set(symbol, (counts.get(symbol) || 0) + 1);
			const current = bySymbol.get(symbol);
			if (!current || this.isForwardBucketBetter(bucket, current)) {
				bySymbol.set(symbol, { ...bucket });
			}
		}
		for (const [symbol, count] of counts.entries()) {
			const current = bySymbol.get(symbol);
			if (current) current._mergedRegimeCount = count;
		}
		return Array.from(bySymbol.values());
	}

	renderSymbolRegimeValidation() {
		const body = document.getElementById('scanner-symbol-regime-validation');
		if (!body) return;

		const buckets = this.getFilteredSymbolRegimeBuckets();
		const pageSize = Math.max(1, Number(this.forwardValidationFilters?.pageSize || 8));
		const pageCount = Math.max(1, Math.ceil(buckets.length / pageSize));
		this.forwardValidationPage = Math.min(Math.max(1, this.forwardValidationPage || 1), pageCount);
		const start = (this.forwardValidationPage - 1) * pageSize;
		const pageItems = buckets.slice(start, start + pageSize);

		const pageInfo = document.getElementById('forward-validation-page-info');
		const prevBtn = document.getElementById('forward-validation-prev');
		const nextBtn = document.getElementById('forward-validation-next');
		if (pageInfo) pageInfo.textContent = `第 ${this.forwardValidationPage} / ${pageCount} 页，共 ${buckets.length} 条`;
		if (prevBtn) prevBtn.disabled = this.forwardValidationPage <= 1;
		if (nextBtn) nextBtn.disabled = this.forwardValidationPage >= pageCount;

		if (pageItems.length === 0) {
			body.innerHTML = '<tr><td colspan="8" class="text-dim" style="text-align:center;">暂无匹配的校验数据</td></tr>';
			return;
		}

		body.innerHTML = pageItems
			.map((b) => {
				const hit = this.formatLegacyForwardMetric(b,'successRate','success',1,100);
				const ret = this.formatLegacyForwardMetric(b,'avgReturnPct','returnPct');
				const path = `${this.formatLegacyForwardMetric(b,'avgMfePct','mfePct')} / ${this.formatLegacyForwardMetric(b,'avgMaePct','maePct')}`;
				const rec = b.recommendation || {};
				const advice = [];
				if (rec.suggestedMinWinProbability !== undefined) advice.push(`胜率≥${(Number(rec.suggestedMinWinProbability) * 100).toFixed(1)}%`);
				if (rec.suggestedMinRiskReward !== undefined) advice.push(`RR≥${Number(rec.suggestedMinRiskReward).toFixed(2)}`);
				if (rec.suggestedMaxUncertainty !== undefined) advice.push(`不确定≤${Number(rec.suggestedMaxUncertainty).toFixed(2)}`);
				const adviceText = advice.length ? advice.join(' / ') : Array.isArray(rec.notes) && rec.notes[0] ? rec.notes[0] : '保持';
				const canApply = advice.length > 0 && b.confidence !== 'low';
				const applyBtn = canApply
					? `<button class="cyber-btn" data-action="apply-regime-recommendation" data-regime="${b.regime}" data-recommendation="${encodeURIComponent(JSON.stringify(rec))}" style="padding:3px 8px; margin-left:6px;">填入该状态</button>`
					: '';
				return `<tr>
        <td class="mono">${b.symbol || '-'}</td>
        <td>${this.formatForwardRegime(b.regime)}${b._mergedRegimeCount > 1 ? `<span class="text-dim"> +${b._mergedRegimeCount - 1}</span>` : ''}</td>
        <td class="mono">${Number(b.total || 0)}</td>
        <td class="mono">${hit}</td>
        <td class="mono">${ret}</td>
        <td class="mono">${path}</td>
        <td>${b.confidence || 'low'}</td>
        <td>${adviceText}${applyBtn}</td>
      </tr>`;
			})
			.join('');
	}

	/**
	 * 加载过滤器列表
	 */
	async loadFilters(options = {}) {
		const now = Date.now();
		const force = options.force === true;
		if (!force && options.silent && this._lastFiltersLoadAt && now - this._lastFiltersLoadAt < 60000) return;
		try {
			const response = await fetch('/api/scanner/filters');
			const data = await response.json();

			if (!data.success) {
				console.error('获取过滤器列表失败:', data.error);
				return;
			}

			try {
				this.filterNameMap = {};
				(data.filters || []).forEach((f) => {
					this.filterNameMap[f.id] = f.name;
				});
			} catch {}
			this._lastFiltersLoadAt = Date.now();
			this.renderFilters(data.filters);
		} catch (error) {
			console.error('加载过滤器失败:', error);
		}
	}

	/**
	 * 渲染过滤器列表（卡片栅格）
	 */
	renderFilters(filters) {
		const container = document.getElementById('scanner-filters-container');
		if (!container) return;
		this._filters = Array.isArray(filters) ? filters : [];
		if (this._filters.length === 0) {
			container.innerHTML = '<div class="mono text-dim" style="text-align: center; padding: 20px;">暂无过滤器</div>';
			return;
		}
		const cards = this._filters
			.map((f) => {
				const enabledTag = f.enabled ? '<span class="tag tag-enabled">启用</span>' : '<span class="tag tag-disabled">禁用</span>';
				const toggleText = f.enabled ? '禁用' : '启用';
				const toggleClass = f.enabled ? 'btn-danger' : 'btn-success';
				const paramsSummary = this.renderParamSummary(f);
				const cardStateClass = f.enabled ? 'enabled' : 'disabled';
				return `
        <div class="filter-card ${cardStateClass}" onclick="window.scannerManager.openFilterModal('${f.id}')">
          <div class="card-header">
            <div class="card-header-info">
              <div class="card-title-row">
                <span class="card-title">${this.filterNameMap[f.id] || (this.defaultFilterNameMap ? this.defaultFilterNameMap[f.id] : undefined) || f.name || f.id}</span>
                ${enabledTag}
              </div>
              <span class="card-meta">ID: ${f.id}</span>
            </div>
            <div class="card-header-action">
              <button class="cyber-btn ${toggleClass} btn-sm" onclick="event.stopPropagation(); window.scannerManager.toggleFilter('${f.id}', ${f.enabled})">${toggleText}</button>
            </div>
          </div>
          <div class="stat-row">
            <span class="stat-label">权重</span>
            <span class="stat-val highlight">${typeof f.weight === 'number' ? f.weight : '-'}</span>
          </div>
          <div class="card-body">
            <div class="section-label">参数概览</div>
            ${paramsSummary}
          </div>
        </div>
      `;
			})
			.join('');
		container.innerHTML = `<div class="filter-card-grid">${cards}</div>`;
	}

	renderParamSummary(filter) {
		const params = filter.params || {};
		const schema = filter.schema || [];
		const rows = schema.length > 0 ? schema.map((s) => ({ key: s.key, label: s.label || s.key })) : Object.keys(params).map((k) => ({ key: k, label: k }));
		const maxShow = 6;
		const items = rows
			.slice(0, maxShow)
			.map((r) => {
				const v = params[r.key];
				const val = v === undefined ? '' : typeof v === 'number' ? Number(v).toString() : String(v);
				return `<div class="param-item">${r.label}: <span class="val">${val}</span></div>`;
			})
			.join('');
		const more = rows.length > maxShow ? `<div class="mono text-dim" style="font-size:0.75rem;">... 还有 ${rows.length - maxShow} 项</div>` : '';
		return `<div>${items}${more}</div>`;
	}

	/**
	 * 渲染过滤器参数
	 */
	renderFilterParamForm(filter) {
		const params = filter.params || {};
		const schema = filter.schema || [];
		const rows =
			schema.length > 0
				? schema
				: Object.keys(params).map((k) => ({
						key: k,
						label: k,
						type: typeof params[k] === 'number' ? 'number' : typeof params[k] === 'boolean' ? 'boolean' : 'string',
						default: params[k],
					}));
		return `
      <div id="filter-form-${filter.id}" style="display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap:10px;">
        ${rows.map((s) => this.renderParamInput(filter.id, s, params[s.key])).join('')}
      </div>
    `;
	}

	renderParamInput(filterId, schema, currentValue) {
		const id = `filter-${filterId}-${schema.key}`;
		const label = this.escapeHtml(schema.label || schema.key);
		const help = this.escapeHtml(schema.description || `${schema.label || schema.key}：该过滤器的参数；默认值 ${schema.default ?? '未提供'}。`);
		const type = schema.type || 'string';
		const val = currentValue !== undefined ? currentValue : schema.default;
		if (type === 'number') {
			const min = schema.min !== undefined ? `min="${schema.min}"` : '';
			const max = schema.max !== undefined ? `max="${schema.max}"` : '';
			const step = schema.step !== undefined ? `step="${schema.step}"` : 'step="0.1"';
			return `<label class="cfg-item" title="${help}"><span class="stat-label">${label}</span><input id="${id}" type="number" class="cyber-input" ${min} ${max} ${step} value="${val}"></label>`;
		}
		if (type === 'boolean') {
			const checked = String(val) === 'true' || val === true ? 'checked' : '';
			return `<label class="cfg-item cfg-item-inline" title="${help}"><span class="stat-label">${label}</span><input id="${id}" type="checkbox" ${checked}></label>`;
		}
		if (type === 'select') {
			const opts = (schema.options || []).map((o) => `<option value="${o.value}" ${String(o.value) === String(val) ? 'selected' : ''}>${o.label}</option>`).join('');
			return `<label class="cfg-item" title="${help}"><span class="stat-label">${label}</span><select id="${id}" class="cyber-input">${opts}</select></label>`;
		}
		return `<label class="cfg-item" title="${help}"><span class="stat-label">${label}</span><input id="${id}" type="text" class="cyber-input" value="${val}"></label>`;
	}

	renderFilterEditForm(filter) {
		const weightId = `filter-${filter.id}-weight`;
		const weightVal = typeof filter.weight === 'number' ? filter.weight : 0;
		return `
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap:10px; margin-bottom:10px;">
        <label class="cfg-item" title="过滤器对综合评分的权重，0～1；数值越大贡献越高。保存后影响后续信号评分。"><span class="stat-label">权重(0-1)</span><input id="${weightId}" type="number" class="cyber-input" min="0" max="1" step="0.01" value="${weightVal}"></label>
      </div>
      ${this.renderFilterParamForm(filter)}
    `;
	}

	async saveFilterParams(filterId) {
		try {
			// 重新获取以获得 schema
			const resp = await fetch('/api/scanner/filters');
			const data = await resp.json();
			const filter = (data.filters || []).find((f) => f.id === filterId);
			if (!filter) {
				this.showToast('ERROR', '未找到过滤器', 'error');
				return;
			}
			const schema = filter.schema || [];
			const params = {};
			const rows =
				schema.length > 0
					? schema
					: Object.keys(filter.params).map((k) => ({
							key: k,
							type: typeof filter.params[k],
						}));
			for (const s of rows) {
				const id = `filter-${filterId}-${s.key}`;
				const el = document.getElementById(id);
				if (!el) continue;
				let v;
				if (s.type === 'number') v = Number.parseFloat(el.value);
				else if (s.type === 'boolean') v = el.checked;
				else v = el.value;
				params[s.key] = v;
			}
			// 读取权重编辑值
			let weight = filter.weight;
			try {
				const wEl = document.getElementById(`filter-${filterId}-weight`);
				if (wEl) weight = Number.parseFloat(wEl.value);
			} catch {}
			const response = await fetch(`/api/scanner/filters/${filterId}`, {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates: { params, weight } }),
			});
			const res = await response.json();
			if (!res.success) {
				this.showToast('ERROR', '保存失败: ' + (res.message || '未知错误'), 'error');
				return;
			}
			this.showToast('SCANNER', '参数已保存并生效', 'success');
			await this.loadFilters();
		} catch (e) {
			console.error('保存过滤器参数失败:', e);
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
		}
	}

	openFilterModal(filterId) {
		try {
			const filter = (this._filters || []).find((f) => f.id === filterId);
			if (!filter) return;
			const modal = document.getElementById('filter-config-modal');
			const title = document.getElementById('filter-config-title');
			const meta = document.getElementById('filter-config-meta');
			const form = document.getElementById('filter-config-form');
			if (title) title.textContent = filter.name || '过滤器配置';
			if (meta) meta.textContent = `ID: ${filter.id}  权重: ${filter.weight}`;
			if (form) form.innerHTML = this.renderFilterEditForm(filter);
			const cancelBtn = document.getElementById('filter-config-cancel');
			const saveBtn = document.getElementById('filter-config-save');
			const onCancel = () => {
				modal?.classList.remove('show');
				cleanup();
			};
			const onSave = async () => {
				await this.saveFilterParams(filterId);
				modal?.classList.remove('show');
				cleanup();
			};
			const cleanup = () => {
				try {
					cancelBtn?.removeEventListener('click', onCancel);
				} catch {}
				try {
					saveBtn?.removeEventListener('click', onSave);
				} catch {}
			};
			cancelBtn?.addEventListener('click', onCancel, { once: true });
			saveBtn?.addEventListener('click', onSave, { once: true });
			modal?.classList.add('show');
		} catch {}
	}

	/**
	 * 中文注释：返回批量预设的参数映射（按过滤器ID）
	 * 说明：仅设置关键参数，未改动权重；合法区间以后端校验为准
	 *
	 * 新增预设（2025-12-08）：
	 * - balanced: 平衡型（日常推荐）- 与优化后的止盈止损配合
	 * - ultra_conservative: 极稳健型（Testnet测试）- 最严格的信号质量要求
	 * - adaptive_intraday: 自适应日内型 - 比激进稍温和，适合波动市场
	 */
	getFilterPresets() {
		/** @type {Record<string, { label:string, description:string, paramsByFilter: Record<string, Record<string, any>> }>} */
		const presets = {
			// 震荡防守型：针对低 ADX、低实时量比、方向频繁反转的横盘行情，优先过滤假突破和小脉冲。
			anti_chop: {
				label: '震荡防守型（推荐测试）',
				description: '专门压制横盘震荡里的反复开仓。提高量能、突破、均线和持仓量确认门槛，降低盘口、单K形态等短噪声权重。',
				paramsByFilter: {
					momentum_surge: {
						timeWindow: '15m',
						priceChangeThreshold: 2.2,
						volumeMultiplier: 3.2,
						direction: 'both',
						requireVolume: true,
						weight: 0.72,
					},
					breakout: {
						lookbackPeriod: 30,
						breakoutThreshold: 0.9,
						volumeConfirmation: true,
						volumeMultiplier: 3.0,
						weight: 0.68,
					},
					bollinger_squeeze_breakout: {
						timeframe: '15m',
						period: 20,
						k: 2,
						squeezeThreshold: 0.04,
						squeezeLookback: 14,
						breakoutPct: 1.1,
						minExpansionPct: 30,
						direction: 'auto',
						requireVolume: true,
						volumeRatioThreshold: 3.0,
						dataSource: 'aggregated',
						fetchLimit: 120,
						weight: 0.7,
					},
					macd_cross: {
						minMacdAbs: 0.004,
						direction: 'both',
						requireStrength: true,
						minStrength: 0.0028,
						requireVolume: true,
						volumeMultiplier: 3.0,
						weight: 0.45,
					},
					volume_ratio: {
						timeWindow: '15m',
						ratioThreshold: 3.2,
						priceChangeMin: 0.8,
						weight: 0.7,
					},
					open_interest_anomaly: {
						timeWindow: '15m',
						oiIncreasePctThreshold: 12,
						minVolumeRatio: 2.4,
						priceConfirmPct: 0.9,
						fundingBiasEnabled: true,
						requireVolume: true,
						bufferLength: 120,
						weight: 0.75,
					},
					orderbook_imbalance: {
						depth: 50,
						thresholdBuy: 0.82,
						thresholdSell: 0.82,
						maxSpreadPercent: 0.015,
						timeWindowConfirm: '10m',
						minPriceChangePct: 0.7,
						cacheTtlMs: 60000,
						weight: 0.45,
					},
					ma_alignment: {
						timeframes: ['5m', '15m', '1h'],
						emaFast: 20,
						emaSlow: 50,
						minSlope: 0.3,
						direction: 'auto',
						requireAdx: true,
						minAdx: 25,
						weight: 0.9,
					},
					divergence: {
						timeframe: '15m',
						indicator: 'RSI',
						pivotLookback: 50,
						minDivergenceStrength: 1.3,
						requireVolume: true,
						volumeRatioThreshold: 2.2,
						confirmNextCandle: true,
						fetchLimit: 150,
						weight: 0.65,
					},
					candle_pattern: {
						timeframe: '15m',
						strictness: 0.75,
						requireVolume: true,
						volumeRatioThreshold: 2.2,
						confirmNextCandle: true,
						weight: 0.35,
					},
				},
			},

			// [2025-12-14 优化] 平衡型：提高成交量门槛至3x，要求ADX确认趋势，增加订单簿深度
			// 权重策略：均衡配置，动能与量能并重 (0.8-0.9)，辅助指标适中 (0.6-0.7)
			balanced: {
				label: '平衡型（日常推荐）⭐',
				description: '基于实盘数据优化，成交量门槛3x过滤假突破，要求ADX确认趋势强度。权重配置均衡，兼顾动能与稳健性。',
				paramsByFilter: {
					momentum_surge: {
						timeWindow: '15m',
						priceChangeThreshold: 3.5,
						volumeMultiplier: 3.0,
						direction: 'both',
						requireVolume: true,
						weight: 0.9,
					},
					breakout: {
						lookbackPeriod: 20,
						breakoutThreshold: 1.2,
						volumeConfirmation: true,
						volumeMultiplier: 3.0,
						weight: 0.85,
					},
					bollinger_squeeze_breakout: {
						timeframe: '15m',
						period: 20,
						k: 2,
						squeezeThreshold: 0.05,
						squeezeLookback: 10,
						breakoutPct: 1.2,
						minExpansionPct: 25,
						direction: 'auto',
						requireVolume: true,
						volumeRatioThreshold: 2.5,
						dataSource: 'aggregated',
						fetchLimit: 100,
						weight: 0.8,
					},
					macd_cross: {
						minMacdAbs: 0.003,
						direction: 'both',
						requireStrength: true,
						minStrength: 0.002,
						requireVolume: true,
						volumeMultiplier: 2.5,
						weight: 0.6,
					},
					volume_ratio: {
						timeWindow: '5m',
						ratioThreshold: 3.0,
						priceChangeMin: 1.0,
						weight: 0.8,
					},
					open_interest_anomaly: {
						timeWindow: '15m',
						oiIncreasePctThreshold: 10,
						minVolumeRatio: 2.0,
						priceConfirmPct: 0.8,
						fundingBiasEnabled: true,
						requireVolume: true,
						bufferLength: 100,
						weight: 0.85,
					},
					orderbook_imbalance: {
						depth: 40,
						thresholdBuy: 0.78,
						thresholdSell: 0.78,
						maxSpreadPercent: 0.02,
						timeWindowConfirm: '5m',
						minPriceChangePct: 0.5,
						cacheTtlMs: 60000,
						weight: 0.7,
					},
					ma_alignment: {
						timeframes: ['5m', '15m', '1h'],
						emaFast: 20,
						emaSlow: 50,
						minSlope: 0.25,
						direction: 'auto',
						requireAdx: true,
						minAdx: 20,
						weight: 0.7,
					},
					divergence: {
						timeframe: '15m',
						indicator: 'RSI',
						pivotLookback: 45,
						minDivergenceStrength: 1.0,
						requireVolume: true,
						volumeRatioThreshold: 2.0,
						confirmNextCandle: true,
						fetchLimit: 150,
						weight: 0.75,
					},
					candle_pattern: {
						timeframe: '15m',
						strictness: 0.65,
						requireVolume: true,
						volumeRatioThreshold: 2.0,
						confirmNextCandle: true,
						weight: 0.5,
					},
				},
			},

			// [2025-12-14 优化] 稳健型：成交量门槛3.5x，严格ADX确认，适合主流币
			// 权重策略：侧重趋势确认 (MA, MACD) 与成交量验证，降低短期波动权重
			conservative: {
				label: '稳健型（主流币推荐）',
				description: '严格阈值，成交量门槛3.5x，ADX≥25确认强趋势。高权重赋予趋势与量能指标，适合大资金稳健操作。',
				paramsByFilter: {
					momentum_surge: {
						timeWindow: '15m',
						priceChangeThreshold: 4.0,
						volumeMultiplier: 3.5,
						direction: 'both',
						requireVolume: true,
						weight: 0.8,
					},
					breakout: {
						lookbackPeriod: 20,
						breakoutThreshold: 1.5,
						volumeConfirmation: true,
						volumeMultiplier: 3.5,
						weight: 0.8,
					},
					bollinger_squeeze_breakout: {
						timeframe: '15m',
						period: 20,
						k: 2,
						squeezeThreshold: 0.045,
						squeezeLookback: 12,
						breakoutPct: 1.4,
						minExpansionPct: 28,
						direction: 'auto',
						requireVolume: true,
						volumeRatioThreshold: 2.8,
						dataSource: 'aggregated',
						fetchLimit: 100,
						weight: 0.75,
					},
					macd_cross: {
						minMacdAbs: 0.004,
						direction: 'both',
						requireStrength: true,
						minStrength: 0.0025,
						requireVolume: true,
						volumeMultiplier: 3.0,
						weight: 0.7,
					},
					volume_ratio: {
						timeWindow: '5m',
						ratioThreshold: 3.5,
						priceChangeMin: 1.2,
						weight: 0.9,
					},
					open_interest_anomaly: {
						timeWindow: '15m',
						oiIncreasePctThreshold: 12,
						minVolumeRatio: 2.2,
						priceConfirmPct: 1.0,
						fundingBiasEnabled: true,
						requireVolume: true,
						bufferLength: 120,
						weight: 0.85,
					},
					orderbook_imbalance: {
						depth: 50,
						thresholdBuy: 0.8,
						thresholdSell: 0.8,
						maxSpreadPercent: 0.015,
						timeWindowConfirm: '5m',
						minPriceChangePct: 0.6,
						cacheTtlMs: 60000,
						weight: 0.6,
					},
					ma_alignment: {
						timeframes: ['5m', '15m', '1h'],
						emaFast: 20,
						emaSlow: 50,
						minSlope: 0.28,
						direction: 'auto',
						requireAdx: true,
						minAdx: 25,
						weight: 0.9,
					},
					divergence: {
						timeframe: '15m',
						indicator: 'RSI',
						pivotLookback: 50,
						minDivergenceStrength: 1.2,
						requireVolume: true,
						volumeRatioThreshold: 2.0,
						confirmNextCandle: true,
						fetchLimit: 150,
						weight: 0.8,
					},
					candle_pattern: {
						timeframe: '15m',
						strictness: 0.7,
						requireVolume: true,
						volumeRatioThreshold: 2.0,
						confirmNextCandle: true,
						weight: 0.5,
					},
				},
			},

			// 优化后的极稳健型（最严格标准，低频高质量）
			// 权重策略：极度侧重确认指标，任何单一指标权重极高，要求极高质量
			ultra_conservative: {
				label: '极稳健型（低频高质量）',
				description: '最严格阈值，假信号率极低。核心指标权重极高，宁缺毋滥，适合风险厌恶型交易者。',
				paramsByFilter: {
					momentum_surge: {
						timeWindow: '30m',
						priceChangeThreshold: 5.0,
						volumeMultiplier: 3.0,
						direction: 'both',
						requireVolume: true,
						weight: 0.8,
					},
					breakout: {
						lookbackPeriod: 30,
						breakoutThreshold: 2.0,
						volumeConfirmation: true,
						volumeMultiplier: 2.5,
						weight: 0.75,
					},
					bollinger_squeeze_breakout: {
						timeframe: '30m',
						period: 20,
						k: 2.2,
						squeezeThreshold: 0.04,
						squeezeLookback: 15,
						breakoutPct: 1.8,
						minExpansionPct: 35,
						direction: 'auto',
						requireVolume: true,
						volumeRatioThreshold: 2.5,
						dataSource: 'aggregated',
						fetchLimit: 150,
						weight: 0.7,
					},
					macd_cross: {
						minMacdAbs: 0.005,
						direction: 'both',
						requireStrength: true,
						minStrength: 0.003,
						requireVolume: true,
						volumeMultiplier: 2.5,
						weight: 0.75,
					},
					volume_ratio: {
						timeWindow: '15m',
						ratioThreshold: 3.5,
						priceChangeMin: 1.5,
						weight: 0.95,
					},
					open_interest_anomaly: {
						timeWindow: '30m',
						oiIncreasePctThreshold: 15,
						minVolumeRatio: 2.2,
						priceConfirmPct: 1.0,
						fundingBiasEnabled: true,
						requireVolume: true,
						bufferLength: 150,
						weight: 0.9,
					},
					orderbook_imbalance: {
						depth: 35,
						thresholdBuy: 0.85,
						thresholdSell: 0.85,
						maxSpreadPercent: 0.015,
						timeWindowConfirm: '10m',
						minPriceChangePct: 0.8,
						cacheTtlMs: 60000,
						weight: 0.5,
					},
					ma_alignment: {
						timeframes: ['15m', '1h', '4h'],
						emaFast: 20,
						emaSlow: 50,
						minSlope: 0.35,
						direction: 'auto',
						requireAdx: true,
						minAdx: 28,
						weight: 0.95,
					},
					divergence: {
						timeframe: '30m',
						indicator: 'RSI',
						pivotLookback: 60,
						minDivergenceStrength: 1.5,
						requireVolume: true,
						volumeRatioThreshold: 1.8,
						confirmNextCandle: true,
						fetchLimit: 200,
						weight: 0.85,
					},
					candle_pattern: {
						timeframe: '30m',
						strictness: 0.8,
						requireVolume: true,
						volumeRatioThreshold: 1.8,
						confirmNextCandle: true,
						weight: 0.4,
					},
				},
			},

			// 优化后的自适应日内型（中等敏感度，加强确认）
			// 权重策略：适应市场波动，动能指标权重略高，趋势指标权重适中
			adaptive_intraday: {
				label: '自适应日内型',
				description: '中等敏感度，强化多重确认。权重配置灵活，适合日内波段交易，捕捉短线机会。',
				paramsByFilter: {
					momentum_surge: {
						timeWindow: '10m',
						priceChangeThreshold: 3.0,
						volumeMultiplier: 2.2,
						direction: 'both',
						requireVolume: true,
						weight: 0.85,
					},
					breakout: {
						lookbackPeriod: 20,
						breakoutThreshold: 1.0,
						volumeConfirmation: true,
						volumeMultiplier: 1.8,
						weight: 0.8,
					},
					bollinger_squeeze_breakout: {
						timeframe: '10m',
						period: 20,
						k: 2,
						squeezeThreshold: 0.05,
						squeezeLookback: 10,
						breakoutPct: 1.0,
						minExpansionPct: 22,
						direction: 'auto',
						requireVolume: true,
						volumeRatioThreshold: 1.6,
						dataSource: 'aggregated',
						fetchLimit: 100,
						weight: 0.8,
					},
					macd_cross: {
						minMacdAbs: 0.0015,
						direction: 'both',
						requireStrength: true,
						minStrength: 0.0012,
						requireVolume: true,
						volumeMultiplier: 1.6,
						weight: 0.5,
					},
					volume_ratio: {
						timeWindow: '5m',
						ratioThreshold: 2.3,
						priceChangeMin: 0.6,
						weight: 0.75,
					},
					open_interest_anomaly: {
						timeWindow: '15m',
						oiIncreasePctThreshold: 6,
						minVolumeRatio: 1.5,
						priceConfirmPct: 0.5,
						fundingBiasEnabled: true,
						requireVolume: true,
						bufferLength: 80,
						weight: 0.8,
					},
					orderbook_imbalance: {
						depth: 22,
						thresholdBuy: 0.76,
						thresholdSell: 0.76,
						maxSpreadPercent: 0.028,
						timeWindowConfirm: '5m',
						minPriceChangePct: 0.35,
						cacheTtlMs: 60000,
						weight: 0.8,
					},
					ma_alignment: {
						timeframes: ['5m', '15m', '1h'],
						emaFast: 20,
						emaSlow: 50,
						minSlope: 0.22,
						direction: 'auto',
						requireAdx: false,
						weight: 0.6,
					},
					divergence: {
						timeframe: '15m',
						indicator: 'RSI',
						pivotLookback: 40,
						minDivergenceStrength: 0.9,
						requireVolume: true,
						volumeRatioThreshold: 1.4,
						confirmNextCandle: true,
						fetchLimit: 150,
						weight: 0.7,
					},
					candle_pattern: {
						timeframe: '15m',
						strictness: 0.55,
						requireVolume: true,
						volumeRatioThreshold: 1.4,
						confirmNextCandle: true,
						weight: 0.6,
					},
				},
			},

			// [2025-12-14 优化] 激进型：最低成交量门槛2.5x，保持敏感但防止完全无量信号
			// 权重策略：极高动能与爆发权重，忽略滞后指标，捕捉瞬间行情
			aggressive: {
				label: '激进型（高波动行情）',
				description: '较敏感但有最低2.5x成交量门槛。极高权重赋予动能与订单簿指标，适用于明确的高波动突破行情。',
				paramsByFilter: {
					momentum_surge: {
						timeWindow: '5m',
						priceChangeThreshold: 2.5,
						volumeMultiplier: 2.5,
						direction: 'both',
						requireVolume: true,
						weight: 1.0,
					},
					breakout: {
						lookbackPeriod: 20,
						breakoutThreshold: 0.8,
						volumeConfirmation: true,
						volumeMultiplier: 2.5,
						weight: 0.95,
					},
					bollinger_squeeze_breakout: {
						timeframe: '5m',
						period: 20,
						k: 2,
						squeezeThreshold: 0.05,
						squeezeLookback: 10,
						breakoutPct: 0.9,
						minExpansionPct: 20,
						direction: 'auto',
						requireVolume: true,
						volumeRatioThreshold: 2.0,
						dataSource: 'aggregated',
						fetchLimit: 100,
						weight: 0.9,
					},
					macd_cross: {
						minMacdAbs: 0.002,
						direction: 'both',
						requireStrength: true,
						minStrength: 0.0015,
						requireVolume: true,
						volumeMultiplier: 2.0,
						weight: 0.4,
					},
					volume_ratio: {
						timeWindow: '5m',
						ratioThreshold: 2.5,
						priceChangeMin: 0.6,
						weight: 0.7,
					},
					open_interest_anomaly: {
						timeWindow: '15m',
						oiIncreasePctThreshold: 6,
						minVolumeRatio: 1.8,
						priceConfirmPct: 0.5,
						fundingBiasEnabled: true,
						requireVolume: true,
						bufferLength: 70,
						weight: 0.8,
					},
					orderbook_imbalance: {
						depth: 30,
						thresholdBuy: 0.75,
						thresholdSell: 0.75,
						maxSpreadPercent: 0.025,
						timeWindowConfirm: '5m',
						minPriceChangePct: 0.4,
						cacheTtlMs: 60000,
						weight: 0.9,
					},
					ma_alignment: {
						timeframes: ['5m', '15m', '1h'],
						emaFast: 20,
						emaSlow: 50,
						minSlope: 0.2,
						direction: 'auto',
						requireAdx: true,
						minAdx: 18,
						weight: 0.3,
					},
					divergence: {
						timeframe: '15m',
						indicator: 'RSI',
						pivotLookback: 35,
						minDivergenceStrength: 0.8,
						requireVolume: true,
						volumeRatioThreshold: 1.5,
						confirmNextCandle: false,
						fetchLimit: 150,
						weight: 0.6,
					},
					candle_pattern: {
						timeframe: '15m',
						strictness: 0.55,
						requireVolume: true,
						volumeRatioThreshold: 1.5,
						confirmNextCandle: false,
						weight: 0.7,
					},
				},
			},

			// 新增：小币种专用（高过滤，防止假信号和流动性陷阱）
			// 权重策略：流动性(Volume, OI)权重极高，防止被埋
			altcoin_safe: {
				label: '小币种专用（高过滤）',
				description: '针对小市值币种优化，极高阈值防止假信号。流动性指标(量比、持仓量)权重设为最高，确保安全。',
				paramsByFilter: {
					momentum_surge: {
						timeWindow: '30m',
						priceChangeThreshold: 6.0,
						volumeMultiplier: 3.5,
						direction: 'both',
						requireVolume: true,
						weight: 0.9,
					},
					breakout: {
						lookbackPeriod: 30,
						breakoutThreshold: 2.5,
						volumeConfirmation: true,
						volumeMultiplier: 3.0,
						weight: 0.85,
					},
					bollinger_squeeze_breakout: {
						timeframe: '30m',
						period: 20,
						k: 2.5,
						squeezeThreshold: 0.035,
						squeezeLookback: 15,
						breakoutPct: 2.0,
						minExpansionPct: 40,
						direction: 'auto',
						requireVolume: true,
						volumeRatioThreshold: 2.8,
						dataSource: 'aggregated',
						fetchLimit: 150,
						weight: 0.8,
					},
					macd_cross: {
						minMacdAbs: 0.008,
						direction: 'both',
						requireStrength: true,
						minStrength: 0.005,
						requireVolume: true,
						volumeMultiplier: 2.8,
						weight: 0.6,
					},
					volume_ratio: {
						timeWindow: '15m',
						ratioThreshold: 4.0,
						priceChangeMin: 2.0,
						weight: 1.0,
					},
					open_interest_anomaly: {
						timeWindow: '30m',
						oiIncreasePctThreshold: 20,
						minVolumeRatio: 2.5,
						priceConfirmPct: 1.5,
						fundingBiasEnabled: true,
						requireVolume: true,
						bufferLength: 150,
						weight: 0.95,
					},
					orderbook_imbalance: {
						depth: 40,
						thresholdBuy: 0.88,
						thresholdSell: 0.88,
						maxSpreadPercent: 0.01,
						timeWindowConfirm: '15m',
						minPriceChangePct: 1.0,
						cacheTtlMs: 60000,
						weight: 0.7,
					},
					ma_alignment: {
						timeframes: ['15m', '1h', '4h'],
						emaFast: 20,
						emaSlow: 50,
						minSlope: 0.4,
						direction: 'auto',
						requireAdx: true,
						minAdx: 30,
						weight: 0.8,
					},
					divergence: {
						timeframe: '30m',
						indicator: 'RSI',
						pivotLookback: 60,
						minDivergenceStrength: 1.8,
						requireVolume: true,
						volumeRatioThreshold: 2.0,
						confirmNextCandle: true,
						fetchLimit: 200,
						weight: 0.75,
					},
					candle_pattern: {
						timeframe: '30m',
						strictness: 0.85,
						requireVolume: true,
						volumeRatioThreshold: 2.0,
						confirmNextCandle: true,
						weight: 0.5,
					},
				},
			},
		};
		return presets;
	}

	/**
	 * 中文注释：打开预设预览弹窗；若 autoApply=true 则把“确认应用”按钮置为立即执行
	 */
	openPresetPreviewModal(presetKey, autoApply = false) {
		try {
			const modal = document.getElementById('preset-preview-modal');
			const title = document.getElementById('preset-preview-title');
			const meta = document.getElementById('preset-preview-meta');
			const content = document.getElementById('preset-preview-content');
			const btnCancel = document.getElementById('preset-preview-cancel');
			const btnApply = document.getElementById('preset-preview-apply');
			const presets = this.getFilterPresets();
			const def = presets[presetKey] || presets.conservative;
			if (title) title.textContent = `批量预设预览 - ${def.label}`;
			if (meta) meta.textContent = def.description;
			if (content) content.innerHTML = this.renderPresetPreview(def.paramsByFilter);
			const cleanup = () => {
				try {
					btnCancel?.removeEventListener('click', onCancel);
				} catch {}
				try {
					btnApply?.removeEventListener('click', onApply);
				} catch {}
			};
			const onCancel = () => {
				modal?.classList.remove('show');
				cleanup();
			};
			const onApply = async () => {
				const onlyEnabled = !!document.getElementById('preset-apply-enabled-only')?.checked;
				await this.applyPresetParams(presetKey, onlyEnabled);
				modal?.classList.remove('show');
				cleanup();
			};
			btnCancel?.addEventListener('click', onCancel, { once: true });
			btnApply?.addEventListener('click', onApply, { once: true });
			modal?.classList.add('show');
		} catch (e) {
			console.error('打开预设预览失败:', e);
			this.showToast('ERROR', '预览弹窗打开失败: ' + e.message, 'error');
		}
	}

	/**
	 * 中文注释：渲染预设预览内容（中文标签 + 旧值 → 新值）
	 */
	renderPresetPreview(paramsByFilter) {
		try {
			const filters = Array.isArray(this._filters) ? this._filters : [];
			const findSchemaLabel = (f, key) => {
				try {
					const s = Array.isArray(f.schema) ? f.schema.find((x) => String(x.key) === String(key)) : null;
					return s && s.label ? String(s.label) : String(key);
				} catch {
					return String(key);
				}
			};
			const formatVal = (v) => {
				if (Array.isArray(v)) return v.join(', ');
				if (typeof v === 'boolean') return v ? '是' : '否';
				return String(v);
			};
			const blocks = [];
			for (const f of filters) {
				const updates = paramsByFilter[f.id];
				if (!updates) continue;
				const rows = Object.keys(updates)
					.map((k) => {
						let oldVal;
						let label;
						// 中文注释：特殊处理权重字段
						if (k === 'weight') {
							oldVal = f.weight;
							label = '权重(Weight)';
						} else {
							oldVal = f.params ? f.params[k] : undefined;
							label = findSchemaLabel(f, k);
						}
						const oldStr = oldVal === undefined ? '—' : formatVal(oldVal);
						const newStr = formatVal(updates[k]);
						return `<div class="param-item">${label}：<span class="mono">${oldStr}</span> → <span class="mono text-cyan">${newStr}</span></div>`;
					})
					.join('');
				const stateTag = f.enabled ? '<span class="tag tag-enabled">启用</span>' : '<span class="tag tag-disabled">禁用</span>';
				blocks.push(`
          <div style="border:1px solid var(--border-color); border-radius:6px; padding:8px; margin-bottom:10px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <div><span style="font-weight:bold; color:var(--neon-cyan);">${f.name}</span> <span class="mono text-dim" style="font-size:0.75rem;">(${f.id})</span></div>
              ${stateTag}
            </div>
            ${rows}
          </div>
        `);
			}
			if (blocks.length === 0) {
				return '<div class="mono text-dim" style="text-align:center; padding:12px;">当前预设无可应用的过滤器或尚未加载过滤器列表</div>';
			}
			return blocks.join('');
		} catch (e) {
			return `<div class="mono text-dim" style="color:var(--neon-red)">预览渲染失败：${e.message}</div>`;
		}
	}

	/**
	 * 中文注释：应用所选预设到过滤器参数（支持仅应用已启用过滤器）
	 * 添加遮罩层防止用户多次点击
	 */
	async applyPresetParams(presetKey, onlyEnabled = true) {
		// 显示全局遮罩层，防止重复点击
		this.showOverlay('正在批量应用预设参数...');
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) {
				this.hideOverlay();
				return;
			}
			const presets = this.getFilterPresets();
			const def = presets[presetKey] || presets.conservative;
			const filters = Array.isArray(this._filters) ? this._filters : [];
			let applied = 0,
				skipped = 0,
				failed = 0;
			const total = filters.filter((f) => {
				const updatesParams = def.paramsByFilter[f.id];
				return updatesParams && (!onlyEnabled || f.enabled);
			}).length;

			// 逐个应用，显示进度
			let current = 0;
			for (const f of filters) {
				const updatesParams = { ...def.paramsByFilter[f.id] }; // Copy
				if (!updatesParams) {
					skipped++;
					continue;
				}
				if (onlyEnabled && !f.enabled) {
					skipped++;
					continue;
				}

				// 中文注释：提取 weight 属性（如果不属于 params 模式定义）
				let weightVal = undefined;
				if (updatesParams.weight !== undefined) {
					weightVal = Number(updatesParams.weight);
					delete updatesParams.weight;
				}

				current++;
				this.updateOverlay(`正在应用预设参数... (${current}/${total})`);

				try {
					const payload = { updates: { params: updatesParams } };
					if (weightVal !== undefined) {
						payload.updates.weight = weightVal;
					}

					const resp = await fetch(`/api/scanner/filters/${f.id}`, {
						method: 'PATCH',
						headers: this.getAuthHeaders(),
						body: JSON.stringify(payload),
					});
					const data = await resp.json();
					if (!data.success) {
						failed++;
						continue;
					}
					applied++;
				} catch (e) {
					console.warn('应用预设失败:', f.id, e);
					failed++;
				}
			}

			this.hideOverlay();
			this.showToast('SCANNER', `预设已应用：成功${applied}，跳过${skipped}，失败${failed}`, failed > 0 ? 'warning' : 'success');
			await this.loadFilters();
		} catch (e) {
			console.error('应用预设参数失败:', e);
			this.hideOverlay();
			this.showToast('NETWORK ERROR', '应用失败: ' + e.message, 'error');
		}
	}

	/**
	 * 切换过滤器启用状态
	 */
	async toggleFilter(filterId, currentlyEnabled) {
		try {
			const action = currentlyEnabled ? 'disable' : 'enable';
			const response = await fetch(`/api/scanner/filters/${filterId}/${action}`, {
				method: 'POST',
				headers: this.getAuthHeaders(),
			});

			const data = await response.json();

			if (!data.success) {
				this.showToast('ERROR', `操作失败: ${data.message}`, 'error');
				return;
			}

			// 刷新过滤器列表
			await this.loadFilters();
			await this.updateStatus();

			console.log(`过滤器 ${filterId} 已${action === 'enable' ? '启用' : '禁用'}`);
		} catch (error) {
			console.error('切换过滤器失败:', error);
			this.showToast('NETWORK ERROR', '操作失败: ' + error.message, 'error');
		}
	}

	/**
	 * 启动扫描器
	 */
	async startScanner() {
		try {
			const response = await fetch('/api/scanner/start', {
				method: 'POST',
				headers: this.getAuthHeaders(),
			});

			const data = await response.json();

			if (!data.success) {
				this.showToast('ERROR', `启动失败: ${data.message}`, 'error');
				return;
			}

			this.showToast('SCANNER', '扫描器已启动', 'success');
			await this.updateStatus();
		} catch (error) {
			console.error('启动扫描器失败:', error);
			this.showToast('NETWORK ERROR', '启动失败: ' + error.message, 'error');
		}
	}

	/**
	 * 停止扫描器
	 */
	async stopScanner() {
		try {
			const response = await fetch('/api/scanner/stop', {
				method: 'POST',
				headers: this.getAuthHeaders(),
			});

			const data = await response.json();

			if (!data.success) {
				this.showToast('ERROR', `停止失败: ${data.message}`, 'error');
				return;
			}

			this.showToast('SCANNER', '扫描器已停止', 'success');
			await this.updateStatus();
		} catch (error) {
			console.error('停止扫描器失败:', error);
			this.showToast('NETWORK ERROR', '停止失败: ' + error.message, 'error');
		}
	}

	/** Mode confirmation and results belong to the dashboard's shared controller. */
	bindModeControls() {
		for (const [id, mode] of [['scanner-start-btn', 'market_scanner'], ['scanner-stop-btn', 'trading_loop']]) {
			document.getElementById(id)?.addEventListener('click', () => {
				if (!sessionStorage.getItem('auth_token')) { this.showToast('ERROR', '请先登录', 'error'); return; }
				if (!window.monitor?.showModeConfirm) { this.showToast('ERROR', '模式控制未加载，请刷新页面后重试', 'error'); return; }
				void window.monitor.showModeConfirm(mode);
			});
		}
	}

	/**
	 * 统一弹窗提示（优先调用主模块的 toast，若不可用则本地渲染）
	 */
	showToast(title, msg, type) {
		try {
			if (window.monitor && typeof window.monitor.showToast === 'function') {
				window.monitor.showToast(title, msg, type);
				return;
			}
			const container = document.getElementById('toast-container');
			if (!container) {
				console.warn('toast-container 未找到');
				return;
			}
			const toast = document.createElement('div');
			toast.className = `toast ${type}`;
			const wrap = document.createElement('div');
			const titleEl = document.createElement('div');
			titleEl.style.fontWeight = 'bold';
			titleEl.style.color = 'var(--neon-cyan)';
			titleEl.textContent = String(title ?? '');
			const msgEl = document.createElement('div');
			msgEl.style.fontSize = '0.8rem';
			msgEl.textContent = String(msg ?? '');
			wrap.appendChild(titleEl);
			wrap.appendChild(msgEl);
			toast.appendChild(wrap);
			container.appendChild(toast);
			setTimeout(() => toast.remove(), 4000);
		} catch (e) {
			console.error('showToast 渲染失败:', e);
		}
	}

	/**
	 * 加载最新信号
	 */
	async readSignalHistory(path, parentSignal) {
		for (let attempt = 0; ; attempt++) {
			if (parentSignal.aborted) throw parentSignal.reason;
			const controller = new AbortController();
			const abort = () => controller.abort();
			parentSignal.addEventListener('abort', abort, {once:true});
			let timer, status;
			const progress = () => {
				clearTimeout(timer);
				timer = setTimeout(abort, 20000);
			};
			try {
				progress();
				const response = await fetch('/api/scanner/' + path + '?pageSize=100&view=card', {signal:controller.signal});
				status = response.status;
				if (!response.ok) throw new Error('HTTP ' + status);
				const reader = response.body?.getReader();
				if (!reader) return await response.json();
				const decoder = new TextDecoder();
				const chunks = [];
				for (;;) {
					progress();
					const {value, done} = await reader.read();
					if (done) break;
					chunks.push(decoder.decode(value, {stream:true}));
				}
				chunks.push(decoder.decode());
				return JSON.parse(chunks.join(''));
			} catch (error) {
				if (parentSignal.aborted || attempt > 0 || (status >= 400 && status < 500)) throw error;
			} finally {
				clearTimeout(timer);
				parentSignal.removeEventListener('abort', abort);
			}
		}
	}

	async loadSignals() {
		const key = JSON.stringify([this.signalFilters, this.collapseDuplicates]);
		if (this._signalRead?.key === key) return this._signalRead.done;
		this._signalRead?.controller.abort();
		const read = this._signalRead = {key, controller:new AbortController(), live:[]};
		const retry = document.getElementById('scanner-history-retry');
		if (retry) retry.hidden = true;
		const history = [];
		const failures = [];
		let remaining = this.signalFilters.showCandidates ? 2 : 1;
		const load = async (candidates) => {
			try {
				const path = candidates ? 'forward-evaluations' : 'signals';
				const data = await this.readSignalHistory(path, read.controller.signal);
				const rows = candidates ? data.evaluations : data.signals;
				if (!data.success || !Array.isArray(rows)) throw new Error(path);
				for (const row of rows) {
					const item = candidates ? {...row.candidate, __forwardDecision:row.decision} : row;
					if (this.passesFilter(item, candidates, item)) history.push({...item, __isCandidate:candidates});
				}
			} catch {
				failures.push(candidates ? '候选历史' : '信号历史');
			} finally {
				remaining--;
				if (this._signalRead === read) {
					const items = [...read.live, ...history].sort((a,b) => Number(b.timestamp) - Number(a.timestamp));
					if (items.length || !remaining) this.renderSignals(items.slice(0,30));
					const status = failures.length ? failures.join('、') + '读取失败' :
						remaining ? (candidates ? '正在读取信号历史' : '正在读取候选历史') : '';
					this.updateElement('scanner-signals-status', status);
					if (retry) retry.hidden = !failures.length || remaining > 0;
				}
			}
		};
		read.done = Promise.all(this.signalFilters.showCandidates ? [load(false), load(true)] : [load(false)])
			.finally(() => {
				if (this._signalRead === read) this._signalRead = null;
			});
		return read.done;
	}

	getScalpStrategyFamilyInputs() {
		return Array.from(document.querySelectorAll('input[data-scalp-strategy-family]'));
	}

	normalizeScalpStrategyFamilies(value) {
		const rawValue = value ?? 'momentum_breakout,lob_momentum';
		const allowed = new Set(this.getScalpStrategyFamilyInputs().map((input) => input.value).filter(Boolean));
		return String(rawValue)
			.split(',')
			.map((item) => item.trim())
			.filter((item) => item && allowed.has(item));
	}

	applyScalpStrategyFamilies(value) {
		const selected = new Set(this.normalizeScalpStrategyFamilies(value));
		for (const input of this.getScalpStrategyFamilyInputs()) {
			input.checked = selected.has(input.value);
		}
	}

	refreshConfigDependencyGroups() {
		try {
			window.monitor?.updateConfigDependencyGroups?.();
			this.updateScalpBootstrapControls();
		} catch (error) {
			console.warn('刷新配置依赖分组状态失败:', error);
		}
	}

	updateScalpBootstrapControls() {
		const enabled = document.getElementById('scalp-quant-enabled')?.checked === true;
		const directMode = document.getElementById('scalp-quant-execution-mode')?.value === 'direct';
		const bootstrapEnabled = document.getElementById('scalp-quant-aggressive-direct-enabled')?.checked === true || document.getElementById('scalp-testnet-validation-enabled')?.checked === true;
		const disabled = !enabled || !directMode || !bootstrapEnabled;
		for (const id of [
			'scalp-quant-short-backoff-ms',
			'scalp-bootstrap-max-opened-trades',
		]) {
			const input = document.getElementById(id);
			if (input) input.disabled = disabled;
		}
	}

	readScalpStrategyFamilies() {
		const inputs = this.getScalpStrategyFamilyInputs();
		if (!inputs.length) return 'momentum_breakout,lob_momentum';
		return inputs.filter((input) => input.checked).map((input) => input.value).join(',');
	}

	/**
	 * 加载扫描器准入配置（后端持久化）
	 */
	async loadScannerAdmissionConfig() {
		this.scannerAdmissionConfigLoaded = false;
		try {
			const res = await fetch('/api/scanner/config', { headers: this.getAuthHeaders() });
			const data = await res.json();
			if (res.ok === false || !data.success || !data.config) return;
			const cfg = data.config || {};
			this.scannerConfig = cfg;
			const sel = document.getElementById('scanner-min-grade');
			if (sel && cfg.minSignalGrade) {
				sel.value = cfg.minSignalGrade;
			}
			const bridgeSel = document.getElementById('scanner-bridge-min-grade');
			if (bridgeSel) {
				bridgeSel.value = cfg.bridgeMinGrade || cfg.llmTriggerMinGrade || 'A';
			}
			const llmSel = document.getElementById('scanner-llm-min-grade');
			if (llmSel && cfg.llmTriggerMinGrade) {
				llmSel.value = cfg.llmTriggerMinGrade;
			}
			const llmMax = document.getElementById('scanner-llm-max-per-minute');
			if (llmMax && cfg.llmTriggerMaxPerMinute !== undefined) {
				llmMax.value = String(cfg.llmTriggerMaxPerMinute);
			}
			const positionCycleLlmMinGrade = document.getElementById('scanner-position-cycle-llm-min-grade');
			const positionCycleLlmMinScore = document.getElementById('scanner-position-cycle-llm-min-score');
			const positionCycleLlmMaxPerHour = document.getElementById('scanner-position-cycle-llm-max-per-hour');
			if (positionCycleLlmMinGrade) positionCycleLlmMinGrade.value = cfg.positionCycleLlmMinGrade || 'A';
			if (positionCycleLlmMinScore) positionCycleLlmMinScore.value = String(cfg.positionCycleLlmMinScore ?? 86);
			if (positionCycleLlmMaxPerHour) positionCycleLlmMaxPerHour.value = String(cfg.positionCycleLlmMaxPerHour ?? 6);
			const llmHighOnly = document.getElementById('scanner-llm-high-value-only');
			const llmMinWin = document.getElementById('scanner-llm-min-forward-win');
			const llmMinRr = document.getElementById('scanner-llm-min-rr');
			const llmMaxUncertainty = document.getElementById('scanner-llm-max-uncertainty');
			const llmRequirePass = document.getElementById('scanner-llm-require-forward-pass');
			const llmOpportunityEnabled = document.getElementById('scanner-llm-opportunity-review-enabled');
			const llmOpportunityScoreMin = document.getElementById('scanner-llm-opportunity-score-min');
			const reflectionGateEnabled = document.getElementById('scanner-reflection-gate-enabled');
			const reflectionMinAccuracy = document.getElementById('scanner-reflection-min-accuracy');
			const reflectionMinSamples = document.getElementById('scanner-reflection-min-samples');
			const reflectionAction = document.getElementById('scanner-reflection-action');
			if (llmHighOnly) llmHighOnly.checked = cfg.llmReviewHighValueOnly !== false;
			if (llmMinWin) llmMinWin.value = String(cfg.llmReviewMinForwardWinProbability ?? 0.62);
			if (llmMinRr) llmMinRr.value = String(cfg.llmReviewMinRiskReward ?? 1.15);
			if (llmMaxUncertainty) llmMaxUncertainty.value = String(cfg.llmReviewMaxUncertainty ?? 0.62);
			if (llmRequirePass) llmRequirePass.checked = !!cfg.llmReviewRequireForwardPass;
			if (llmOpportunityEnabled) llmOpportunityEnabled.checked = cfg.llmOpportunityReviewEnabled !== false;
			if (llmOpportunityScoreMin) llmOpportunityScoreMin.value = String(cfg.llmOpportunityReviewScoreMin ?? 92);
			if (reflectionGateEnabled) reflectionGateEnabled.checked = cfg.reflectionGateEnabled !== false;
			if (reflectionMinAccuracy) reflectionMinAccuracy.value = String(cfg.reflectionMinAccuracy ?? 0.38);
			if (reflectionMinSamples) reflectionMinSamples.value = String(cfg.reflectionMinSamples ?? 8);
			if (reflectionAction) reflectionAction.value = cfg.reflectionAction || 'degrade';
			const autoEnabled = document.getElementById('scanner-auto-enabled');
			const autoDryRun = document.getElementById('scanner-auto-dry-run');
			const autoDryRunUseLlm = document.getElementById('scanner-auto-dry-run-use-llm');
			const autoForward = document.getElementById('scanner-auto-forward-to-trading');
			const preLlmGateEnabled = document.getElementById('scanner-pre-llm-open-gate-enabled');
			const preLlmGateLeverage = document.getElementById('scanner-pre-llm-gate-leverage');
			const preLlmGateAmount = document.getElementById('scanner-pre-llm-gate-amount');
			const autoMinGrade = document.getElementById('scanner-auto-min-grade');
			const autoModelName = document.getElementById('scanner-auto-model-name');
			const autoConfidence = document.getElementById('scanner-auto-confidence');
			const autoTemperature = document.getElementById('scanner-auto-temperature');
			const autoMaxSteps = document.getElementById('scanner-auto-max-steps');
			const autoMaxTokens = document.getElementById('scanner-auto-max-tokens');
			const autoCooldown = document.getElementById('scanner-auto-cooldown-ms');
			const autoRate = document.getElementById('scanner-auto-rate-limit');
			const autoMaxPos = document.getElementById('scanner-auto-max-positions-per-symbol');
			if (autoEnabled) autoEnabled.checked = !!cfg.autoEnabled;
			if (autoDryRun) autoDryRun.checked = cfg.autoDryRun !== false;
			if (autoForward) autoForward.checked = !!cfg.autoForwardToTrading;
			if (autoMinGrade) autoMinGrade.value = cfg.autoMinGrade || 'A';
			if (autoModelName) autoModelName.value = cfg.autoModelName || '';
			if (autoConfidence) autoConfidence.value = String(cfg.autoConfidenceThreshold ?? 0.7);
			if (autoTemperature) autoTemperature.value = String(cfg.autoTemperature ?? 0.2);
			if (autoMaxSteps) autoMaxSteps.value = String(cfg.autoMaxSteps ?? 10);
			if (autoMaxTokens) autoMaxTokens.value = String(cfg.autoMaxTokens ?? 1200);
			if (autoCooldown) autoCooldown.value = String(cfg.autoCooldownMs ?? 300000);
			if (autoRate) autoRate.value = String(cfg.autoRateLimitPerMinute ?? 10);
			if (autoMaxPos) autoMaxPos.value = String(cfg.autoMaxPositionsPerSymbol ?? 1);
			// 中文注释：加载运行参数到表单
			const alertLimitEnabled = document.getElementById('scanner-alert-limit-enabled');
			const alertLimitScope = document.getElementById('scanner-alert-limit-scope');
			const alertLimitWindow = document.getElementById('scanner-alert-limit-window');
			const alertMaxPerScope = document.getElementById('scanner-alert-max-per-scope');
			this.applyScannerRuntimeConfigToForm(cfg);

			// 加载直接开仓配置到表单
			const dEnabled = document.getElementById('direct-open-enabled');
			const dMin = document.getElementById('direct-open-min-grade');
			const dReqDir = document.getElementById('direct-open-require-direction');
			const dUseEntry = document.getElementById('direct-open-use-entry-window');
			const dMaxLev = document.getElementById('direct-open-max-leverage');
			const dMaxPos = document.getElementById('direct-open-max-position-percent');
			const dCool = document.getElementById('direct-open-cooldown-ms');
			const dRate = document.getElementById('direct-open-rate-limit-per-minute');
			const dRanking = document.getElementById('direct-open-ranking-enabled');
			const dRankingWindow = document.getElementById('direct-open-ranking-window-ms');
			const dTopN = document.getElementById('direct-open-top-n');
			const dMaxPerDirection = document.getElementById('direct-open-max-per-direction');
			const dMaxPerCluster = document.getElementById('direct-open-max-per-cluster');
			const scalpQuantEnabled = document.getElementById('scalp-quant-enabled');
			const scalpQuantExecutionMode = document.getElementById('scalp-quant-execution-mode');
			const scalpQuantMinScore = document.getElementById('scalp-quant-min-score');
			const scalpQuantCooldown = document.getElementById('scalp-quant-cooldown-ms');
			const scalpQuantMaxPerMinute = document.getElementById('scalp-quant-max-per-minute');
			const scalpQuantTopN = document.getElementById('scalp-quant-top-n');
			const scalpQuantRankingWindow = document.getElementById('scalp-quant-ranking-window-ms');
			const scalpQuantAggressiveDirect = document.getElementById('scalp-quant-aggressive-direct-enabled');
			const scalpPaperValidation = document.getElementById('scalp-paper-validation-enabled');
			const scalpTestnetValidation = document.getElementById('scalp-testnet-validation-enabled');
			const scalpQuantShortBackoff = document.getElementById('scalp-quant-short-backoff-ms');
			const scalpBootstrapMaxOpenedTrades = document.getElementById('scalp-bootstrap-max-opened-trades');
			const scalpBootstrapQuotaStatus = document.getElementById('scalp-bootstrap-quota-status');
			const scalpMinEdge = document.getElementById('scalp-min-edge-bps');
			const scalpMaxSpread = document.getElementById('scalp-max-spread-bps');
			const scalpMinDepth = document.getElementById('scalp-min-depth-10bps-usdt');
			const scalpFundingBlackout = document.getElementById('scalp-funding-blackout-minutes');
			const scalpMaxPayingFundingRate = document.getElementById('scalp-max-paying-funding-rate');
			const scalpOptimizationReviewEnabled = document.getElementById('scalp-optimization-review-enabled');
			const scalpOptimizationInterval = document.getElementById('scalp-optimization-interval-minutes');
			const scalpOptimizationWindow = document.getElementById('scalp-optimization-window-minutes');
			const scalpOptimizationLimit = document.getElementById('scalp-optimization-review-limit');
			const scalpOptimizationUseLlm = document.getElementById('scalp-optimization-use-llm');
			const scalpAutoDirectEnabled = document.getElementById('scalp-auto-direct-enabled');
			const scalpAutoDirectAllowMainnet = document.getElementById('scalp-auto-direct-allow-mainnet');
			const scalpAutoDirectMinClosedTrades = document.getElementById('scalp-auto-direct-min-closed-trades');
			const scalpAutoDirectMinWinRate = document.getElementById('scalp-auto-direct-min-win-rate');
			const scalpAutoDirectMinNetPnl = document.getElementById('scalp-auto-direct-min-net-pnl-usdt');
			const scalpAutoReviewOnUnfavorable = document.getElementById('scalp-auto-review-on-unfavorable');
			const scalpAutoApplyLlmGuardUpdates = document.getElementById('scalp-auto-apply-llm-guard-updates');
			const scalpRiskMaxLeverage = document.getElementById('scalp-risk-max-leverage');
			const scalpRiskMaxPosition = document.getElementById('scalp-risk-max-position-percent');
			const scalpRiskStopLoss = document.getElementById('scalp-risk-stop-loss-pct');
			const scalpRiskTakeProfit = document.getElementById('scalp-risk-take-profit-pct');
			const scalpRiskMaxLosses = document.getElementById('scalp-risk-max-consecutive-losses');
			const scalpRiskLossPause = document.getElementById('scalp-risk-loss-pause-minutes');
			const scalpRiskMaxDailyLoss = document.getElementById('scalp-risk-max-daily-loss-usdt');
			const shortCycleEnabled = document.getElementById('short-cycle-frequency-enabled');
			const shortCycleLlmFallback = document.getElementById('short-cycle-llm-fallback-enabled');
			const shortCycleMode = document.getElementById('short-cycle-frequency-mode');
			const shortCycleScalpCooldown = document.getElementById('short-cycle-scalp-cooldown-ms');
			const shortCycleShortTermCooldown = document.getElementById('short-cycle-short-term-cooldown-ms');
			const shortCycleRateLimit = document.getElementById('short-cycle-rate-limit-per-minute');
			const shortCycleLossWindow = document.getElementById('short-cycle-loss-window-minutes');
			const shortCycleMaxLosses = document.getElementById('short-cycle-max-recent-losses');
			const shortCycleLossPause = document.getElementById('short-cycle-loss-pause-minutes');
			const dSPos = document.getElementById('direct-open-s-position-percent');
			const dAPos = document.getElementById('direct-open-a-position-percent');
			const dWaitPos = document.getElementById('direct-open-wait-position-percent');
			if (dEnabled) dEnabled.checked = !!cfg.directOpenEnabled;
			if (dMin && cfg.directOpenMinGrade) dMin.value = cfg.directOpenMinGrade;
			if (dReqDir) dReqDir.checked = !!cfg.directOpenRequireDirection;
			if (dUseEntry) dUseEntry.checked = !!cfg.directOpenUseEntryWindow;
			if (dMaxLev) dMaxLev.value = String(cfg.directOpenMaxLeverage ?? 5);
			if (dMaxPos) dMaxPos.value = String(cfg.directOpenMaxPositionPercent ?? 0.18);
			if (dCool) dCool.value = String(cfg.directOpenCooldownMs ?? 600000);
			if (dRate) dRate.value = String(cfg.directOpenRateLimitPerMinute ?? 4);
			if (dRanking) dRanking.checked = cfg.directOpenRankingEnabled !== false;
			if (dRankingWindow) dRankingWindow.value = String(cfg.directOpenRankingWindowMs ?? 15000);
			if (dTopN) dTopN.value = String(cfg.directOpenTopN ?? 2);
			if (dMaxPerDirection) dMaxPerDirection.value = String(cfg.directOpenMaxPerDirection ?? 1);
			if (dMaxPerCluster) dMaxPerCluster.value = String(cfg.directOpenMaxPerCluster ?? 1);
			if (scalpQuantEnabled) scalpQuantEnabled.checked = cfg.scalpQuantEnabled === true;
			if (scalpQuantExecutionMode) scalpQuantExecutionMode.value = cfg.scalpQuantExecutionMode || 'shadow';
			if (scalpQuantMinScore) scalpQuantMinScore.value = String(cfg.scalpQuantMinScore ?? 82);
			if (scalpQuantCooldown) scalpQuantCooldown.value = String(cfg.scalpQuantCooldownMs ?? 300000);
			if (scalpQuantMaxPerMinute) scalpQuantMaxPerMinute.value = String(cfg.scalpQuantMaxPerMinute ?? 2);
			if (scalpQuantTopN) scalpQuantTopN.value = String(cfg.scalpQuantTopN ?? 1);
			if (scalpQuantRankingWindow) scalpQuantRankingWindow.value = String(cfg.scalpQuantRankingWindowMs ?? 5000);
			if (scalpPaperValidation) scalpPaperValidation.checked = cfg.scalpPaperValidationEnabled !== false;
			if (scalpTestnetValidation) scalpTestnetValidation.checked = cfg.scalpTestnetValidationEnabled === true;
			if (scalpQuantAggressiveDirect) scalpQuantAggressiveDirect.checked = cfg.scalpQuantAggressiveDirectEnabled === true;
			if (scalpQuantShortBackoff) scalpQuantShortBackoff.value = String(cfg.scalpQuantShortBackoffMs ?? 20000);
			if (scalpBootstrapMaxOpenedTrades) scalpBootstrapMaxOpenedTrades.value = String(cfg.scalpBootstrapMaxOpenedTrades ?? 10);
			if (scalpBootstrapQuotaStatus && data.bootstrapQuota) {
				const quota = data.bootstrapQuota;
				scalpBootstrapQuotaStatus.textContent = quota.exhausted
					? `已用 ${quota.used}/${quota.limit}，当前额度已用尽；提高上限会增加剩余额度，不会清零历史`
					: `已用 ${quota.used}/${quota.limit}，剩余 ${quota.remaining} 笔；仅测试网有效`;
				scalpBootstrapQuotaStatus.dataset.state = quota.exhausted ? 'exhausted' : 'available';
			}
			if (scalpMinEdge) scalpMinEdge.value = String(cfg.scalpMinEdgeBps ?? 8);
			if (scalpMaxSpread) scalpMaxSpread.value = String(cfg.scalpMaxSpreadBps ?? 3);
			if (scalpMinDepth) scalpMinDepth.value = String(cfg.scalpMinDepth10BpsUsdt ?? 100000);
			if (scalpFundingBlackout) scalpFundingBlackout.value = String(cfg.scalpFundingBlackoutMinutes ?? 5);
			if (scalpMaxPayingFundingRate) scalpMaxPayingFundingRate.value = String(cfg.scalpMaxPayingFundingRate ?? 0.0008);
			this.applyScalpStrategyFamilies(cfg.scalpStrategyFamilies ?? 'momentum_breakout,lob_momentum');
			if (scalpOptimizationReviewEnabled) scalpOptimizationReviewEnabled.checked = cfg.scalpOptimizationReviewEnabled === true;
			if (scalpOptimizationInterval) scalpOptimizationInterval.value = String(cfg.scalpOptimizationIntervalMinutes ?? 240);
			if (scalpOptimizationWindow) scalpOptimizationWindow.value = String(cfg.scalpOptimizationWindowMinutes ?? 240);
			if (scalpOptimizationLimit) scalpOptimizationLimit.value = String(cfg.scalpOptimizationReviewLimit ?? 120);
			if (scalpOptimizationUseLlm) scalpOptimizationUseLlm.checked = cfg.scalpOptimizationUseLlm !== false;
			if (scalpAutoDirectEnabled) scalpAutoDirectEnabled.checked = cfg.scalpAutoDirectEnabled === true;
			if (scalpAutoDirectAllowMainnet) scalpAutoDirectAllowMainnet.checked = cfg.scalpAutoDirectAllowMainnet === true;
			if (scalpAutoDirectMinClosedTrades) scalpAutoDirectMinClosedTrades.value = String(cfg.scalpAutoDirectMinClosedTrades ?? 50);
			if (scalpAutoDirectMinWinRate) scalpAutoDirectMinWinRate.value = String(cfg.scalpAutoDirectMinWinRate ?? 0.52);
			if (scalpAutoDirectMinNetPnl) scalpAutoDirectMinNetPnl.value = String(cfg.scalpAutoDirectMinNetPnlUsdt ?? 0);
			if (scalpAutoReviewOnUnfavorable) scalpAutoReviewOnUnfavorable.checked = cfg.scalpAutoReviewOnUnfavorable !== false;
			if (scalpAutoApplyLlmGuardUpdates) scalpAutoApplyLlmGuardUpdates.checked = cfg.scalpAutoApplyLlmGuardUpdates !== false;
			if (scalpRiskMaxLeverage) scalpRiskMaxLeverage.value = String(cfg.scalpRiskMaxLeverage ?? 3);
			if (scalpRiskMaxPosition) scalpRiskMaxPosition.value = String(cfg.scalpRiskMaxPositionPercent ?? 0.04);
			if (scalpRiskStopLoss) scalpRiskStopLoss.value = String(cfg.scalpRiskStopLossPct ?? 0.006);
			if (scalpRiskTakeProfit) scalpRiskTakeProfit.value = String(cfg.scalpRiskTakeProfitPct ?? 0.009);
			if (scalpRiskMaxLosses) scalpRiskMaxLosses.value = String(cfg.scalpRiskMaxConsecutiveLosses ?? 2);
			if (scalpRiskLossPause) scalpRiskLossPause.value = String(cfg.scalpRiskLossPauseMinutes ?? 45);
			if (scalpRiskMaxDailyLoss) scalpRiskMaxDailyLoss.value = String(cfg.scalpRiskMaxDailyLossUsdt ?? 20);
			if (shortCycleEnabled) shortCycleEnabled.checked = cfg.shortCycleFrequencyEnabled !== false;
			if (shortCycleLlmFallback) shortCycleLlmFallback.checked = cfg.shortCycleLlmFallbackEnabled === true;
			if (shortCycleMode) shortCycleMode.value = cfg.shortCycleFrequencyMode || 'balanced';
			if (shortCycleScalpCooldown) shortCycleScalpCooldown.value = String(cfg.scalpDirectOpenCooldownMs ?? 180000);
			if (shortCycleShortTermCooldown) shortCycleShortTermCooldown.value = String(cfg.shortTermDirectOpenCooldownMs ?? 600000);
			if (shortCycleRateLimit) shortCycleRateLimit.value = String(cfg.shortCycleRateLimitPerMinute ?? 4);
			if (shortCycleLossWindow) shortCycleLossWindow.value = String(cfg.shortCycleLossWindowMinutes ?? 90);
			if (shortCycleMaxLosses) shortCycleMaxLosses.value = String(cfg.shortCycleMaxRecentLosses ?? 3);
			if (shortCycleLossPause) shortCycleLossPause.value = String(cfg.shortCycleLossPauseMinutes ?? 30);
			try {
				const runtimeRes = await fetch('/api/runtime-config');
				const runtimeData = await runtimeRes.json();
				if (runtimeRes.ok === false || !runtimeData.success || !runtimeData.config) throw new Error('运行参数读取失败');
				const runtimeCfg = runtimeData.config || {};
				if (dSPos) dSPos.value = String(runtimeCfg.SCANNER_DIRECT_OPEN_S_POSITION_PERCENT || '0.08');
				if (dAPos) dAPos.value = String(runtimeCfg.SCANNER_DIRECT_OPEN_A_POSITION_PERCENT || '0.05');
				if (dWaitPos) dWaitPos.value = String(runtimeCfg.SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT || '0.04');
				if (scalpQuantEnabled) scalpQuantEnabled.checked = String(runtimeCfg.SCANNER_SCALP_QUANT_ENABLED || (cfg.scalpQuantEnabled ? 'true' : 'false')) === 'true';
				if (scalpQuantExecutionMode) scalpQuantExecutionMode.value = String(runtimeCfg.SCANNER_SCALP_QUANT_EXECUTION_MODE || cfg.scalpQuantExecutionMode || 'shadow');
				if (scalpQuantMinScore) scalpQuantMinScore.value = String(runtimeCfg.SCANNER_SCALP_QUANT_MIN_SCORE || cfg.scalpQuantMinScore || 82);
				if (scalpQuantCooldown) scalpQuantCooldown.value = String(runtimeCfg.SCANNER_SCALP_QUANT_COOLDOWN_MS || cfg.scalpQuantCooldownMs || 300000);
				if (scalpQuantMaxPerMinute) scalpQuantMaxPerMinute.value = String(runtimeCfg.SCANNER_SCALP_QUANT_MAX_PER_MINUTE || cfg.scalpQuantMaxPerMinute || 2);
				if (scalpQuantTopN) scalpQuantTopN.value = String(runtimeCfg.SCANNER_SCALP_QUANT_TOP_N || cfg.scalpQuantTopN || 1);
				if (scalpQuantRankingWindow) scalpQuantRankingWindow.value = String(runtimeCfg.SCANNER_SCALP_QUANT_RANKING_WINDOW_MS || cfg.scalpQuantRankingWindowMs || 5000);
				if (scalpQuantAggressiveDirect) scalpQuantAggressiveDirect.checked = String(runtimeCfg.SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED || (cfg.scalpQuantAggressiveDirectEnabled ? 'true' : 'false')) === 'true';
				if (scalpQuantShortBackoff) scalpQuantShortBackoff.value = String(runtimeCfg.SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS ?? cfg.scalpQuantShortBackoffMs ?? 20000);
				if (scalpBootstrapMaxOpenedTrades) scalpBootstrapMaxOpenedTrades.value = String(runtimeCfg.SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES ?? cfg.scalpBootstrapMaxOpenedTrades ?? 10);
				if (scalpMinEdge) scalpMinEdge.value = String(runtimeCfg.SCANNER_SCALP_MIN_EDGE_BPS || cfg.scalpMinEdgeBps || 8);
				if (scalpMaxSpread) scalpMaxSpread.value = String(runtimeCfg.SCANNER_SCALP_MAX_SPREAD_BPS || cfg.scalpMaxSpreadBps || 3);
				if (scalpMinDepth) scalpMinDepth.value = String(runtimeCfg.SCANNER_SCALP_MIN_DEPTH_10BPS_USDT || cfg.scalpMinDepth10BpsUsdt || 100000);
				if (scalpFundingBlackout) scalpFundingBlackout.value = String(runtimeCfg.SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES || cfg.scalpFundingBlackoutMinutes || 5);
				if (scalpMaxPayingFundingRate) scalpMaxPayingFundingRate.value = String(runtimeCfg.SCANNER_SCALP_MAX_PAYING_FUNDING_RATE || cfg.scalpMaxPayingFundingRate || 0.0008);
				this.applyScalpStrategyFamilies(
					runtimeCfg.SCANNER_SCALP_STRATEGY_FAMILIES ?? cfg.scalpStrategyFamilies ?? 'momentum_breakout,lob_momentum',
				);
				if (scalpOptimizationReviewEnabled) scalpOptimizationReviewEnabled.checked = String(runtimeCfg.SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED || (cfg.scalpOptimizationReviewEnabled ? 'true' : 'false')) === 'true';
				if (scalpOptimizationInterval) scalpOptimizationInterval.value = String(runtimeCfg.SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES || cfg.scalpOptimizationIntervalMinutes || 240);
				if (scalpOptimizationWindow) scalpOptimizationWindow.value = String(runtimeCfg.SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES || cfg.scalpOptimizationWindowMinutes || 240);
				if (scalpOptimizationLimit) scalpOptimizationLimit.value = String(runtimeCfg.SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT || cfg.scalpOptimizationReviewLimit || 120);
				if (scalpOptimizationUseLlm) scalpOptimizationUseLlm.checked = String(runtimeCfg.SCANNER_SCALP_OPTIMIZATION_USE_LLM || (cfg.scalpOptimizationUseLlm === false ? 'false' : 'true')) === 'true';
				if (scalpAutoDirectEnabled) scalpAutoDirectEnabled.checked = String(runtimeCfg.SCANNER_SCALP_AUTO_DIRECT_ENABLED || (cfg.scalpAutoDirectEnabled ? 'true' : 'false')) === 'true';
				if (scalpAutoDirectAllowMainnet) scalpAutoDirectAllowMainnet.checked = String(runtimeCfg.SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET || (cfg.scalpAutoDirectAllowMainnet ? 'true' : 'false')) === 'true';
				if (scalpAutoDirectMinClosedTrades) scalpAutoDirectMinClosedTrades.value = String(runtimeCfg.SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES ?? cfg.scalpAutoDirectMinClosedTrades ?? 50);
				if (scalpAutoDirectMinWinRate) scalpAutoDirectMinWinRate.value = String(runtimeCfg.SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE || cfg.scalpAutoDirectMinWinRate || 0.52);
				if (scalpAutoDirectMinNetPnl) scalpAutoDirectMinNetPnl.value = String(runtimeCfg.SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT ?? cfg.scalpAutoDirectMinNetPnlUsdt ?? 0);
				if (scalpAutoReviewOnUnfavorable) scalpAutoReviewOnUnfavorable.checked = String(runtimeCfg.SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE || (cfg.scalpAutoReviewOnUnfavorable === false ? 'false' : 'true')) === 'true';
				if (scalpAutoApplyLlmGuardUpdates) scalpAutoApplyLlmGuardUpdates.checked = String(runtimeCfg.SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES || (cfg.scalpAutoApplyLlmGuardUpdates === false ? 'false' : 'true')) === 'true';
				if (scalpRiskMaxLeverage) scalpRiskMaxLeverage.value = String(runtimeCfg.SCANNER_SCALP_RISK_MAX_LEVERAGE || cfg.scalpRiskMaxLeverage || 3);
				if (scalpRiskMaxPosition) scalpRiskMaxPosition.value = String(runtimeCfg.SCANNER_SCALP_RISK_MAX_POSITION_PERCENT || cfg.scalpRiskMaxPositionPercent || 0.04);
				if (scalpRiskStopLoss) scalpRiskStopLoss.value = String(runtimeCfg.SCANNER_SCALP_RISK_STOP_LOSS_PCT || cfg.scalpRiskStopLossPct || 0.006);
				if (scalpRiskTakeProfit) scalpRiskTakeProfit.value = String(runtimeCfg.SCANNER_SCALP_RISK_TAKE_PROFIT_PCT || cfg.scalpRiskTakeProfitPct || 0.009);
				if (scalpRiskMaxLosses) scalpRiskMaxLosses.value = String(runtimeCfg.SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES || cfg.scalpRiskMaxConsecutiveLosses || 2);
				if (scalpRiskLossPause) scalpRiskLossPause.value = String(runtimeCfg.SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES || cfg.scalpRiskLossPauseMinutes || 45);
				if (scalpRiskMaxDailyLoss) scalpRiskMaxDailyLoss.value = String(runtimeCfg.SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT || cfg.scalpRiskMaxDailyLossUsdt || 20);
				if (shortCycleLlmFallback) shortCycleLlmFallback.checked = String(runtimeCfg.SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED || (cfg.shortCycleLlmFallbackEnabled ? 'true' : 'false')) === 'true';
				if (autoDryRunUseLlm) autoDryRunUseLlm.checked = String(runtimeCfg.SCANNER_AUTO_DRY_RUN_USE_LLM || 'false') === 'true';
				if (preLlmGateEnabled) preLlmGateEnabled.checked = String(runtimeCfg.SCANNER_PRE_LLM_OPEN_GATE_ENABLED || 'true') !== 'false';
				if (preLlmGateLeverage) preLlmGateLeverage.value = String(runtimeCfg.SCANNER_PRE_LLM_GATE_LEVERAGE || '5');
				if (preLlmGateAmount) preLlmGateAmount.value = String(runtimeCfg.SCANNER_PRE_LLM_GATE_AMOUNT_USDT || '100');
				if (alertLimitEnabled) alertLimitEnabled.checked = String(runtimeCfg.SCANNER_ALERT_LIMIT_ENABLED || 'true') !== 'false';
				if (alertLimitScope) alertLimitScope.value = String(runtimeCfg.SCANNER_ALERT_LIMIT_SCOPE || 'type_direction');
				if (alertLimitWindow) alertLimitWindow.value = String(runtimeCfg.SCANNER_ALERT_BATCH_TTL_MINUTES || '120');
				if (alertMaxPerScope) alertMaxPerScope.value = String(runtimeCfg.SCANNER_ALERT_MAX_PER_SCOPE || '2');
				this.scannerAdmissionConfigLoaded = true;
			} catch {}
			this.refreshConfigDependencyGroups();
		} catch (e) {
			console.warn('加载扫描器准入配置失败:', e);
			this.scannerAdmissionConfigLoaded = false;
		}
	}

	/**
	 * 保存直接信号开仓与短周期策略配置（后端持久化 + 运行时应用）
	 */
	async saveDirectOpenConfig(options = {}) {
		let saveState = null;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return false;
			saveState = this.beginScannerConfigSave('scanner-direct-open', '保存直开 / 短周期 / 量化配置...');
			const scalpStrategyFamilies = this.readScalpStrategyFamilies();
			const updates = {
				directOpenEnabled: !!document.getElementById('direct-open-enabled')?.checked,
				directOpenMinGrade: String(document.getElementById('direct-open-min-grade')?.value || 'S'),
				directOpenRequireDirection: !!document.getElementById('direct-open-require-direction')?.checked,
				directOpenUseEntryWindow: !!document.getElementById('direct-open-use-entry-window')?.checked,
				directOpenMaxLeverage: Number.parseInt(document.getElementById('direct-open-max-leverage')?.value || '5'),
				directOpenMaxPositionPercent: Number.parseFloat(document.getElementById('direct-open-max-position-percent')?.value || '0.18'),
				directOpenCooldownMs: Number.parseInt(document.getElementById('direct-open-cooldown-ms')?.value || '600000'),
				directOpenRateLimitPerMinute: Number.parseInt(document.getElementById('direct-open-rate-limit-per-minute')?.value || '4'),
				directOpenRankingEnabled: !!document.getElementById('direct-open-ranking-enabled')?.checked,
				directOpenRankingWindowMs: Number.parseInt(document.getElementById('direct-open-ranking-window-ms')?.value || '15000'),
				directOpenTopN: Number.parseInt(document.getElementById('direct-open-top-n')?.value || '2'),
				directOpenMaxPerDirection: Number.parseInt(document.getElementById('direct-open-max-per-direction')?.value || '1'),
				directOpenMaxPerCluster: Number.parseInt(document.getElementById('direct-open-max-per-cluster')?.value || '1'),
				scalpQuantEnabled: !!document.getElementById('scalp-quant-enabled')?.checked,
				scalpQuantExecutionMode: String(document.getElementById('scalp-quant-execution-mode')?.value || 'shadow'),
				scalpQuantMinScore: Number.parseFloat(document.getElementById('scalp-quant-min-score')?.value || '82'),
				scalpQuantCooldownMs: Number.parseInt(document.getElementById('scalp-quant-cooldown-ms')?.value || '300000'),
				scalpQuantMaxPerMinute: Number.parseInt(document.getElementById('scalp-quant-max-per-minute')?.value || '2'),
				scalpQuantTopN: Number.parseInt(document.getElementById('scalp-quant-top-n')?.value || '1'),
				scalpQuantRankingWindowMs: Number.parseInt(document.getElementById('scalp-quant-ranking-window-ms')?.value || '5000'),
				scalpQuantAggressiveDirectEnabled: !!document.getElementById('scalp-quant-aggressive-direct-enabled')?.checked,
				scalpPaperValidationEnabled: document.getElementById('scalp-paper-validation-enabled')?.checked !== false,
				scalpTestnetValidationEnabled: !!document.getElementById('scalp-testnet-validation-enabled')?.checked,
				scalpQuantShortBackoffMs: Number.parseInt(document.getElementById('scalp-quant-short-backoff-ms')?.value || '20000'),
				scalpBootstrapMaxOpenedTrades: Number.parseInt(document.getElementById('scalp-bootstrap-max-opened-trades')?.value || '10'),
				scalpMinEdgeBps: Number.parseFloat(document.getElementById('scalp-min-edge-bps')?.value || '8'),
				scalpMaxSpreadBps: Number.parseFloat(document.getElementById('scalp-max-spread-bps')?.value || '3'),
				scalpMinDepth10BpsUsdt: Number.parseInt(document.getElementById('scalp-min-depth-10bps-usdt')?.value || '100000'),
				scalpFundingBlackoutMinutes: Number.parseInt(document.getElementById('scalp-funding-blackout-minutes')?.value || '5'),
				scalpMaxPayingFundingRate: Number.parseFloat(document.getElementById('scalp-max-paying-funding-rate')?.value || '0.0008'),
				scalpStrategyFamilies,
				scalpRiskMaxLeverage: Number.parseInt(document.getElementById('scalp-risk-max-leverage')?.value || '3'),
				scalpRiskMaxPositionPercent: Number.parseFloat(document.getElementById('scalp-risk-max-position-percent')?.value || '0.04'),
				scalpRiskStopLossPct: Number.parseFloat(document.getElementById('scalp-risk-stop-loss-pct')?.value || '0.006'),
				scalpRiskTakeProfitPct: Number.parseFloat(document.getElementById('scalp-risk-take-profit-pct')?.value || '0.009'),
				scalpRiskMaxConsecutiveLosses: Number.parseInt(document.getElementById('scalp-risk-max-consecutive-losses')?.value || '2'),
				scalpRiskLossPauseMinutes: Number.parseInt(document.getElementById('scalp-risk-loss-pause-minutes')?.value || '45'),
				scalpRiskMaxDailyLossUsdt: Number.parseFloat(document.getElementById('scalp-risk-max-daily-loss-usdt')?.value || '20'),
				scalpOptimizationReviewEnabled: !!document.getElementById('scalp-optimization-review-enabled')?.checked,
				scalpOptimizationIntervalMinutes: Number.parseInt(document.getElementById('scalp-optimization-interval-minutes')?.value || '240'),
				scalpOptimizationWindowMinutes: Number.parseInt(document.getElementById('scalp-optimization-window-minutes')?.value || '240'),
				scalpOptimizationReviewLimit: Number.parseInt(document.getElementById('scalp-optimization-review-limit')?.value || '120'),
				scalpOptimizationUseLlm: !!document.getElementById('scalp-optimization-use-llm')?.checked,
				scalpAutoDirectEnabled: !!document.getElementById('scalp-auto-direct-enabled')?.checked,
				scalpAutoDirectAllowMainnet: !!document.getElementById('scalp-auto-direct-allow-mainnet')?.checked,
				scalpAutoDirectMinClosedTrades: Number.parseInt(document.getElementById('scalp-auto-direct-min-closed-trades')?.value || '50'),
				scalpAutoDirectMinWinRate: Number.parseFloat(document.getElementById('scalp-auto-direct-min-win-rate')?.value || '0.52'),
				scalpAutoDirectMinNetPnlUsdt: Number.parseFloat(document.getElementById('scalp-auto-direct-min-net-pnl-usdt')?.value || '0'),
				scalpAutoReviewOnUnfavorable: !!document.getElementById('scalp-auto-review-on-unfavorable')?.checked,
				scalpAutoApplyLlmGuardUpdates: !!document.getElementById('scalp-auto-apply-llm-guard-updates')?.checked,
				shortCycleFrequencyEnabled: !!document.getElementById('short-cycle-frequency-enabled')?.checked,
				shortCycleLlmFallbackEnabled: !!document.getElementById('short-cycle-llm-fallback-enabled')?.checked,
				shortCycleFrequencyMode: String(document.getElementById('short-cycle-frequency-mode')?.value || 'balanced'),
				scalpDirectOpenCooldownMs: Number.parseInt(document.getElementById('short-cycle-scalp-cooldown-ms')?.value || '180000'),
				shortTermDirectOpenCooldownMs: Number.parseInt(document.getElementById('short-cycle-short-term-cooldown-ms')?.value || '600000'),
				shortCycleRateLimitPerMinute: Number.parseInt(document.getElementById('short-cycle-rate-limit-per-minute')?.value || '4'),
				shortCycleLossWindowMinutes: Number.parseInt(document.getElementById('short-cycle-loss-window-minutes')?.value || '90'),
				shortCycleMaxRecentLosses: Number.parseInt(document.getElementById('short-cycle-max-recent-losses')?.value || '3'),
				shortCycleLossPauseMinutes: Number.parseInt(document.getElementById('short-cycle-loss-pause-minutes')?.value || '30'),
			};
			const runtimeUpdates = {
				SCANNER_DIRECT_OPEN_S_POSITION_PERCENT: Number.parseFloat(document.getElementById('direct-open-s-position-percent')?.value || '0.08'),
				SCANNER_DIRECT_OPEN_A_POSITION_PERCENT: Number.parseFloat(document.getElementById('direct-open-a-position-percent')?.value || '0.05'),
				SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT: Number.parseFloat(document.getElementById('direct-open-wait-position-percent')?.value || '0.04'),
				SCANNER_SCALP_QUANT_ENABLED: !!document.getElementById('scalp-quant-enabled')?.checked,
				SCANNER_SCALP_QUANT_EXECUTION_MODE: String(document.getElementById('scalp-quant-execution-mode')?.value || 'shadow'),
				SCANNER_SCALP_QUANT_MIN_SCORE: Number.parseFloat(document.getElementById('scalp-quant-min-score')?.value || '82'),
				SCANNER_SCALP_QUANT_COOLDOWN_MS: Number.parseInt(document.getElementById('scalp-quant-cooldown-ms')?.value || '300000'),
				SCANNER_SCALP_QUANT_MAX_PER_MINUTE: Number.parseInt(document.getElementById('scalp-quant-max-per-minute')?.value || '2'),
				SCANNER_SCALP_QUANT_TOP_N: Number.parseInt(document.getElementById('scalp-quant-top-n')?.value || '1'),
				SCANNER_SCALP_QUANT_RANKING_WINDOW_MS: Number.parseInt(document.getElementById('scalp-quant-ranking-window-ms')?.value || '5000'),
				SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED: !!document.getElementById('scalp-quant-aggressive-direct-enabled')?.checked,
				SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS: Number.parseInt(document.getElementById('scalp-quant-short-backoff-ms')?.value || '20000'),
				SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES: Number.parseInt(document.getElementById('scalp-bootstrap-max-opened-trades')?.value || '10'),
				SCANNER_SCALP_MIN_EDGE_BPS: Number.parseFloat(document.getElementById('scalp-min-edge-bps')?.value || '8'),
				SCANNER_SCALP_MAX_SPREAD_BPS: Number.parseFloat(document.getElementById('scalp-max-spread-bps')?.value || '3'),
				SCANNER_SCALP_MIN_DEPTH_10BPS_USDT: Number.parseInt(document.getElementById('scalp-min-depth-10bps-usdt')?.value || '100000'),
				SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES: Number.parseInt(document.getElementById('scalp-funding-blackout-minutes')?.value || '5'),
				SCANNER_SCALP_MAX_PAYING_FUNDING_RATE: Number.parseFloat(document.getElementById('scalp-max-paying-funding-rate')?.value || '0.0008'),
				SCANNER_SCALP_STRATEGY_FAMILIES: scalpStrategyFamilies,
				SCANNER_SCALP_RISK_MAX_LEVERAGE: Number.parseInt(document.getElementById('scalp-risk-max-leverage')?.value || '3'),
				SCANNER_SCALP_RISK_MAX_POSITION_PERCENT: Number.parseFloat(document.getElementById('scalp-risk-max-position-percent')?.value || '0.04'),
				SCANNER_SCALP_RISK_STOP_LOSS_PCT: Number.parseFloat(document.getElementById('scalp-risk-stop-loss-pct')?.value || '0.006'),
				SCANNER_SCALP_RISK_TAKE_PROFIT_PCT: Number.parseFloat(document.getElementById('scalp-risk-take-profit-pct')?.value || '0.009'),
				SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES: Number.parseInt(document.getElementById('scalp-risk-max-consecutive-losses')?.value || '2'),
				SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES: Number.parseInt(document.getElementById('scalp-risk-loss-pause-minutes')?.value || '45'),
				SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT: Number.parseFloat(document.getElementById('scalp-risk-max-daily-loss-usdt')?.value || '20'),
				SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED: !!document.getElementById('scalp-optimization-review-enabled')?.checked,
				SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES: Number.parseInt(document.getElementById('scalp-optimization-interval-minutes')?.value || '240'),
				SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES: Number.parseInt(document.getElementById('scalp-optimization-window-minutes')?.value || '240'),
				SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT: Number.parseInt(document.getElementById('scalp-optimization-review-limit')?.value || '120'),
				SCANNER_SCALP_OPTIMIZATION_USE_LLM: !!document.getElementById('scalp-optimization-use-llm')?.checked,
				SCANNER_SCALP_AUTO_DIRECT_ENABLED: !!document.getElementById('scalp-auto-direct-enabled')?.checked,
				SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET: !!document.getElementById('scalp-auto-direct-allow-mainnet')?.checked,
				SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES: Number.parseInt(document.getElementById('scalp-auto-direct-min-closed-trades')?.value || '50'),
				SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE: Number.parseFloat(document.getElementById('scalp-auto-direct-min-win-rate')?.value || '0.52'),
				SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT: Number.parseFloat(document.getElementById('scalp-auto-direct-min-net-pnl-usdt')?.value || '0'),
				SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE: !!document.getElementById('scalp-auto-review-on-unfavorable')?.checked,
				SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES: !!document.getElementById('scalp-auto-apply-llm-guard-updates')?.checked,
				SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED: !!document.getElementById('short-cycle-llm-fallback-enabled')?.checked,
			};
            if (options.scope === 'scalp') {
                for (const key of Object.keys(updates)) {
                    if (!key.startsWith('scalp') || key === 'scalpDirectOpenCooldownMs') delete updates[key];
                }
                for (const key of Object.keys(runtimeUpdates)) {
                    if (!key.startsWith('SCANNER_SCALP_')) delete runtimeUpdates[key];
                }
            }
			const res = await fetch('/api/scanner/config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates }),
			});
			const data = await res.json();
			const runtimeRes = await fetch('/api/runtime-config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates: runtimeUpdates }),
			});
			const runtimeData = await runtimeRes.json();
			if (data.success && runtimeData.success) {
				await this.loadScannerAdmissionConfig();
				this.finishScannerConfigSave(saveState);
				this.showToast('SCANNER', options.scope === 'scalp' ? '原超短线参数已保存' : '直接开仓与短周期策略已保存并生效', 'success');
				await this.updateStatus();
                return true;
			} else {
				this.failScannerConfigSave(saveState, data.message || runtimeData.message || '保存失败');
				this.showToast('ERROR', data.message || runtimeData.message || '保存失败', 'error');
                return false;
			}
		} catch (e) {
			console.error('保存直接开仓与短周期策略失败:', e);
			this.failScannerConfigSave(saveState, e?.message || '保存失败');
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
            return false;
		}
	}

	/**
	 * 保存扫描端AI快速执行配置
	 */
	async saveScannerAutoConfig() {
		let saveState = null;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			saveState = this.beginScannerConfigSave('scanner-auto', '保存扫描端AI配置...');
			const updates = {
				autoEnabled: !!document.getElementById('scanner-auto-enabled')?.checked,
				autoDryRun: !!document.getElementById('scanner-auto-dry-run')?.checked,
				autoForwardToTrading: !!document.getElementById('scanner-auto-forward-to-trading')?.checked,
				autoMinGrade: String(document.getElementById('scanner-auto-min-grade')?.value || 'A'),
				autoModelName: String(document.getElementById('scanner-auto-model-name')?.value || '').trim(),
				autoConfidenceThreshold: Number.parseFloat(document.getElementById('scanner-auto-confidence')?.value || '0.7'),
				autoTemperature: Number.parseFloat(document.getElementById('scanner-auto-temperature')?.value || '0.2'),
				autoMaxSteps: Number.parseInt(document.getElementById('scanner-auto-max-steps')?.value || '10'),
				autoMaxTokens: Number.parseInt(document.getElementById('scanner-auto-max-tokens')?.value || '1200'),
				autoCooldownMs: Number.parseInt(document.getElementById('scanner-auto-cooldown-ms')?.value || '300000'),
				autoRateLimitPerMinute: Number.parseInt(document.getElementById('scanner-auto-rate-limit')?.value || '10'),
				autoMaxPositionsPerSymbol: Number.parseInt(document.getElementById('scanner-auto-max-positions-per-symbol')?.value || '1'),
			};
			const res = await fetch('/api/scanner/config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates }),
			});
			const data = await res.json();
			const runtimeUpdates = {
				SCANNER_AUTO_DRY_RUN_USE_LLM: !!document.getElementById('scanner-auto-dry-run-use-llm')?.checked,
			};
			const runtimeRes = await fetch('/api/runtime-config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates: runtimeUpdates }),
			});
			const runtimeData = await runtimeRes.json();
			if (data.success && runtimeData.success) {
				this.finishScannerConfigSave(saveState);
				this.showToast('SCANNER', '扫描端AI配置已保存并生效', 'success');
				await this.updateStatus();
			} else {
				this.failScannerConfigSave(saveState, data.message || runtimeData.message || '保存失败');
				this.showToast('ERROR', data.message || '保存失败', 'error');
			}
		} catch (e) {
			console.error('保存扫描端AI配置失败:', e);
			this.failScannerConfigSave(saveState, e?.message || '保存失败');
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
		}
	}

	/**
	 * 加载分层扫描配置（后端持久化）
	 */
	async loadTieredScanConfig() {
		try {
			const res = await fetch('/api/scanner/config', { headers: this.getAuthHeaders() });
			const data = await res.json();
			if (!data.success) return;
			const cfg = data.config || {};
			const discoveryFields = document.getElementById('tiered-discovery-fields');
			if (discoveryFields) discoveryFields.innerHTML = this.renderDiscoveryConfigFields(cfg, 'tiered');
			const tEnabled = document.getElementById('tiered-scan-enabled');
			const tBlacklistDiscovery = document.getElementById('tiered-blacklist-discovery-only');
			const tCoarse = document.getElementById('tiered-coarse-interval');
			const tFine = document.getElementById('tiered-fine-interval');
			const tPoolSize = document.getElementById('tiered-pool-size');
			const tMaxScan = document.getElementById('tiered-max-scan-symbols');
			const tMinVol = document.getElementById('tiered-min-volume');
			const tMaxSpread = document.getElementById('tiered-max-spread');
			const tCacheTtl = document.getElementById('tiered-cache-ttl');
			const tCacheConcurrency = document.getElementById('tiered-cache-concurrency');
			const tCacheInterval = document.getElementById('tiered-cache-min-interval');
			if (tEnabled) tEnabled.checked = cfg.tieredScanEnabled !== false; // 默认启用
			if (tBlacklistDiscovery) tBlacklistDiscovery.checked = cfg.blacklistDiscoveryOnly !== false;
			if (tCoarse) tCoarse.value = String(cfg.tieredCoarseInterval ?? 60000);
			if (tFine) tFine.value = String(cfg.tieredFineInterval ?? 15000);
			if (tPoolSize) tPoolSize.value = String(cfg.tieredPoolSize ?? 30);
			if (tMaxScan) tMaxScan.value = String(cfg.maxScanSymbols ?? 50);
			if (tMinVol) tMinVol.value = String(cfg.tieredMinVolume ?? 10000000);
			if (tMaxSpread) tMaxSpread.value = String(cfg.tieredMaxSpreadPct ?? 0.003);
			if (tCacheTtl) tCacheTtl.value = String(cfg.cacheTtlMs ?? 120000);
			if (tCacheConcurrency) tCacheConcurrency.value = String(cfg.cacheMaxConcurrency ?? 3);
			if (tCacheInterval) tCacheInterval.value = String(cfg.cacheMinFetchIntervalMs ?? 300);
			if (document.getElementById('tab-config')?.dataset?.configReadonly === '1') {
				window.monitor?.setConfigReadOnly?.(true);
			}
		} catch (e) {
			console.warn('加载分层扫描配置失败:', e);
		}
	}

	/**
	 * 保存分层扫描配置（后端持久化 + 运行时应用）
	 */
	async saveTieredScanConfig() {
		let saveState = null;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			saveState = this.beginScannerConfigSave('scanner-tiered', '保存分层扫描配置...');
			const getNum = (id, def) => {
				const el = document.getElementById(id);
				const n = Number.parseFloat(el?.value ?? '');
				return Number.isFinite(n) ? n : def;
			};
			const updates = {
				tieredScanEnabled: !!document.getElementById('tiered-scan-enabled')?.checked,
				blacklistDiscoveryOnly: !!document.getElementById('tiered-blacklist-discovery-only')?.checked,
				tieredCoarseInterval: Math.max(10000, Math.floor(getNum('tiered-coarse-interval', 60000))),
				tieredFineInterval: Math.max(5000, Math.floor(getNum('tiered-fine-interval', 15000))),
				tieredPoolSize: Math.max(5, Math.min(200, Math.floor(getNum('tiered-pool-size', 30)))),
				maxScanSymbols: Math.max(5, Math.min(300, Math.floor(getNum('tiered-max-scan-symbols', 50)))),
				tieredMinVolume: Math.max(0, Math.floor(getNum('tiered-min-volume', 10000000))),
				tieredMaxSpreadPct: Math.max(0, getNum('tiered-max-spread', 0.003)),
				cacheTtlMs: Math.max(10000, Math.floor(getNum('tiered-cache-ttl', 120000))),
				cacheMaxConcurrency: Math.max(1, Math.min(20, Math.floor(getNum('tiered-cache-concurrency', 3)))),
				cacheMinFetchIntervalMs: Math.max(0, Math.floor(getNum('tiered-cache-min-interval', 300))),
				...this.readDiscoveryConfigFields('tiered'),
			};
			const res = await fetch('/api/scanner/config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates }),
			});
			const data = await res.json();
			if (data.success) {
				this.finishScannerConfigSave(saveState);
				this.showToast('SCANNER', '分层扫描配置已保存并生效', 'success');
				await this.updateStatus();
			} else {
				this.failScannerConfigSave(saveState, data.message || '保存失败');
				this.showToast('ERROR', data.message || '保存失败', 'error');
			}
		} catch (e) {
			console.error('保存分层扫描配置失败:', e);
			this.failScannerConfigSave(saveState, e?.message || '保存失败');
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
		}
	}

	/**
	 * 加载聚合器配置（后端持久化）
	 */
	async loadAggregatorConfig() {
		try {
			const res = await fetch('/api/scanner/config', { headers: this.getAuthHeaders() });
			const data = await res.json();
			if (!data.success) return;
			const cfg = data.config || {};
			const setVal = (id, v) => {
				const el = document.getElementById(id);
				if (!el) return;
				el.value = String(v ?? '');
			};
			const setChk = (id, v) => {
				const el = document.getElementById(id);
				if (!el) return;
				el.checked = !!v;
			};
			setVal('agg-conflictPenalty', cfg.conflictPenalty);
			setVal('agg-warningPenalty', cfg.warningPenalty);
			setChk('agg-penalizeEachError', cfg.penalizeEachError);
			setVal('agg-depsPenalty', cfg.depsPenalty);
			setChk('agg-skipIfMissingDeps', cfg.skipIfMissingDeps);
			setChk('agg-enableIntensityPenalty', cfg.enableIntensityPenalty);
			setVal('agg-intensityThresholdScore', cfg.intensityThresholdScore);
			setVal('agg-intensityThresholdWeight', cfg.intensityThresholdWeight);
			setVal('agg-errorIntensityPenalty', cfg.errorIntensityPenalty);
			setVal('agg-warningIntensityPenalty', cfg.warningIntensityPenalty);
			setChk('agg-enableDynamicSeverity', cfg.enableDynamicSeverity);
			setVal('agg-dynamicSeverityScoreThreshold', cfg.dynamicSeverityScoreThreshold);
			setVal('agg-dynamicSeverityWeightThreshold', cfg.dynamicSeverityWeightThreshold);
			setVal('agg-temporalWindowMs', cfg.temporalWindowMs);
			const modeEl = document.getElementById('agg-temporalToleranceMode');
			if (modeEl && cfg.temporalToleranceMode) modeEl.value = cfg.temporalToleranceMode;
			setChk('forward-eval-enabled', cfg.enableForwardEvaluation);
			setVal('forward-horizon-minutes', cfg.forwardHorizonMinutes);
			setVal('forward-min-win-probability', cfg.forwardMinWinProbability);
			setVal('forward-min-risk-reward', cfg.forwardMinRiskReward);
			setVal('forward-max-uncertainty', cfg.forwardMaxUncertainty);
			setChk('forward-wait-as-block', cfg.forwardWaitAsBlock);
			const regimeEl = document.getElementById('forward-regime-thresholds');
			const regimeThresholds = cfg.forwardRegimeThresholds || {};
			if (regimeEl) regimeEl.value = JSON.stringify(regimeThresholds, null, 2);
			this.renderForwardRegimeThresholdEditor(regimeThresholds);
		} catch (e) {
			console.warn('加载聚合器配置失败:', e);
		}
	}

	/**
	 * 保存聚合器配置（后端持久化 + 运行时应用）
	 */
	async saveAggregatorConfig() {
		let saveState = null;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			saveState = this.beginScannerConfigSave('scanner-aggregator', '保存聚合器配置...');
			const getNum = (id, def) => {
				const el = document.getElementById(id);
				const v = Number.parseFloat(el?.value || String(def));
				return Number.isFinite(v) ? v : def;
			};
			const getChk = (id) => {
				const el = document.getElementById(id);
				return !!(el && el.checked);
			};
			const getSel = (id, def) => {
				const el = document.getElementById(id);
				return String(el?.value || def);
			};
			const regimeThresholds = this.collectForwardRegimeThresholds();
			const regimeEl = document.getElementById('forward-regime-thresholds');
			if (regimeEl) regimeEl.value = JSON.stringify(regimeThresholds, null, 2);
			const payload = {
				conflictPenalty: getNum('agg-conflictPenalty', 0.85),
				warningPenalty: getNum('agg-warningPenalty', 1.0),
				penalizeEachError: getChk('agg-penalizeEachError'),
				depsPenalty: getNum('agg-depsPenalty', 0.9),
				skipIfMissingDeps: getChk('agg-skipIfMissingDeps'),
				enableIntensityPenalty: getChk('agg-enableIntensityPenalty'),
				intensityThresholdScore: getNum('agg-intensityThresholdScore', 80),
				intensityThresholdWeight: getNum('agg-intensityThresholdWeight', 1.0),
				errorIntensityPenalty: getNum('agg-errorIntensityPenalty', 0.95),
				warningIntensityPenalty: getNum('agg-warningIntensityPenalty', 0.98),
				enableDynamicSeverity: getChk('agg-enableDynamicSeverity'),
				dynamicSeverityScoreThreshold: getNum('agg-dynamicSeverityScoreThreshold', 80),
				dynamicSeverityWeightThreshold: getNum('agg-dynamicSeverityWeightThreshold', 1.0),
				temporalWindowMs: getNum('agg-temporalWindowMs', 60000),
				temporalToleranceMode: getSel('agg-temporalToleranceMode', 'deescalate'),
				enableForwardEvaluation: getChk('forward-eval-enabled'),
				forwardHorizonMinutes: getNum('forward-horizon-minutes', 30),
				forwardMinWinProbability: getNum('forward-min-win-probability', 0.56),
				forwardMinRiskReward: getNum('forward-min-risk-reward', 1.15),
				forwardMaxUncertainty: getNum('forward-max-uncertainty', 0.72),
				forwardWaitAsBlock: getChk('forward-wait-as-block'),
				forwardRegimeThresholds: regimeThresholds,
			};
			const res = await fetch('/api/scanner/config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates: payload }),
			});
			const data = await res.json();
			if (data.success) {
				this.finishScannerConfigSave(saveState);
				this.showToast('SCANNER', '聚合器配置已保存并生效', 'success');
				await this.updateStatus();
			} else {
				this.failScannerConfigSave(saveState, data.message || '保存失败');
				this.showToast('ERROR', data.message || '保存失败', 'error');
			}
		} catch (e) {
			console.error('保存聚合器配置失败:', e);
			this.failScannerConfigSave(saveState, e?.message || '保存失败');
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
		}
	}

	/**
	 * 保存扫描器准入配置（后端持久化 + 运行时应用）
	 */
	async saveScannerAdmissionConfig() {
		let saveState = null;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			saveState = this.beginScannerConfigSave('scanner-admission', '保存扫描器准入配置...');
			const sel = document.getElementById('scanner-min-grade');
			const val = sel ? sel.value : 'B';
			const bridgeSel = document.getElementById('scanner-bridge-min-grade');
			const bridgeVal = bridgeSel ? bridgeSel.value : 'A';
			const llmSel = document.getElementById('scanner-llm-min-grade');
			const llmVal = llmSel ? llmSel.value : 'A';
			const llmMax = document.getElementById('scanner-llm-max-per-minute');
			const llmMaxVal = llmMax ? Number.parseInt(llmMax.value || '10') : 10;
			const positionCycleLlmMinGrade = document.getElementById('scanner-position-cycle-llm-min-grade');
			const positionCycleLlmMinScore = document.getElementById('scanner-position-cycle-llm-min-score');
			const positionCycleLlmMaxPerHour = document.getElementById('scanner-position-cycle-llm-max-per-hour');
			const llmHighOnly = document.getElementById('scanner-llm-high-value-only');
			const llmMinWin = document.getElementById('scanner-llm-min-forward-win');
			const llmMinRr = document.getElementById('scanner-llm-min-rr');
			const llmMaxUncertainty = document.getElementById('scanner-llm-max-uncertainty');
			const llmRequirePass = document.getElementById('scanner-llm-require-forward-pass');
			const llmOpportunityEnabled = document.getElementById('scanner-llm-opportunity-review-enabled');
			const llmOpportunityScoreMin = document.getElementById('scanner-llm-opportunity-score-min');
			const reflectionGateEnabled = document.getElementById('scanner-reflection-gate-enabled');
			const reflectionMinAccuracy = document.getElementById('scanner-reflection-min-accuracy');
			const reflectionMinSamples = document.getElementById('scanner-reflection-min-samples');
			const reflectionAction = document.getElementById('scanner-reflection-action');
			const preLlmGateEnabled = document.getElementById('scanner-pre-llm-open-gate-enabled');
			const preLlmGateLeverage = document.getElementById('scanner-pre-llm-gate-leverage');
			const preLlmGateAmount = document.getElementById('scanner-pre-llm-gate-amount');
			const res = await fetch('/api/scanner/config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({
					updates: {
						minSignalGrade: val,
						bridgeMinGrade: bridgeVal,
						llmTriggerMinGrade: llmVal,
						llmTriggerMaxPerMinute: llmMaxVal,
						positionCycleLlmMinGrade: positionCycleLlmMinGrade?.value || 'A',
						positionCycleLlmMinScore: Number.parseFloat(positionCycleLlmMinScore?.value || '86'),
						positionCycleLlmMaxPerHour: Number.parseInt(positionCycleLlmMaxPerHour?.value || '6'),
						llmReviewHighValueOnly: !!llmHighOnly?.checked,
						llmReviewMinForwardWinProbability: Number.parseFloat(llmMinWin?.value || '0.62'),
						llmReviewMinRiskReward: Number.parseFloat(llmMinRr?.value || '1.15'),
						llmReviewMaxUncertainty: Number.parseFloat(llmMaxUncertainty?.value || '0.62'),
						llmReviewRequireForwardPass: !!llmRequirePass?.checked,
						llmOpportunityReviewEnabled: !!llmOpportunityEnabled?.checked,
						llmOpportunityReviewScoreMin: Number.parseFloat(llmOpportunityScoreMin?.value || '92'),
						reflectionGateEnabled: !!reflectionGateEnabled?.checked,
						reflectionMinAccuracy: Number.parseFloat(reflectionMinAccuracy?.value || '0.38'),
						reflectionMinSamples: Number.parseInt(reflectionMinSamples?.value || '8'),
						reflectionAction: ['degrade', 'block'].includes(reflectionAction?.value) ? reflectionAction.value : 'degrade',
					},
				}),
			});
			const data = await res.json();
			const runtimeUpdates = {
				SCANNER_PRE_LLM_OPEN_GATE_ENABLED: !!preLlmGateEnabled?.checked,
				SCANNER_PRE_LLM_GATE_LEVERAGE: Number.parseInt(preLlmGateLeverage?.value || '5'),
				SCANNER_PRE_LLM_GATE_AMOUNT_USDT: Number.parseFloat(preLlmGateAmount?.value || '100'),
			};
			const runtimeRes = await fetch('/api/runtime-config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates: runtimeUpdates }),
			});
			const runtimeData = await runtimeRes.json();
			if (data.success && runtimeData.success) {
				this.finishScannerConfigSave(saveState);
				this.showToast('SCANNER', '信号准入标准已保存并生效', 'success');
				await this.updateStatus();
			} else {
				this.failScannerConfigSave(saveState, data.message || runtimeData.message || '保存失败');
				this.showToast('ERROR', data.message || runtimeData.message || '保存失败', 'error');
			}
		} catch (e) {
			console.error('保存扫描器准入配置失败:', e);
			this.failScannerConfigSave(saveState, e?.message || '保存失败');
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
		}
	}

	/**
	 * 绑定运行参数输入的基础事件（可选）
	 */
	bindRuntimeParamHandlers() {
		// 中文注释：当前不需要复杂联动，留空以便后续扩展
	}

	applyScannerRuntimeConfigToForm(cfg = {}) {
		const setChecked = (id, value) => {
			const el = document.getElementById(id);
			if (el) el.checked = !!value;
		};
		const setValue = (id, value, fallback) => {
			const el = document.getElementById(id);
			if (el) el.value = String(value ?? fallback);
		};
		setChecked('scanner-rest-enabled', cfg.restEnabled);
		setChecked('scanner-ws-enabled', cfg.wsEnabled);
		setValue('scanner-rest-interval', cfg.restInterval, 10000);
		setValue('scanner-process-interval', cfg.processInterval, 5000);
		setValue('scanner-signal-cooldown', cfg.signalCooldown, 300000);
		setValue('cache-funding-ttl', cfg.fundingRateCacheTtlMs, 300000);
		setValue('cache-oi-ttl', cfg.openInterestCacheTtlMs, 300000);
		window.monitor?.updateConfigDependencyGroups?.();
	}

	/**
	 * 保存扫描器运行参数（后端持久化 + 运行时应用）
	 */
	async saveScannerRuntimeParams() {
		let saveState = null;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			saveState = this.beginScannerConfigSave('scanner-runtime', '保存扫描器运行参数...');
			const restEnabled = document.getElementById('scanner-rest-enabled');
			const wsEnabled = document.getElementById('scanner-ws-enabled');
			const restInterval = document.getElementById('scanner-rest-interval');
			const processInterval = document.getElementById('scanner-process-interval');
			const signalCooldown = document.getElementById('scanner-signal-cooldown');
			const alertLimitEnabled = document.getElementById('scanner-alert-limit-enabled');
			const alertLimitScope = document.getElementById('scanner-alert-limit-scope');
			const alertLimitWindow = document.getElementById('scanner-alert-limit-window');
			const alertMaxPerScope = document.getElementById('scanner-alert-max-per-scope');
			const payload = {
				restEnabled: !!(restEnabled && restEnabled.checked),
				wsEnabled: !!(wsEnabled && wsEnabled.checked),
				restInterval: Number.parseInt(restInterval?.value || '10000'),
				processInterval: Number.parseInt(processInterval?.value || '5000'),
				signalCooldown: Number.parseInt(signalCooldown?.value || '300000'),
				fundingRateCacheTtlMs: Number.parseInt(document.getElementById('cache-funding-ttl')?.value || '300000'),
				openInterestCacheTtlMs: Number.parseInt(document.getElementById('cache-oi-ttl')?.value || '300000'),
			};
			const res = await fetch('/api/scanner/config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates: payload }),
			});
			const data = await res.json();
			const alertRuntimeRes = await fetch('/api/runtime-config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({
					updates: {
						SCANNER_ALERT_LIMIT_ENABLED: !!alertLimitEnabled?.checked,
						SCANNER_ALERT_LIMIT_SCOPE: String(alertLimitScope?.value || 'type_direction'),
						SCANNER_ALERT_BATCH_TTL_MINUTES: Number.parseInt(alertLimitWindow?.value || '120'),
						SCANNER_ALERT_MAX_PER_SCOPE: Number.parseInt(alertMaxPerScope?.value || '2'),
					},
				}),
			});
			const alertRuntimeData = await alertRuntimeRes.json();
			if (data.success && alertRuntimeData.success) {
				if (data.config) {
					this.scannerConfig = data.config;
					this.applyScannerRuntimeConfigToForm(data.config);
				} else {
					this._scannerConfigLoadPromise = null;
					await this.loadScannerAdmissionConfig();
				}
				this._scannerConfigLoadPromise = null;
				this.finishScannerConfigSave(saveState);
				this.showToast('SCANNER', '运行参数已保存并生效', 'success');
				await this.updateStatus();
			} else {
				this.failScannerConfigSave(saveState, data.message || alertRuntimeData.message || '保存失败');
				this.showToast('ERROR', data.message || '保存失败', 'error');
			}
		} catch (e) {
			console.error('保存扫描器运行参数失败:', e);
			this.failScannerConfigSave(saveState, e?.message || '保存失败');
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
		}
	}

	/**
	 * 加载并渲染反追涨杀跌运行参数
	 */
	async loadAntiChaseRuntime() {
		try {
			const res = await fetch('/api/runtime-config');
			const data = await res.json();
			if (!data.success) return;
			const cfg = data.config || {};
			const p = document.getElementById('price-spike-percent');
			const v = document.getElementById('volume-spike-multiplier');
			const m = document.getElementById('anti-chase-mode');
			const ema = document.getElementById('anti-chase-ema-deviation-pct');
			const cm = document.getElementById('anti-chase-consecutive-move-pct');
			if (p) p.value = String(cfg.PRICE_SPIKE_PERCENT || '1');
			if (v) v.value = String(cfg.VOLUME_SPIKE_MULTIPLIER || '2');
			if (m) m.value = String(cfg.ANTI_CHASE_MODE || 'degrade');
			if (ema) ema.value = String(cfg.ANTI_CHASE_EMA_DEVIATION_PCT || '2');
			if (cm) cm.value = String(cfg.ANTI_CHASE_CONSECUTIVE_MOVE_PCT || '3');
		} catch (e) {
			console.warn('加载反追涨杀跌参数失败:', e);
		}
	}

	/**
	 * 保存反追涨杀跌运行参数
	 */
	async saveAntiChaseParams() {
		let saveState = null;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			saveState = this.beginScannerConfigSave('scanner-anti-chase', '保存反追价配置...');
			const p = document.getElementById('price-spike-percent');
			const v = document.getElementById('volume-spike-multiplier');
			const m = document.getElementById('anti-chase-mode');
			const ema = document.getElementById('anti-chase-ema-deviation-pct');
			const cm = document.getElementById('anti-chase-consecutive-move-pct');
			const updates = {
				PRICE_SPIKE_PERCENT: Number.parseFloat(p?.value || '1'),
				VOLUME_SPIKE_MULTIPLIER: Number.parseFloat(v?.value || '2'),
				ANTI_CHASE_MODE: String(m?.value || 'degrade'),
				ANTI_CHASE_EMA_DEVIATION_PCT: Number.parseFloat(ema?.value || '2'),
				ANTI_CHASE_CONSECUTIVE_MOVE_PCT: Number.parseFloat(cm?.value || '3'),
			};
			const res = await fetch('/api/runtime-config', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates }),
			});
			const data = await res.json();
			if (data.success) {
				this.finishScannerConfigSave(saveState);
				this.showToast('SCANNER', '反追价参数已保存并生效', 'success');
			} else {
				this.failScannerConfigSave(saveState, data.message || '保存失败');
				this.showToast('ERROR', data.message || '保存失败', 'error');
			}
		} catch (e) {
			console.error('保存反追涨杀跌参数失败:', e);
			this.failScannerConfigSave(saveState, e?.message || '保存失败');
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
		}
	}

	/**
	 * 渲染信号列表
	 */
	renderSignals(signals) {
		const container = document.getElementById('scanner-signals-container');
		if (!container) return;

		// 如果没有历史信号，但当前已存在实时信号，则避免清空，保持当前列表
		const hasRealtimeItems = !!container.querySelector('.signal-item');
		if ((!signals || signals.length === 0) && hasRealtimeItems) {
			return;
		}
		if (!signals || signals.length === 0) {
			container.innerHTML = '<div class="mono text-dim" style="text-align: center; padding: 20px;">暂无信号</div>';
			return;
		}

		const filteredSignals = (signals || []).filter((s) => this.passesFilter(s, !!s.__isCandidate, s));
		if (filteredSignals.length === 0) {
			container.innerHTML = '<div class="mono text-dim" style="text-align: center; padding: 20px;">暂无信号</div>';
			return;
		}
		const displaySignals = this.collapseDuplicates ? this.mergeSignalsForDisplay(filteredSignals) : filteredSignals;
		const html = displaySignals.map((s) => this.buildSignalHTML(s, !!s.__isCandidate)).join('');
		container.innerHTML = html;
		// 中文注释：绑定“手工下单”按钮事件
		const btns = container.querySelectorAll('button[data-action="manual-order"]');
		btns.forEach((btn) => {
			btn.addEventListener('click', () => {
				const sym = btn.getAttribute('data-symbol');
				const side = btn.getAttribute('data-side') || '';
				const riskProfile = btn.getAttribute('data-risk-profile') || '';
				const timeHorizon = btn.getAttribute('data-time-horizon') || riskProfile;
				this.openManualOrderModal(sym || '', side || '', { riskProfile, timeHorizon });
			});
		});
	}

	/**
	 * 中文注释：统一构造信号卡片HTML（用于历史渲染与SSE追加），保证样式一致
	 */
	formatLegacyForwardMetric(summary,key,coverageKey,digits=2,scale=1) {
		const value=summary[key],count=summary.coverage?.[coverageKey];
		const text=typeof value==='number'&&Number.isFinite(value)?`${(value*scale).toFixed(digits)}%`:'未知';
		return `${text}（有效 ${Number.isInteger(count)?count:'未知'} / ${Number(summary.total)||0}）`;
	}

	buildSignalHTML(signal, isCandidate) {
		const gradeColor = signal.grade === 'S' ? 'var(--neon-purple)' : signal.grade === 'A' ? 'var(--neon-green)' : signal.grade === 'B' ? 'var(--neon-cyan)' : 'var(--text-dim)';
		const tagText = isCandidate ? `候选/${signal.grade || 'C'}` : `${signal.grade}级`;
		const hasTimestamp = signal.timestamp != null && signal.timestamp !== '' && Number.isFinite(Number(signal.timestamp));
		const timestamp = hasTimestamp ? new Date(Number(signal.timestamp)).toLocaleString(document.documentElement.lang, {
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
		}) : '未知';
		const metric = (value, digits, scale = 1) => value == null || value === '' || !Number.isFinite(Number(value)) ? '未知' : (Number(value) * scale).toFixed(digits);
		const symbol = this.escapeHtml(signal.symbol || '未知');
		const sideHint = String(signal.direction || this.inferSideFromMetadata(signal.metadata) || '').toLowerCase();
		const riskProfile = this.inferManualOrderProfile(signal);
		const timeHorizon = riskProfile;
		const triggerPrice = Number(signal.triggerPrice ?? signal.metadata?.trigger_price ?? signal.marketData?.price);
		const dirLabel = sideHint === 'long' ? '做多' : sideHint === 'short' ? '做空' : '-';
		const filterIds = this.getDisplayFilterIds(signal);
		const filtersHtml = filterIds
			.map((fid) => {
				const name = this.filterNameMap[fid] || (this.defaultFilterNameMap ? this.defaultFilterNameMap[fid] : undefined) || fid;
				const meta = this.getFilterDetail(signal, fid);
				const sc = meta && meta.score !== undefined ? Number(meta.score).toFixed(1) : '';
				const reason = meta && meta.reason ? String(meta.reason) : '';
				return `<div class=\"filter-line\">${name}${sc ? `(${sc})` : ''}${reason ? `：${reason}` : ''}</div>`;
			})
			.join('');
		const forward = signal.metadata?._forwardEvaluation;
		const outcome = signal.metadata?._forwardOutcome;
		const outcomeHtml = outcome
			? `
          <div class="signal-metrics signal-outcome-grid">
            <div class="stat-row"><span class="stat-label">结果</span><span class="stat-val">${outcome.status === 'resolved' ? '已结算' : outcome.status || '-'}</span></div>
            <div class="stat-row"><span class="stat-label">收益</span><span class="stat-val">${outcome.returnPct == null ? '-' : `${Number(outcome.returnPct || 0).toFixed(2)}%`}</span></div>
            <div class="stat-row"><span class="stat-label">MFE</span><span class="stat-val">${outcome.mfePct == null ? '-' : `${Number(outcome.mfePct || 0).toFixed(2)}%`}</span></div>
            <div class="stat-row"><span class="stat-label">MAE</span><span class="stat-val">${outcome.maePct == null ? '-' : `${Number(outcome.maePct || 0).toFixed(2)}%`}</span></div>
            <div class="stat-row"><span class="stat-label">命中</span><span class="stat-val">${outcome.success === undefined ? '-' : outcome.success ? '是' : '否'}</span></div>
          </div>
    `
			: '';
		const forwardHtml = forward
			? `
          <div class="signal-metrics signal-forward-grid">
            <div class="stat-row"><span class="stat-label">市场状态</span><span class="stat-val">${this.formatForwardRegime(forward.regime)}</span></div>
            <div class="stat-row"><span class="stat-label">预测胜率</span><span class="stat-val">${metric(forward.winProbability, 1, 100)}${metric(forward.winProbability, 1, 100) === '未知' ? '' : '%'}</span></div>
            <div class="stat-row"><span class="stat-label">风险收益</span><span class="stat-val">${metric(forward.riskReward, 2)}</span></div>
            <div class="stat-row"><span class="stat-label">不确定性</span><span class="stat-val">${metric(forward.uncertainty, 2)}</span></div>
          </div>
          ${outcomeHtml}
          ${Array.isArray(forward.reasons) && forward.reasons.length ? `<div class="signal-forward-reasons mono text-dim">前瞻原因：${this.escapeHtml(forward.reasons.slice(0, 3).join(' / '))}</div>` : ''}
    `
			: '';
		const borderStyle = isCandidate ? `border-left: 3px dashed ${gradeColor};` : `border-left: 3px solid ${gradeColor};`;
		const disabledAttr = isCandidate ? 'disabled title="候选信号暂不可下单"' : '';
		const scoreVal = Number(signal.score || 0).toFixed(1);
		const safeSymbol = this.escapeHtml(symbol);
		return `
      <div class="signal-item" data-symbol="${safeSymbol}" data-stream-key="${this.escapeHtml(this.getSignalDisplayKey(signal))}" style="${borderStyle}">
        <div class="signal-card-header">
          <div class="signal-card-title">
            <span style="font-weight:bold; color:var(--neon-cyan); font-size:1rem;">${safeSymbol}</span>
            <span class="tag" style="background:${gradeColor}; color:#000;">${this.escapeHtml(tagText)}</span>
            <span class="score-pill"><span class="label">评分</span><span class="val">${scoreVal}</span></span>
          </div>
          <div class="signal-card-time mono text-dim">${this.escapeHtml(timestamp)}</div>
        </div>
        <div class="signal-card-body">
          <div class="signal-filters-block">
            <span class="stat-label">触发过滤器</span>
            <div class="filters-stack">${filtersHtml || '<div class="filter-line text-dim">暂无触发过滤器明细</div>'}</div>
          </div>
          <div class="signal-side-panel">
            <div class="signal-metrics signal-basic-grid">
              <div class="stat-row"><span class="stat-label">触发价</span><span class="stat-val">${Number.isFinite(triggerPrice) && triggerPrice > 0 ? triggerPrice.toFixed(4) : '未知'}</span></div>
              <div class="stat-row"><span class="stat-label">方向</span><span class="stat-val">${dirLabel}</span></div>
            </div>
            ${forwardHtml}
          </div>
          <div class="signal-action-block">
            <button type="button" class="cyber-btn" data-action="manual-order" data-symbol="${safeSymbol}" data-side="${this.escapeHtml(sideHint || '')}" data-risk-profile="${this.escapeHtml(riskProfile)}" data-time-horizon="${this.escapeHtml(timeHorizon)}" style="padding:6px 10px;" ${disabledAttr}>手工下单</button>
            <div class="signal-card-quick-links">
              <button type="button" class="cyber-btn btn-muted signal-quick-btn" data-action="signal-view-kline" data-symbol="${safeSymbol}" title="查看该币种K线">K线</button>
              <button type="button" class="cyber-btn btn-muted signal-quick-btn" data-action="signal-view-ai" data-symbol="${safeSymbol}" title="查看该币种AI决策">决策</button>
            </div>
          </div>
        </div>
      </div>
    `;
	}

	/**
	 * 中文注释：同一币种在同一分钟内只保留最新展示项，避免实时流和历史加载重复刷屏。
	 */
	mergeSignalsForDisplay(signals) {
		const map = new Map();
		for (const item of signals || []) {
			const key = this.getSignalDisplayKey(item);
			const old = map.get(key);
			if (!old) {
				map.set(key, item);
				continue;
			}
			const oldTs = Number(old.timestamp || 0);
			const newTs = Number(item.timestamp || 0);
			if (newTs > oldTs || (newTs === oldTs && old.__isCandidate && !item.__isCandidate)) {
				map.set(key, item);
			}
		}
		return Array.from(map.values()).sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
	}

	/**
	 * 中文注释：展示去重键采用“币种 + 分钟桶”，保留不同时间段内同币种的独立信号。
	 */
	getSignalDisplayKey(signal) {
		const symbol = String(signal?.symbol || '').toUpperCase();
		const ts = Number(signal?.timestamp || Date.now());
		const bucket = Number.isFinite(ts) ? Math.floor(ts / 60000) : Math.floor(Date.now() / 60000);
		return `${symbol}|${bucket}`;
	}

	/**
	 * 中文注释：触发过滤器兼容正式信号 filters、候选 filterResults、前瞻事件 metadata。
	 */
	getDisplayFilterIds(signal) {
		const ids = [];
		const push = (id) => {
			const key = String(id || '').trim();
			if (!key || ids.includes(key)) return;
			ids.push(key);
		};
		if (Array.isArray(signal?.filters)) signal.filters.forEach(push);
		if (Array.isArray(signal?.filterResults)) signal.filterResults.forEach((r) => push(r?.filterId));
		const metadata = signal?.metadata && typeof signal.metadata === 'object' ? signal.metadata : {};
		for (const [key, val] of Object.entries(metadata)) {
			if (!key || key.startsWith('_')) continue;
			if (['trigger_price', 'direction', 'gradeBeforeVeto', 'finalGrade', 'sVetoHit', 'sVetoReasons'].includes(key)) continue;
			if (this.filterNameMap[key] || this.defaultFilterNameMap[key] || (val && typeof val === 'object' && ('score' in val || 'reason' in val))) {
				push(key);
			}
		}
		return ids;
	}

	/**
	 * 中文注释：过滤器明细优先读取 metadata，缺失时回退到候选 filterResults，保证分数和原因不丢。
	 */
	getFilterDetail(signal, filterId) {
		const metadata = signal?.metadata && typeof signal.metadata === 'object' ? signal.metadata : {};
		const fromMetadata = metadata[filterId];
		const fromResult = Array.isArray(signal?.filterResults) ? signal.filterResults.find((r) => String(r?.filterId || '') === String(filterId)) : null;
		return {
			...(fromResult || {}),
			...(fromResult?.metadata || {}),
			...(fromMetadata && typeof fromMetadata === 'object' ? fromMetadata : {}),
		};
	}

	/**
	 * 加载去重器配置（用于界面展示）
	 */
	async loadDeduplicatorConfig() {
		try {
			const response = await fetch('/api/scanner/deduplicator');
			const data = await response.json();
			if (!data.success) return;
			this.renderDeduplicatorConfig(data.config);
		} catch (e) {
			console.error('加载去重器配置失败:', e);
		}
	}

	/**
	 * 渲染去重器配置表单
	 */
	renderDeduplicatorConfig(cfg) {
		const container = document.getElementById('scanner-dedup-container');
		if (!container) return;
		const cg = cfg.cooldownByGrade || {};
		const valS = Number.isFinite(Number(cg.S)) ? Number(cg.S) : Number(cfg.cooldownMs);
		const valA = Number.isFinite(Number(cg.A)) ? Number(cg.A) : Number(cfg.cooldownMs);
		const html = `
      <label class="cfg-item"><span class="stat-label">冷却(ms)</span><input id="dedup-cooldownMs" type="number" class="cyber-input" min="0" step="1" value="${cfg.cooldownMs}"></label>
      <label class="cfg-item"><span class="stat-label">清理间隔(ms)</span><input id="dedup-cleanupInterval" type="number" class="cyber-input" min="0" step="1" value="${cfg.cleanupInterval}"></label>
      <label class="cfg-item"><span class="stat-label">评分变化阈值</span><input id="dedup-minScoreDelta" type="number" class="cyber-input" step="0.1" value="${cfg.minScoreDelta}"></label>
      <label class="cfg-item cfg-item-inline"><span class="stat-label">等级提升绕过</span><input id="dedup-gradeUpgradeBypass" type="checkbox" ${cfg.gradeUpgradeBypass ? 'checked' : ''}></label>
      <label class="cfg-item cfg-item-inline"><span class="stat-label">过滤器组合指纹</span><input id="dedup-fingerprintByFilters" type="checkbox" ${cfg.fingerprintByFilters ? 'checked' : ''}></label>
      <label class="cfg-item"><span class="stat-label">S级冷却(ms)</span><input id="dedup-cooldownMs-S" type="number" class="cyber-input" min="0" step="1" value="${valS}"></label>
      <label class="cfg-item"><span class="stat-label">A级冷却(ms)</span><input id="dedup-cooldownMs-A" type="number" class="cyber-input" min="0" step="1" value="${valA}"></label>
    `;
		container.innerHTML = html;
	}

	/**
	 * 订阅最新信号SSE流
	 */
	subscribeSignalStream() {
		try {
			if (typeof EventSource === 'undefined') return;
			if (this.signalStream) {
				try {
					this.signalStream.close();
				} catch {}
			}
			const params = new URLSearchParams();
			if (this.signalFilters.minGrade) params.set('minGrade', this.signalFilters.minGrade);
			if (this.signalFilters.symbol) params.set('symbol', this.signalFilters.symbol);
			params.set('showCandidates', this.signalFilters.showCandidates ? 'true' : 'false');
			const url = `/api/scanner/signals/stream?${params.toString()}`;
			this.signalStream = new EventSource(url);
			const updateStreamBadge = (text, tone) => {
				const el = document.getElementById('scanner-stream-status');
				if (!el) return;
				el.textContent = text;
				el.dataset.tone = tone;
			};
			this.signalStream.onopen = () => updateStreamBadge('实时流已连接', 'ok');
			this.signalStream.onmessage = (evt) => {
				try {
					if (this.streamPaused) {
						this._pausedStreamCount = (this._pausedStreamCount || 0) + 1;
						const pauseBtn = document.getElementById('scan-pause-stream');
						if (pauseBtn) pauseBtn.textContent = `继续推送 (${this._pausedStreamCount})`;
						return;
					}
					const msg = JSON.parse(evt.data || '{}');
					if (msg?.type === 'signal' && msg.signal) {
						this.appendSignal(msg.signal);
					} else if (msg?.type === 'signals' && Array.isArray(msg.signals)) {
						for (const s of msg.signals) this.appendSignal(s);
					} else if (msg?.type === 'candidates' && Array.isArray(msg.candidates)) {
						for (const c of msg.candidates) this.appendCandidate(c);
					} else if (msg?.type === 'forward_evaluation' && msg.candidate) {
						this.appendCandidate(msg.candidate);
					}
				} catch (e) {
					console.warn('解析SSE消息失败:', e);
				}
			};
			this.signalStream.onerror = () => {
				updateStreamBadge('实时流重连中…', 'warn');
			};
		} catch (e) {
			console.error('订阅最新信号流失败:', e);
		}
	}

	/**
	 * 在界面中追加单条信号卡片（插入顶部）
	 */
	refreshSignalView() {
		const container = document.getElementById('scanner-signals-container');
		if (container) {
			container.innerHTML = '<div class="mono text-dim" style="text-align: center; padding: 20px;">加载中...</div>';
		}
		this.loadSignals();
		this.subscribeSignalStream();
	}

	appendSignal(signal) {
		const container = document.getElementById('scanner-signals-container');
		if (!container) return;
		if (!this.passesFilter(signal, false)) return;
		if (this._signalRead) { this._signalRead.live.unshift(signal); this._signalRead.live.length = Math.min(this._signalRead.live.length, 30); }
		const html = this.buildSignalHTML(signal, false);
		const wrapper = document.createElement('div');
		wrapper.innerHTML = html;
		const item = wrapper.firstElementChild;
		if (!item) return;
		if (this.collapseDuplicates) {
			const key = this.getSignalDisplayKey(signal);
			const exists = container.querySelector(`.signal-item[data-stream-key="${CSS.escape(key)}"]`);
			if (exists) {
				// 将新项插到旧项之前并移除旧项（折叠到最新一条）
				container.insertBefore(item, exists);
				exists.remove();
				this.bindManualOrderButton(item);
				if (this.autoScroll) {
					try {
						container.scrollTop = 0;
					} catch {}
				}
				return;
			}
		}
		const first = container.firstElementChild;
		if (first && first.classList.contains('signal-item')) {
			container.insertBefore(item, first);
		} else {
			container.innerHTML = '';
			container.appendChild(item);
		}
		if (this.autoScroll) {
			try {
				container.scrollTop = 0;
			} catch {}
		}
		const maxItems = 100;
		const items = container.querySelectorAll('.signal-item');
		if (items.length > maxItems) {
			for (let i = maxItems; i < items.length; i++) items[i].remove();
		}
		// 中文注释：为新插入的卡片绑定“手工下单”按钮事件
		this.bindManualOrderButton(item);
	}

	bindManualOrderButton(root) {
		try {
			const btn = root?.querySelector?.('button[data-action="manual-order"]');
			if (!btn) return;
			btn.addEventListener('click', () => {
				const sym = btn.getAttribute('data-symbol');
				const side = btn.getAttribute('data-side') || '';
				const riskProfile = btn.getAttribute('data-risk-profile') || '';
				const timeHorizon = btn.getAttribute('data-time-horizon') || riskProfile;
				this.openManualOrderModal(sym || '', side || '', { riskProfile, timeHorizon });
			});
		} catch {}
	}

	/**
	 * 中文注释：从 metadata 推断默认方向（订单簿不平衡/形态信号）
	 */
	inferSideFromMetadata(metadata) {
		try {
			if (!metadata || typeof metadata !== 'object') return '';
			const obi = metadata['orderbook_imbalance'];
			if (obi && typeof obi.direction === 'string') {
				const d = String(obi.direction).toLowerCase();
				if (d === 'long' || d === 'short') return d;
			}
			const candle = metadata['candle_pattern'];
			if (candle && typeof candle.dir === 'string') {
				const d = String(candle.dir).toLowerCase();
				if (d === 'bullish') return 'long';
				if (d === 'bearish') return 'short';
			}
			return '';
		} catch {
			return '';
		}
	}

	normalizeManualOrderProfile(value) {
		try {
			const raw = String(value || '').trim().toLowerCase();
			if (!raw) return '';
			const normalized = raw.replace(/-/g, '_').replace(/\s+/g, '');
			const aliases = {
				long: 'long_term',
				longterm: 'long_term',
				long_term: 'long_term',
				medium: 'medium_term',
				mid: 'medium_term',
				mediumterm: 'medium_term',
				medium_term: 'medium_term',
				short: 'short_term',
				shortterm: 'short_term',
				short_term: 'short_term',
				scalp: 'scalp',
				ultrashort: 'scalp',
				ultra_short: 'scalp',
			};
			if (aliases[normalized]) return aliases[normalized];
			return this.mapManualOrderTimeframeToProfile(raw);
		} catch {
			return '';
		}
	}

	mapManualOrderTimeframeToProfile(value) {
		const timeframe = String(value || '').trim().toLowerCase().replace(/\s+/g, '');
		if (['1m', '3m', '5m'].includes(timeframe)) return 'scalp';
		if (['30m', '1h'].includes(timeframe)) return 'medium_term';
		if (['4h', '6h', '12h', '1d', '1w'].includes(timeframe)) return 'long_term';
		return '';
	}

	pickManualOrderTimeframeProfile(values) {
		for (const value of values || []) {
			const profile = this.mapManualOrderTimeframeToProfile(value);
			if (profile) return profile;
		}
		return '';
	}

	inferManualOrderStructureProfile(metadata) {
		try {
			const meta = metadata && typeof metadata === 'object' ? metadata : {};
			const structureFilters = [
				'trend_channel',
				'ma_alignment',
				'bollinger_squeeze_breakout',
				'candle_pattern',
				'divergence',
			];
			for (const filterId of structureFilters) {
				const filterMeta = meta[filterId];
				if (!filterMeta || typeof filterMeta !== 'object') continue;
				let profile = '';
				if (filterId === 'ma_alignment') {
					profile = this.pickManualOrderTimeframeProfile([
						filterMeta.dominantTrendTF,
						filterMeta.majorTrendTF,
						filterMeta.timeframe,
						...(Array.isArray(filterMeta.timeframes) ? filterMeta.timeframes : []),
					]);
				} else if (filterId === 'bollinger_squeeze_breakout') {
					profile = this.pickManualOrderTimeframeProfile([
						filterMeta.timeframe,
						filterMeta.timeWindow,
					]);
				} else {
					profile = this.pickManualOrderTimeframeProfile([filterMeta.timeframe]);
				}
				if (profile) return profile;
			}
			return '';
		} catch {
			return '';
		}
	}

	inferManualOrderProfile(signal) {
		try {
			const meta = signal?.metadata && typeof signal.metadata === 'object' ? signal.metadata : {};
			for (const value of [
				signal?.riskProfile,
				signal?.risk_profile,
				signal?.timeHorizon,
				signal?.time_horizon,
				meta.riskProfile,
				meta.risk_profile,
				meta.timeHorizon,
				meta.time_horizon,
			]) {
				const profile = this.normalizeManualOrderProfile(value);
				if (profile) return profile;
			}
			const primaryTimeframe = signal?.timeframe || meta.timeframe;
			if (String(primaryTimeframe || '').trim()) {
				const primaryProfile = this.mapManualOrderTimeframeToProfile(primaryTimeframe);
				return primaryProfile || 'short_term';
			}
			const structureProfile = this.inferManualOrderStructureProfile(meta);
			if (structureProfile) return structureProfile;
			return 'short_term';
		} catch {
			return 'short_term';
		}
	}

	readManualOrderProfileFromForm() {
		const profile = this.normalizeManualOrderProfile(
			document.getElementById('mo-risk-profile')?.value || 'short_term',
		) || 'short_term';
		return { riskProfile: profile, timeHorizon: profile };
	}

	/**
	 * 中文注释：打开手工下单模态并加载信息与初始校验
	 */
	async openManualOrderModal(symbol, sideHint, profileHint = null) {
		const ok = await this.ensureAuthenticated();
		if (!ok) return;
		try {
			const modal = document.getElementById('manual-order-modal');
			// 填充基础信息
			this.updateElement('mo-symbol', symbol);
			this.updateElement('mo-time', new Date().toLocaleString(document.documentElement.lang));
			const sideSel = document.getElementById('mo-side');
			if (sideSel && sideHint) sideSel.value = sideHint;
			const hintProfile = typeof profileHint === 'string'
				? profileHint
				: profileHint?.riskProfile || profileHint?.timeHorizon;
			const profile = this.normalizeManualOrderProfile(hintProfile) || 'short_term';
			const profileSel = document.getElementById('mo-risk-profile');
			if (profileSel) profileSel.value = profile;
			// 加载市场信息
			this.showOverlay('加载币种信息...');
			const infoRes = await fetch(`/api/symbol/info?symbol=${encodeURIComponent(symbol)}`);
			const info = await infoRes.json();
			if (info && info.lastPrice !== undefined) {
				this.updateElement('mo-last', String(info.lastPrice));
				this.updateElement('mo-mark', String(info.markPrice));
				this.updateElement('mo-funding', String(info.fundingRate));
				this.updateElement('mo-change', String(info.change24h));
				this.updateElement('mo-spread', String(info.spread));
			}
			// 初始估算张数
			this.recomputeContractAmount(info);
			// 绑定按钮
			const cancelBtn = document.getElementById('mo-cancel');
			const validateBtn = document.getElementById('mo-validate');
			const submitBtn = document.getElementById('mo-submit');
			// 中文注释：清理旧的点击事件，避免多次绑定导致重复提交
			if (cancelBtn) cancelBtn.onclick = null;
			if (validateBtn) validateBtn.onclick = null;
			if (submitBtn) submitBtn.onclick = null;
			// 中文注释：定义并绑定新的事件处理器（覆盖旧处理器）
			const onCancel = () => {
				try {
					const warnBox = document.getElementById('manual-order-warnings');
					if (warnBox) warnBox.innerHTML = '';
				} catch {}
				modal?.classList.remove('show');
				if (cancelBtn) cancelBtn.onclick = null;
				if (validateBtn) validateBtn.onclick = null;
				if (submitBtn) submitBtn.onclick = null;
			};
			const onValidate = async () => {
				await this.validateCurrentManualOrder(symbol);
			};
			const onSubmit = async () => {
				const ok = await this.submitCurrentManualOrder(symbol);
				// 中文注释：仅在提交成功时清理事件绑定；失败时保留，保证用户能取消或重试
				if (ok) {
					if (submitBtn) submitBtn.onclick = null;
					if (validateBtn) validateBtn.onclick = null;
					if (cancelBtn) cancelBtn.onclick = null;
				}
			};
			if (cancelBtn) cancelBtn.onclick = onCancel;
			if (validateBtn) validateBtn.onclick = onValidate;
			if (submitBtn) submitBtn.onclick = onSubmit;
			// 输入变更时重新估算张数
			const levEl = document.getElementById('mo-leverage');
			const amtEl = document.getElementById('mo-amount');
			if (levEl) levEl.oninput = () => this.recomputeContractAmount(info);
			if (amtEl) amtEl.oninput = () => this.recomputeContractAmount(info);
			// 中文注释：打开面板前清空旧的风险提示
			try {
				document.getElementById('manual-order-warnings').innerHTML = '';
			} catch {}
			modal?.classList.add('show');
			this.hideOverlay();
		} catch (e) {
			this.showToast('ORDER', '打开下单面板失败: ' + e.message, 'error');
			this.hideOverlay();
		}
	}

	/**
	 * 中文注释：根据当前输入与信息估算张数
	 */
	recomputeContractAmount(info) {
		try {
			const lev = Number.parseFloat(document.getElementById('mo-leverage')?.value || '1');
			const amt = Number.parseFloat(document.getElementById('mo-amount')?.value || '0');
			const price = Number(info?.lastPrice || info?.markPrice || 0);
			const mul = Number(info?.quantoMultiplier || 1);
			if (lev > 0 && amt > 0 && price > 0 && mul > 0) {
				const qty = (amt * lev) / (mul * price);
				document.getElementById('mo-contract-amount')?.setAttribute('value', String(qty.toFixed(4)));
			}
		} catch {}
	}

	/**
	 * 中文注释：校验当前面板输入并展示风险提示
	 */
	async validateCurrentManualOrder(symbol) {
		try {
			this.showOverlay('校验下单...');
			const side = String(document.getElementById('mo-side')?.value || 'long');
			const leverage = Number.parseFloat(document.getElementById('mo-leverage')?.value || '1');
			const amountUsdt = Number.parseFloat(document.getElementById('mo-amount')?.value || '0');
			const { riskProfile, timeHorizon } = this.readManualOrderProfileFromForm();
			const res = await fetch('/api/open-position/validate', {
				method: 'POST',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ symbol, side, leverage, amountUsdt, riskProfile, timeHorizon }),
			});
			const data = await res.json();
			const warnBox = document.getElementById('manual-order-warnings');
			if (!data.ok) {
				warnBox && (warnBox.innerHTML = `<div style="color:var(--neon-red)">校验未通过</div>`);
				this.hideOverlay();
				return;
			}
			const warnings = Array.isArray(data.warnings) ? data.warnings : [];
			const blockers = Array.isArray(data.blockers) ? data.blockers : [];
			const lines = [];
			if (warnings.length) lines.push(`<div style="color:var(--neon-yellow)">警告：${warnings.join('；')}</div>`);
			if (blockers.length) lines.push(`<div style="color:var(--neon-red)">阻断：${blockers.join('；')}</div>`);
			warnBox && (warnBox.innerHTML = lines.join(''));
			// 应用后端建议（若提供）
			if (data.suggested) {
				try {
					if (data.suggested.leverage) document.getElementById('mo-leverage').value = String(data.suggested.leverage);
					if (data.suggested.amountUsdt) document.getElementById('mo-amount').value = String(Math.round(data.suggested.amountUsdt));
				} catch {}
			}
			this.hideOverlay();
		} catch (e) {
			this.showToast('ORDER', '校验失败: ' + e.message, 'error');
			this.hideOverlay();
		}
	}

	/**
	 * 中文注释：提交当前面板输入进行下单（支持强开）
	 */
	async submitCurrentManualOrder(symbol) {
		try {
			const authed = await this.ensureAuthenticated();
			if (!authed) return false; // 中文注释：未认证直接返回失败，保持模态可操作
			this.showOverlay('下单中...');
			const side = String(document.getElementById('mo-side')?.value || 'long');
			const leverage = Number.parseFloat(document.getElementById('mo-leverage')?.value || '1');
			const amountUsdt = Number.parseFloat(document.getElementById('mo-amount')?.value || '0');
			const force = !!document.getElementById('mo-force')?.checked;
			const { riskProfile, timeHorizon } = this.readManualOrderProfileFromForm();
			const res = await fetch('/api/open-position', {
				method: 'POST',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ symbol, side, leverage, amountUsdt, force, riskProfile, timeHorizon }),
			});
			const data = await res.json();
			if (data.success) {
				this.showToast('ORDER', data.message || '开仓成功', 'success');
				document.getElementById('manual-order-modal')?.classList.remove('show');
				return true; // 中文注释：成功返回 true
			} else {
				const waiting = data.action === 'wait';
				const eligibleAt = Date.parse(data.eligibleAt);
				const message = (data.message || '开仓失败') + (waiting && Number.isFinite(eligibleAt)
					? `；建议 ${new Date(eligibleAt).toLocaleString()} 后重新检查，届时仍需满足入场条件。` : '');
				const warnBox = document.getElementById('manual-order-warnings');
				if (warnBox) {
					warnBox.textContent = message;
					warnBox.style.color = waiting ? 'var(--neon-yellow)' : 'var(--neon-red)';
				}
				this.showToast('ORDER', message, waiting ? 'warning' : 'error');
				return false; // 中文注释：失败返回 false，保留模态以便调整参数
			}
		} catch (e) {
			this.showToast('ORDER', '下单失败: ' + e.message, 'error');
			return false; // 中文注释：异常同样返回失败
		} finally {
			this.hideOverlay(); // 中文注释：统一在 finally 中关闭遮罩，避免分支遗漏
		}
	}

	/**
	 * 中文注释：遮罩调用的包装函数（优先使用主模块 monitor）
	 */
	showOverlay(text) {
		try {
			if (window.monitor && typeof window.monitor.showOverlay === 'function') window.monitor.showOverlay(text);
			else {
				const ov = document.getElementById('global-overlay');
				const tx = document.getElementById('overlay-text');
				if (tx) tx.textContent = text || '处理中...';
				if (ov) ov.style.display = 'flex';
			}
		} catch {}
	}
	updateOverlay(text) {
		try {
			const tx = document.getElementById('overlay-text');
			if (tx) tx.textContent = text || '处理中...';
		} catch {}
	}
	hideOverlay() {
		try {
			if (window.monitor && typeof window.monitor.hideOverlay === 'function') window.monitor.hideOverlay();
			else {
				const ov = document.getElementById('global-overlay');
				if (ov) ov.style.display = 'none';
			}
		} catch {}
	}

	/**
	 * 在界面中追加候选信号卡片（插入顶部），显示触发过滤器数量与估算评分
	 */
	appendCandidate(candidate) {
		const container = document.getElementById('scanner-signals-container');
		if (!container) return;
		if (!this.signalFilters.showCandidates) return;
		// 构造伪信号对象以复用过滤判断
		const pseudo = { symbol: candidate.symbol, timestamp: candidate.timestamp };
		if (!this.passesFilter(pseudo, true, candidate)) return;
		// 估算评分：按过滤器权重加权平均，并对仅有一个过滤器命中进行降级保护
		// 中文注释：优化后，单过滤器上限75分（最多B级），A级门槛提高到80分（需2+过滤器共振）
		let totalW = 0,
			sum = 0;
		const list = Array.isArray(candidate.filterResults) ? candidate.filterResults : [];
		for (const r of list) {
			const w = Number(r.filterWeight || 1);
			const sc = Number(r.score || 0);
			totalW += w;
			sum += sc * w;
		}
		let estScore = totalW > 0 ? sum / totalW : 0;
		const matchedCount = list.length;
		// [2025-12-14 修复] 单过滤器上限统一为65分（与后端一致），确保S/A级必须多维度确认
		if (matchedCount < 2) {
			estScore = Math.min(estScore, 65);
		}
		// [2025-12-14 修复] 等级阈值与后端统一：S>=90, A>=80, B>=70, C<70
		const grade = estScore >= 90 ? 'S' : estScore >= 80 ? 'A' : estScore >= 70 ? 'B' : 'C';
		// 中文注释：为候选构造简化版metadata，包含每个过滤器的score与reason，便于前端展示
		const meta = {};
		for (const r of candidate.filterResults || []) {
			const fid = String(r.filterId || '');
			meta[fid] = { score: r.score, reason: r.reason, ...(r.metadata || {}) };
		}
		const metadata = { ...(candidate.metadata || {}) };
		for (const [fid, detail] of Object.entries(meta)) {
			metadata[fid] = { ...detail, ...(metadata[fid] || {}) };
		}
		const filters = this.getDisplayFilterIds({
			...candidate,
			filters: (candidate.filterResults || []).map((r) => r.filterId),
			metadata,
		});
		const record = {...candidate, grade:candidate.grade || grade, score:candidate.score || estScore,
			filters, metadata, __isCandidate:true};
		if (this._signalRead) { this._signalRead.live.unshift(record); this._signalRead.live.length = Math.min(this._signalRead.live.length, 30); }
		const html = this.buildSignalHTML(record, true);
		const wrapper = document.createElement('div');
		wrapper.innerHTML = html;
		const item = wrapper.firstElementChild;
		if (!item) return;
		if (this.collapseDuplicates) {
			const key = this.getSignalDisplayKey(candidate);
			const exists = container.querySelector(`.signal-item[data-stream-key="${CSS.escape(key)}"]`);
			if (exists) {
				container.insertBefore(item, exists);
				exists.remove();
				if (this.autoScroll) {
					try {
						container.scrollTop = 0;
					} catch {}
				}
				return;
			}
		}
		const first = container.firstElementChild;
		if (first && first.classList.contains('signal-item')) {
			container.insertBefore(item, first);
		} else {
			container.innerHTML = '';
			container.appendChild(item);
		}
		if (this.autoScroll) {
			try {
				container.scrollTop = 0;
			} catch {}
		}
		const maxItems = 100;
		const items = container.querySelectorAll('.signal-item');
		if (items.length > maxItems) {
			for (let i = maxItems; i < items.length; i++) items[i].remove();
		}
	}

	// 判断是否符合筛选条件
	passesFilter(signal, isCandidate = false, candidateObj = null) {
		// 交易对筛选
		if (this.signalFilters.symbol) {
			const sym = String(signal.symbol || '').toUpperCase();
			if (!sym.includes(this.signalFilters.symbol)) return false;
		}
		// 等级筛选：候选用估算等级，最终用实际等级
		const min = this.signalFilters.minGrade || 'B';
		const order = { C: 1, B: 2, A: 3, S: 4 };
		let grade;
		if (isCandidate && candidateObj) {
			if (candidateObj.grade && order[candidateObj.grade]) {
				grade = candidateObj.grade;
				return order[grade] >= order[min];
			}
			// 估算候选等级（与后端一致）：加权平均并对单过滤器命中降级保护（优化后）
			let totalW = 0,
				sum = 0;
			const list = Array.isArray(candidateObj.filterResults) ? candidateObj.filterResults : [];
			for (const r of list) {
				const w = Number(r.filterWeight || 1);
				const sc = Number(r.score || 0);
				totalW += w;
				sum += sc * w;
			}
			let estScore = totalW > 0 ? sum / totalW : 0;
			const matchedCount = list.length;
			if (matchedCount < 2) {
				estScore = Math.min(estScore, 65);
			}
			// 与 appendCandidate() 和后端阈值保持一致：S>=90, A>=80, B>=70, C<70
			grade = estScore >= 90 ? 'S' : estScore >= 80 ? 'A' : estScore >= 70 ? 'B' : 'C';
		} else {
			grade = signal.grade || 'C';
		}
		return order[grade] >= order[min];
	}

	/**
	 * 保存去重器配置
	 */
	async saveDeduplicatorConfig() {
		let saveState = null;
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			saveState = this.beginScannerConfigSave('scanner-dedup', '保存去重器配置...');
			const cbg = {
				S: Number.parseInt(document.getElementById('dedup-cooldownMs-S').value || '0'),
				A: Number.parseInt(document.getElementById('dedup-cooldownMs-A').value || '0'),
			};
			Object.keys(cbg).forEach((k) => {
				if (!Number.isFinite(cbg[k]) || cbg[k] <= 0) delete cbg[k];
			});
			const payload = {
				cooldownMs: Number.parseInt(document.getElementById('dedup-cooldownMs').value),
				cleanupInterval: Number.parseInt(document.getElementById('dedup-cleanupInterval').value),
				minScoreDelta: Number.parseFloat(document.getElementById('dedup-minScoreDelta').value),
				gradeUpgradeBypass: document.getElementById('dedup-gradeUpgradeBypass').checked,
				fingerprintByFilters: document.getElementById('dedup-fingerprintByFilters').checked,
				cooldownByGrade: cbg,
			};
			const response = await fetch('/api/scanner/deduplicator', {
				method: 'PATCH',
				headers: this.getAuthHeaders(),
				body: JSON.stringify({ updates: payload }),
			});
			const res = await response.json();
			if (!res.success) {
				this.failScannerConfigSave(saveState, res.message || '保存失败');
				this.showToast('ERROR', '保存失败: ' + (res.message || '未知错误'), 'error');
				return;
			}
			this.finishScannerConfigSave(saveState);
			this.showToast('SCANNER', '去重器配置已保存并生效', 'success');
			await this.updateStatus();
		} catch (e) {
			console.error('保存去重器配置失败:', e);
			this.failScannerConfigSave(saveState, e?.message || '保存失败');
			this.showToast('NETWORK ERROR', '保存失败: ' + e.message, 'error');
		}
	}

	/**
	 * 执行信号清理（支持预览/执行）
	 */
	async cleanupSignals(dryRun = true) {
		try {
			const ok = await this.ensureAuthenticated();
			if (!ok) return;
			const all = !!document.getElementById('sig-clean-all')?.checked;
			const daysVal = Number.parseInt(document.getElementById('sig-clean-days')?.value || '30');
			const days = Number.isFinite(daysVal) && daysVal > 0 ? daysVal : 30;
			const symbolRaw = String(document.getElementById('sig-clean-symbol')?.value || '').trim();
			const grade = String(document.getElementById('sig-clean-grade')?.value || '')
				.trim()
				.toUpperCase();
			const dry = dryRun || !!document.getElementById('sig-clean-dry')?.checked;
			const payload = { all, days, symbol: symbolRaw, grade, dry };
			const res = await fetch('/api/scanner/signals/cleanup', {
				method: 'POST',
				headers: this.getAuthHeaders(),
				body: JSON.stringify(payload),
			});
			const data = await res.json();
			if (!data.success) {
				this.showToast('ERROR', data.message || '清理失败', 'error');
				return;
			}
			const tip = dry ? `预览：匹配 ${data.matchedCount} 条` : `已删除 ${data.deletedCount} 条（匹配 ${data.matchedCount}）`;
			this.showToast('SCANNER', tip, 'success');
			// 清理后刷新最新信号列表
			if (!dry) await this.loadSignals();
		} catch (e) {
			console.error('信号清理失败:', e);
			this.showToast('NETWORK ERROR', '清理失败: ' + e.message, 'error');
		}
	}

	async fetchAgentAdmin(path, options = {}) {
		if (!(await this.ensureAuthenticated())) throw new Error('请先登录');
		const headers = this.getAuthHeaders();
		const res = await fetch(path, {
			...options,
			headers: { ...headers, ...(options.headers || {}) },
		});
		const data = await res.json().catch(() => ({}));
		if (!data.success) throw new Error(data.message || 'Agent治理接口请求失败');
		return data;
	}

	async loadAgentAdmin() {
		try {
			const data = await this.fetchAgentAdmin(this.buildAgentAdminOverviewPath());
			const summary = data.summary || {};
			this.updateElement('agent-active-tokens', summary.activeTokens ?? 0);
			this.updateElement('agent-revoked-tokens', summary.revokedTokens ?? 0);
			this.updateElement('agent-running-jobs', summary.runningJobs ?? 0);
			this.updateElement('agent-recent-audit', summary.recentAudit ?? 0);
			this.renderAgentTokens(data.tokens || []);
			this.renderAgentJobs(data.jobs || []);
			this.renderAgentAudit(data.audit || []);
		} catch (e) {
			this.showToast('AGENT', e.message || '加载Agent治理失败', 'error');
		}
	}

	buildAgentAdminOverviewPath() {
		const params = new URLSearchParams();
		const tokenStatus = String(document.getElementById('agent-token-filter-status')?.value || '').trim();
		const tokenScope = String(document.getElementById('agent-token-filter-scope')?.value || '').trim();
		const tokenPaperOnly = String(document.getElementById('agent-token-filter-paper')?.value || '').trim();
		const tokenKeyword = String(document.getElementById('agent-token-filter-keyword')?.value || '').trim();
		const tokenLimit = Number.parseInt(document.getElementById('agent-token-filter-limit')?.value || '100', 10);
		if (tokenStatus) params.set('tokenStatus', tokenStatus);
		if (tokenScope) params.set('tokenScope', tokenScope);
		if (tokenPaperOnly) params.set('tokenPaperOnly', tokenPaperOnly);
		if (tokenKeyword) params.set('tokenKeyword', tokenKeyword);
		if (Number.isFinite(tokenLimit)) params.set('tokenLimit', String(Math.max(1, Math.min(100, tokenLimit))));
		const status = String(document.getElementById('agent-job-filter-status')?.value || '').trim();
		const kind = String(document.getElementById('agent-job-filter-kind')?.value || '').trim();
		const tokenId = String(document.getElementById('agent-job-filter-token')?.value || '').trim();
		const limit = Number.parseInt(document.getElementById('agent-job-filter-limit')?.value || '50', 10);
		if (status) params.set('jobStatus', status);
		if (kind) params.set('jobKind', kind);
		if (/^\d+$/.test(tokenId)) params.set('jobTokenId', tokenId);
		if (Number.isFinite(limit)) params.set('jobLimit', String(Math.max(1, Math.min(100, limit))));
		const auditScope = String(document.getElementById('agent-audit-filter-scope')?.value || '').trim();
		const auditStatus = String(document.getElementById('agent-audit-filter-status')?.value || '').trim();
		const auditTokenId = String(document.getElementById('agent-audit-filter-token')?.value || '').trim();
		const auditRoute = String(document.getElementById('agent-audit-filter-route')?.value || '').trim();
		const auditLimit = Number.parseInt(document.getElementById('agent-audit-filter-limit')?.value || '80', 10);
		if (auditScope) params.set('auditScope', auditScope);
		if (auditStatus) params.set('auditStatus', auditStatus);
		if (/^\d+$/.test(auditTokenId)) params.set('auditTokenId', auditTokenId);
		if (auditRoute) params.set('auditRoute', auditRoute);
		if (Number.isFinite(auditLimit)) params.set('auditLimit', String(Math.max(1, Math.min(100, auditLimit))));
		const query = params.toString();
		return `/api/agent/v1/admin/overview${query ? `?${query}` : ''}`;
	}

	async resetAgentTokenFilters() {
		const status = document.getElementById('agent-token-filter-status');
		const scope = document.getElementById('agent-token-filter-scope');
		const paper = document.getElementById('agent-token-filter-paper');
		const keyword = document.getElementById('agent-token-filter-keyword');
		const limit = document.getElementById('agent-token-filter-limit');
		if (status) status.value = '';
		if (scope) scope.value = '';
		if (paper) paper.value = '';
		if (keyword) keyword.value = '';
		if (limit) limit.value = '100';
		await this.loadAgentAdmin();
	}

	async resetAgentJobFilters() {
		const status = document.getElementById('agent-job-filter-status');
		const kind = document.getElementById('agent-job-filter-kind');
		const token = document.getElementById('agent-job-filter-token');
		const limit = document.getElementById('agent-job-filter-limit');
		if (status) status.value = '';
		if (kind) kind.value = '';
		if (token) token.value = '';
		if (limit) limit.value = '50';
		await this.loadAgentAdmin();
	}

	async resetAgentAuditFilters() {
		const scope = document.getElementById('agent-audit-filter-scope');
		const status = document.getElementById('agent-audit-filter-status');
		const token = document.getElementById('agent-audit-filter-token');
		const route = document.getElementById('agent-audit-filter-route');
		const limit = document.getElementById('agent-audit-filter-limit');
		if (scope) scope.value = '';
		if (status) status.value = '';
		if (token) token.value = '';
		if (route) route.value = '';
		if (limit) limit.value = '80';
		await this.loadAgentAdmin();
	}

	async createAgentToken() {
		try {
			const body = {
				name: String(document.getElementById('agent-token-name')?.value || 'agent-token').trim(),
				scopes: String(document.getElementById('agent-token-scopes')?.value || 'R,B').trim(),
				instruments: String(document.getElementById('agent-token-instruments')?.value || '*').trim(),
				paperOnly: !!document.getElementById('agent-token-paper-only')?.checked,
				rateLimitPerMinute: Number.parseInt(document.getElementById('agent-token-rate')?.value || '60', 10),
				maxOrderNotionalUsdt: Number.parseFloat(document.getElementById('agent-token-max-order')?.value || '0'),
				dailyNotionalUsdt: Number.parseFloat(document.getElementById('agent-token-daily')?.value || '0'),
				expiresInDays: Number.parseInt(document.getElementById('agent-token-expires')?.value || '0', 10),
			};
			const data = await this.fetchAgentAdmin('/api/agent/v1/admin/tokens', {
				method: 'POST',
				body: JSON.stringify(body),
			});
			const box = document.getElementById('agent-token-created');
			if (box) {
				box.style.display = 'block';
				box.innerHTML = `<div class="agent-token-created-title">新Token仅显示一次</div><code>${this.escapeHtml(data.token || '')}</code>`;
			}
			this.showToast('AGENT', 'Agent Token 已创建', 'success');
			await this.loadAgentAdmin();
		} catch (e) {
			this.showToast('AGENT', e.message || '创建Token失败', 'error');
		}
	}

	async revokeAgentToken(id) {
		const tokenId = Number(id);
		if (!Number.isFinite(tokenId) || tokenId <= 0) return;
		if (!await window.QuantUI?.Modal?.confirm?.({message: QuantI18n.message(`确认吊销 Agent Token #${tokenId}？`), tone: 'warning'})) return;
		try {
			await this.fetchAgentAdmin(`/api/agent/v1/admin/tokens/${tokenId}`, {
				method: 'DELETE',
			});
			this.showToast('AGENT', 'Agent Token 已吊销', 'success');
			await this.loadAgentAdmin();
		} catch (e) {
			this.showToast('AGENT', e.message || '吊销Token失败', 'error');
		}
	}

	async cancelAgentJob(jobId) {
		const id = String(jobId || '').trim();
		if (!id) return;
		if (!await window.QuantUI?.Modal?.confirm?.({message: QuantI18n.message(`确认取消 Agent job ${id}？仅排队中的任务会被取消。`), tone: 'warning'})) return;
		try {
			await this.fetchAgentAdmin(`/api/agent/v1/admin/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
			this.showToast('AGENT', 'Agent job 已取消', 'success');
			await this.loadAgentAdmin();
		} catch (e) {
			this.showToast('AGENT', e.message || '取消Agent job失败', 'error');
		}
	}

	async retryAgentJob(jobId) {
		const id = String(jobId || '').trim();
		if (!id) return;
		if (!await window.QuantUI?.Modal?.confirm?.({message: QuantI18n.message(`确认重试 Agent job ${id}？系统会创建一个新的异步任务。`), tone: 'warning'})) return;
		try {
			await this.fetchAgentAdmin(`/api/agent/v1/admin/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' });
			this.showToast('AGENT', 'Agent job 重试任务已创建', 'success');
			await this.loadAgentAdmin();
		} catch (e) {
			this.showToast('AGENT', e.message || '重试Agent job失败', 'error');
		}
	}

	renderAgentTokens(tokens = []) {
		const box = document.getElementById('agent-token-list');
		if (!box) return;
		if (!tokens.length) {
			box.innerHTML = '<div class="text-dim" style="text-align:center;">暂无Token</div>';
			return;
		}
		box.innerHTML = tokens
			.map((token) => {
				const active = String(token.status || '') === 'active';
				return `
        <div class="agent-admin-row">
          <div>
            <div class="agent-admin-title">#${Number(token.id || 0)} ${this.escapeHtml(token.name || '--')}</div>
            <div class="agent-admin-meta">prefix=${this.escapeHtml(token.token_prefix || '--')} / ${this.escapeHtml(token.status || '--')}</div>
          </div>
          <div class="agent-admin-meta">scope ${this.escapeHtml(token.scopes || '--')}<br>币种 ${this.escapeHtml(token.instruments || '*')}</div>
          <div class="agent-admin-meta">限流 ${Number(token.rate_limit_per_min || 0)}/min<br>单笔 ${Number(token.max_order_notional_usdt || 0) ? `${Number(token.max_order_notional_usdt || 0).toFixed(0)}U` : '不限'}</div>
          <div class="agent-admin-meta">日额度 ${Number(token.daily_notional_usdt || 0) ? `${Number(token.daily_notional_usdt || 0).toFixed(0)}U` : '不限'}<br>${Number(token.paper_only || 0) ? '仅Paper' : '允许实盘Scope'}</div>
          <div class="agent-admin-meta">创建 ${this.escapeHtml(token.created_at ? new Date(token.created_at).toLocaleString() : '--')}<br>最近 ${this.escapeHtml(token.last_used_at ? new Date(token.last_used_at).toLocaleString() : '--')}</div>
          <div class="agent-admin-actions">${active ? `<button class="cyber-btn" style="border-color:var(--neon-red); color:var(--neon-red);" onclick="window.scannerManager.revokeAgentToken(${Number(token.id || 0)})">吊销</button>` : ''}</div>
        </div>`;
			})
			.join('');
	}

	renderAgentJobs(jobs = []) {
		const box = document.getElementById('agent-job-list');
		if (!box) return;
		if (!jobs.length) {
			box.innerHTML = '<div class="text-dim" style="text-align:center;">暂无异步任务</div>';
			return;
		}
		box.innerHTML = jobs
			.map((job) => {
				const status = String(job.status || '--');
				const jobId = String(job.job_id || job.jobId || '');
				const progress = job.progress || {};
				const percent = this.agentJobProgressPercent(job);
				const statusClass = this.agentJobStatusClass(status);
				const canCancel = status.toLowerCase() === 'queued' && jobId;
				const canRetry = ['failed', 'cancelled', 'canceled', 'abandoned'].includes(status.toLowerCase()) && String(job.kind || '') === 'backtest' && jobId;
				const actions = [];
				if (canCancel) actions.push(`<button class="cyber-btn" style="border-color:var(--neon-red); color:var(--neon-red);" data-agent-job-cancel="${this.escapeHtml(jobId)}">取消</button>`);
				if (canRetry) actions.push(`<button class="cyber-btn" data-agent-job-retry="${this.escapeHtml(jobId)}">重试</button>`);
				return `
        <div class="agent-admin-row agent-admin-row-compact">
          <div><div class="agent-admin-title">${this.escapeHtml(job.kind || '--')}</div><div class="agent-admin-meta">${this.escapeHtml(jobId || '--')}</div></div>
          <div class="agent-admin-meta">
            <span class="agent-job-status ${statusClass}">${this.escapeHtml(this.agentJobStatusLabel(status))}</span><br>
            token #${this.escapeHtml(job.token_id ?? job.tokenId ?? '--')}
          </div>
          <div class="agent-admin-meta">创建 ${this.escapeHtml(job.created_at ? new Date(job.created_at).toLocaleString() : '--')}<br>完成 ${this.escapeHtml(job.finished_at ? new Date(job.finished_at).toLocaleString() : '--')}</div>
          <div class="agent-job-progress">
            <div class="agent-job-progress-head">
              <span>${this.escapeHtml(this.agentJobProgressText(job))}</span>
              <span>${percent}%</span>
            </div>
            <div class="agent-job-progress-track"><div class="agent-job-progress-fill ${statusClass}" style="width:${percent}%;"></div></div>
            <div class="agent-admin-meta">${this.escapeHtml(this.agentJobProgressDetail(progress, job.error))}</div>
            ${actions.length ? `<div class="agent-admin-actions">${actions.join('')}</div>` : ''}
          </div>
        </div>
      `;
			})
			.join('');
	}

	agentJobStatusLabel(status) {
		const value = String(status || '').toLowerCase();
		if (value === 'queued') return '排队';
		if (value === 'running') return '运行中';
		if (value === 'succeeded') return '成功';
		if (value === 'failed') return '失败';
		if (value === 'cancelled' || value === 'canceled') return '已取消';
		if (value === 'abandoned') return '已超时';
		return status || '--';
	}

	agentJobStatusClass(status) {
		const value = String(status || '').toLowerCase();
		if (value === 'succeeded') return 'success';
		if (value === 'failed' || value === 'cancelled' || value === 'canceled' || value === 'abandoned') return 'danger';
		if (value === 'running') return 'running';
		if (value === 'queued') return 'queued';
		return '';
	}

	agentJobProgressPercent(job = {}) {
		const progress = job.progress || {};
		const explicit = Number(progress.percent ?? progress.progress ?? progress.rate);
		if (Number.isFinite(explicit)) return Math.max(0, Math.min(100, Math.round(explicit)));
		const status = String(job.status || '').toLowerCase();
		if (status === 'succeeded') return 100;
		if (status === 'failed' || status === 'cancelled' || status === 'canceled') return 100;
		if (status === 'running') return 35;
		if (status === 'queued') return 5;
		return 0;
	}

	agentJobProgressText(job = {}) {
		const progress = job.progress || {};
		if (job.error) return '任务失败';
		return String(progress.message || progress.phase || job.status || '--');
	}

	agentJobProgressDetail(progress = {}, error = '') {
		if (error) return String(error);
		const parts = [];
		if (progress.selected) parts.push(`方案 ${progress.selected}`);
		if (progress.applied !== undefined) parts.push(progress.applied ? '已应用' : '未应用');
		if (progress.phase && progress.message && progress.phase !== progress.message) parts.push(`阶段 ${progress.phase}`);
		return parts.join(' / ') || '暂无进度详情';
	}

	renderAgentAudit(audit = []) {
		const box = document.getElementById('agent-audit-list');
		if (!box) return;
		if (!audit.length) {
			box.innerHTML = '<div class="text-dim" style="text-align:center;">暂无审计记录</div>';
			return;
		}
		box.innerHTML = audit
			.map(
				(item) => `
      <div class="agent-admin-row agent-admin-row-compact">
        <div><div class="agent-admin-title">${this.escapeHtml(item.method || 'GET')} ${this.escapeHtml(item.route || '--')}</div><div class="agent-admin-meta">${this.escapeHtml(item.created_at ? new Date(item.created_at).toLocaleString() : '--')}</div></div>
        <div class="agent-admin-meta">scope ${this.escapeHtml(item.scope || '--')} / status ${Number(item.status || 0)}</div>
        <div class="agent-admin-meta">${this.escapeHtml(item.agent_name || `token #${item.token_id || '--'}`)}<br>${Number(item.duration_ms || 0)}ms</div>
        <div class="agent-admin-meta">${this.escapeHtml(item.message || item.idempotency_key || '')}</div>
      </div>
    `,
			)
			.join('');
	}

	formatTime(value) {
		if (!value) return '--';
		const timestamp = Number(value);
		const date = Number.isFinite(timestamp) ? new Date(timestamp) : new Date(value);
		if (Number.isNaN(date.getTime())) return String(value);
		return date.toLocaleString();
	}

	escapeHtml(value) {
		return String(value ?? '')
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	/**
	 * 清理定时器
	 */
	destroy() {
		if (this.statusUpdateInterval) {
			clearInterval(this.statusUpdateInterval);
			this.statusUpdateInterval = null;
		}
		if (this.filtersUpdateInterval) {
			clearInterval(this.filtersUpdateInterval);
			this.filtersUpdateInterval = null;
		}
		if (this.signalStream) {
			try { this.signalStream.close(); } catch {}
			this.signalStream = null;
		}

	}

	/**
	 * 加载符号过滤配置
	 */
	async loadSymbolFilter() {
		try {
			const res = await fetch('/api/scanner/symbol-filter', { headers: this.getAuthHeaders() });
			const data = await res.json();

			if (!res.ok || !data.success) {
				console.error('获取符号过滤配置失败:', data.error || data.message || `HTTP ${res.status}`);
				return false;
			}

			if (this._savingSymbolFilter || this.hasSymbolFilterChanges()) return false;
			// 中文注释：缓存配置，便于本地筛选与展开/收起重渲染
			this._symbolFilterConfig = data.config;
			this.renderSymbolFilter(data.config);
			return true;
		} catch (error) {
			console.error('加载符号过滤配置失败:', error);
			return false;
		}
	}

	/**
	 * 渲染符号过滤配置
	 */
	discoveryConfigFields() {
		return [
			['discoveryVolumeTopN', 'volume', '成交额榜数量', 20, 100],
			['discoveryGainersTopN', 'gainers', '涨幅榜数量', 20, 100],
			['discoveryLosersTopN', 'losers', '跌幅榜数量', 20, 100],
			['discoveryNewTopN', 'new', '新币榜数量', 10, 100],
			['discoveryNewDays', 'days', '新币上线范围（天）', 30, 365],
		];
	}

	renderDiscoveryConfigFields(cfg, prefix) {
		return this.discoveryConfigFields().map(([key, id, label, fallback, max]) => {
			const value = Number(cfg[key] ?? fallback);
			const safeValue = Number.isInteger(value) && value >= 0 && value <= max ? value : fallback;
			return `<label class="cfg-item"><span class="stat-label">${label}</span><input id="${prefix}-discovery-${id}" type="number" class="cyber-input" min="0" max="${max}" step="1" value="${safeValue}" /></label>`;
		}).join('');
	}

	readDiscoveryConfigFields(prefix) {
		return Object.fromEntries(this.discoveryConfigFields().map(([key, id, label, fallback, max]) => {
			const input = document.getElementById(`${prefix}-discovery-${id}`);
			const raw = input?.value ?? '';
			const value = raw.trim() ? Number(raw) : NaN;
			if (!Number.isInteger(value) || value < 0 || value > max) throw new Error(`${label}必须是 0–${max} 的整数`);
			return [key, value];
		}));
	}

	async loadDiscoveryCandidates() {
		const container = document.getElementById('scanner-discovery-candidates');
		if (!container || this._discoveryCandidatesLoading === container) return;
		this._discoveryCandidatesLoading = container;
		try {
			const response = await fetch('/api/scanner/candidate-pool', { headers: this.getAuthHeaders() });
			const data = await response.json();
			if (!response.ok || !data.success) throw new Error(data.error || '候选池加载失败');
			if (!container.isConnected) return;
			container.innerHTML = this.renderDiscoveryCandidates(data);
		} catch (error) {
			if (container.isConnected) container.textContent = `候选池加载失败：${error.message}，请点击刷新重试。`;
		} finally {
			if (this._discoveryCandidatesLoading === container) this._discoveryCandidatesLoading = null;
		}
	}

	renderDiscoveryCandidates(data) {
		if (!data.tieredScanEnabled) return '<p class="text-dim">分层扫描未启用，暂无榜单候选。</p>';
		const candidates = Array.isArray(data.candidates) ? data.candidates : [];
		if (!candidates.length) return '<p class="text-dim">当前候选池为空。请等待下一轮粗筛，或检查榜单数量、黑名单与流动性门槛。</p>';
		const labels = { new_listing: '新币榜', volume: '成交额榜', gainers: '涨幅榜', losers: '跌幅榜' };
		const rows = candidates.map(candidate => {
			const sources = Array.isArray(candidate.discoverySources) ? candidate.discoverySources : [];
			const sourceText = [...new Set(sources)].map(source => Object.hasOwn(labels, source) ? labels[source] : '').filter(Boolean).join(' · ') || '白名单 / 未记录来源';
			const score = Number(candidate.score);
			return `<tr><td>${this.escapeHtml(String(candidate.symbol || '—'))}</td><td>${sourceText}</td><td>${Number.isFinite(score) ? score.toFixed(0) : '—'}</td></tr>`;
		}).join('');
		return `<div class="text-dim">当前 ${Number(data.stats?.poolSize ?? candidates.length)} 个候选，展示 ${candidates.length} 个；更新时间：${this.escapeHtml(data.stats?.lastCoarseScanTime ? this.formatTime(data.stats.lastCoarseScanTime) : '—')}</div><div style="overflow-x:auto;"><table class="data-table" style="width:100%;"><thead><tr><th>候选币种</th><th>入池榜单（可多选命中）</th><th>粗筛评分</th></tr></thead><tbody>${rows}</tbody></table></div>`;
	}

	renderSymbolFilter(config) {
		const container = document.getElementById('scanner-symbol-filter-container');
		if (!container) return;

		const { mode, whitelist, blacklist, discoveredSymbols, discoveredCount } = config;
		const safeWhitelist = Array.isArray(whitelist) ? whitelist : [];
		const safeBlacklist = Array.isArray(blacklist) ? blacklist : [];

		// 同步更新账户风控页与扫描器页的全局名单摘要
		const summaryText = mode === 'blacklist'
			? `黑名单模式 · 排除 ${safeBlacklist.length} 币 · 核心锚点 ${safeWhitelist.length} 币`
			: `白名单模式 · ${safeWhitelist.length} 个币种`;
		const globalBadge = document.getElementById('global-symbol-filter-summary');
		if (globalBadge) globalBadge.textContent = summaryText;
		const scannerRef = document.getElementById('scanner-symbol-filter-ref-text');
		if (scannerRef) {
			const preview = safeWhitelist.slice(0, 8).join(', ') + (safeWhitelist.length > 8 ? ` 等 ${safeWhitelist.length} 币` : '');
			scannerRef.textContent = mode === 'blacklist'
				? `${summaryText}（扫描器启用时按加权榜单自动发现，停机时 15m 量化仅扫锚点集）`
				: `${summaryText}${preview ? `（${preview}）` : ''}`;
		}

		// 中文注释：根据筛选关键词与显示模式裁剪列表
		const query = String(this.discoveredFilterQuery || '')
			.trim()
			.toUpperCase();
		const baseList = Array.isArray(discoveredSymbols) ? discoveredSymbols : [];
		const filtered = query
			? baseList.filter((sym) =>
					String(sym || '')
						.toUpperCase()
						.includes(query),
				)
			: baseList.slice();
		const shown = this.discoveredShowAll ? filtered : filtered.slice(0, this.discoveredDefaultCount);
		const filteredCount = filtered.length;
		const shownCount = shown.length;

		const html = `
      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 250px), 1fr)); gap:15px;">
        <div class="cfg-item">
          <span class="stat-label">全局过滤模式</span>
          <select id="symbol-filter-mode" class="cyber-input">
            <option value="whitelist" ${mode === 'whitelist' ? 'selected' : ''}>白名单模式（只交易白名单配置的币种）</option>
            <option value="blacklist" ${mode === 'blacklist' ? 'selected' : ''}>黑名单模式（自动发现排除黑名单，停机时回落核心白名单）</option>
          </select>
        </div>
      </div>

      <div style="margin-top:20px" class="cfg-grid">
        <label class="cfg-item"><span class="stat-label">交易所排行条件</span>
          <select id="whitelist-ranking-metric" class="cyber-input">
            <option value="spread">流动性 · 买卖相对价差最小</option>
            <option value="turnover">24 小时成交额最高（USDT）</option>
            <option value="gainers">24 小时涨幅最大</option>
            <option value="losers">24 小时跌幅最大</option>
          </select>
        </label>
        <label class="cfg-item"><span class="stat-label">取前几名（1–200）</span>
          <input id="whitelist-ranking-limit" type="number" class="cyber-input" required min="1" max="200" step="1" value="20">
        </label>
        <button id="whitelist-ranking-import" type="button" class="cyber-btn">拉取并追加到白名单</button>
      </div>
      <p class="cfg-group-note">价差按买一、卖一相对中间价计算。OKX 成交额按基础币成交量 × 最新价估算。追加后点击下方保存即可同步至 15m 量化、扫描器与 AI 循环。</p>
      <div id="whitelist-ranking-status" role="status" aria-live="polite"></div>
      <div style="display:grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,240px),1fr)); gap:20px; margin-top:20px;">
        <div>
          <div class="stat-label" style="margin-bottom:5px;">白名单 / 核心锚点（每行一个币种）</div>
          <textarea id="symbol-whitelist" class="cyber-input" rows="8" style="font-family:monospace; font-size:0.85rem;">${this.escapeHtml(safeWhitelist.join('\n'))}</textarea>
          <div class="text-dim" style="font-size:0.75rem; margin-top:5px;">
            白名单模式：仅允许这些币种交易<br>
            黑名单模式：作为核心锚点（横盘日免受涨跌幅淘汰；扫描器停机时 15m 独立量化以此列表排除黑名单兜底，上限 30 币）
          </div>
        </div>

        <div>
          <div class="stat-label" style="margin-bottom:5px;">黑名单（每行一个币种）</div>
          <textarea id="symbol-blacklist" class="cyber-input" rows="8" style="font-family:monospace; font-size:0.85rem;">${this.escapeHtml(safeBlacklist.join('\n'))}</textarea>
          <div class="text-dim" style="font-size:0.75rem; margin-top:5px;">
            黑名单模式：永久禁止这些币种交易并立即移出候选池<br>
            白名单模式：不生效
          </div>
        </div>
      </div>

      ${
				mode === 'blacklist' && discoveredCount > 0
					? `
        <div style="margin-top:15px; padding:10px; border:1px dashed var(--border-color); border-radius:4px;">
          <div style="display:flex; gap:10px; align-items:center; justify-content:space-between; flex-wrap:wrap; margin-bottom:8px;">
            <div id="discovered-count-text" class="stat-label">已发现币种（显示${shownCount}/${filteredCount}，总${discoveredCount}）</div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <input id="discovered-filter-input" class="cyber-input" placeholder="筛选币种（如：BTC）" style="width:180px; font-family:monospace; font-size:0.85rem; margin-bottom:0;" value="${query}" data-readonly-exempt="1" />
              <button id="discovered-toggle-btn" type="button" class="cyber-btn" style="padding:10px 12px; line-height:1;">${this.discoveredShowAll ? '收起列表' : '显示全部'}</button>
          </div>
          </div>
          <div id="scanner-discovered-chips" style="display:flex; flex-wrap:wrap; gap:6px;"></div>
        </div>
      `
					: ''
			}

      <div style="margin-top:15px; display:grid; grid-template-columns: 1fr auto; gap:10px; align-items:center;">
        <input id="whitelist-add-input" class="cyber-input" placeholder="输入币种（如：AUCTION）" style="font-family:monospace; font-size:0.85rem; margin-bottom:0;" />
        <button id="whitelist-add-btn" type="button" class="cyber-btn" style="padding:10px 16px; line-height:1;">加入白名单</button>
      </div>
    `;

		container.innerHTML = html;
		const importButton = container.querySelector('#whitelist-ranking-import');
		importButton.addEventListener('click', () => this.importWhitelistRanking(importButton));

		// 自动发现候选池归属「市场扫描器 → 自动发现与分层扫描」专属挂载点，避免污染全局名单表单
		const candidatesHost = document.getElementById('scanner-discovery-candidates-host') || container;
		if (candidatesHost !== container) {
			candidatesHost.innerHTML = '<div class="panel-header"><div class="panel-title">自动发现候选池 · 榜单来源</div><button type="button" id="scanner-discovery-refresh" class="cyber-btn" data-readonly-exempt="1">刷新候选池</button></div><div id="scanner-discovery-candidates" aria-live="polite">正在加载候选池…</div>';
			candidatesHost.querySelector('#scanner-discovery-refresh')?.addEventListener('click', () => this.loadDiscoveryCandidates());
		} else {
			const candidatesPanel = document.createElement('div');
			candidatesPanel.style.marginTop = '16px';
			candidatesPanel.innerHTML = '<div class="panel-header"><div class="panel-title">自动发现候选池 · 榜单来源</div><button type="button" id="scanner-discovery-refresh" class="cyber-btn" data-readonly-exempt="1">刷新候选池</button></div><div id="scanner-discovery-candidates" aria-live="polite">正在加载候选池…</div>';
			container.appendChild(candidatesPanel);
			candidatesPanel.querySelector('#scanner-discovery-refresh')?.addEventListener('click', () => this.loadDiscoveryCandidates());
		}
		void this.loadDiscoveryCandidates();

		// 中文注释：首次渲染后填充 chips 列表与计数（避免重建输入元素）
		this.updateDiscoveredViewDOM();
		if (document.getElementById('tab-config')?.dataset?.configReadonly === '1') {
			window.monitor?.setConfigReadOnly?.(true);
		}

		// 绑定加入白名单操作
		const addBtn = document.getElementById('whitelist-add-btn');
		if (addBtn) {
			addBtn.addEventListener('click', () => this.addToWhitelistOperation());
		}

		// 绑定已发现币种的快捷操作
		const chipButtons = container.querySelectorAll('.chip-action');
		chipButtons.forEach((btn) => {
			btn.addEventListener('click', async (e) => {
				const action = btn.getAttribute('data-action');
				const sym = btn.getAttribute('data-symbol');
				if (!sym) return;
				if (action === 'wl') {
					await this.addToWhitelistOperation(sym);
				} else if (action === 'bl') {
					await this.addToBlacklistOperation(sym);
				}
			});
		});

		// 中文注释：绑定筛选输入与展开/收起按钮
		const filterInput = document.getElementById('discovered-filter-input');
		if (filterInput) {
			filterInput.addEventListener('input', () => {
				this.discoveredFilterQuery = String(filterInput.value || '').toUpperCase();
				this.discoveredShowAll = !!this.discoveredFilterQuery;
				this.updateDiscoveredViewDOM();
			});
		}
		const toggleBtn = document.getElementById('discovered-toggle-btn');
		if (toggleBtn) {
			toggleBtn.addEventListener('click', () => {
				this.discoveredShowAll = !this.discoveredShowAll;
				// 中文注释：更新按钮文案后刷新视图（不重建输入元素）
				try {
					toggleBtn.textContent = this.discoveredShowAll ? '收起列表' : '显示全部';
				} catch {}
				this.updateDiscoveredViewDOM();
				const activeInput = document.getElementById('discovered-filter-input');
				activeInput && activeInput.focus();
			});
		}
	}

	/**
	 * 中文注释：根据当前筛选状态计算chips显示数据
	 */
	computeDiscoveredView() {
		const cfg = this._symbolFilterConfig || {};
		const totalCount = Number(cfg.discoveredCount || (Array.isArray(cfg.discoveredSymbols) ? cfg.discoveredSymbols.length : 0));
		const baseList = Array.isArray(cfg.discoveredSymbols) ? cfg.discoveredSymbols : [];
		const q = String(this.discoveredFilterQuery || '')
			.trim()
			.toUpperCase();
		const filtered = q
			? baseList.filter((sym) =>
					String(sym || '')
						.toUpperCase()
						.includes(q),
				)
			: baseList.slice();
		const shown = this.discoveredShowAll ? filtered : filtered.slice(0, this.discoveredDefaultCount);
		return {
			filtered,
			shown,
			filteredCount: filtered.length,
			shownCount: shown.length,
			totalCount,
		};
	}

	/**
	 * 中文注释：仅更新chips列表与计数文本，避免替换筛选输入
	 */
	updateDiscoveredViewDOM() {
		try {
			const { shown, filteredCount, shownCount, totalCount } = this.computeDiscoveredView();
			const chips = document.getElementById('scanner-discovered-chips');
			const counter = document.getElementById('discovered-count-text');
			if (counter) counter.textContent = `已发现币种（显示${shownCount}/${filteredCount}，总${totalCount}）`;
			if (chips) {
				chips.innerHTML = shown
					.map(
						(sym) => `
          <span class="chip" style="display:inline-flex; align-items:center; gap:6px; border:1px solid var(--border-color); padding:4px 8px; border-radius:12px; font-family:monospace;">
            ${sym}
            <button class="cyber-btn chip-action" data-action="wl" data-symbol="${sym}" title="加入白名单" style="padding:2px 6px; font-size:0.75rem;">白名单</button>
            <button class="cyber-btn chip-action" data-action="bl" data-symbol="${sym}" title="加入黑名单" style="padding:2px 6px; font-size:0.75rem;">黑名单</button>
          </span>
        `,
					)
					.join('');
				// 重新绑定 chip 按钮事件
				const chipButtons = chips.querySelectorAll('.chip-action');
				chipButtons.forEach((btn) => {
					btn.addEventListener('click', async () => {
						const action = btn.getAttribute('data-action');
						const sym = btn.getAttribute('data-symbol');
						if (!sym) return;
						if (action === 'wl') await this.addToWhitelistOperation(sym);
						else if (action === 'bl') await this.addToBlacklistOperation(sym);
					});
				});
			}
		} catch (e) {
			console.warn('更新已发现币种视图失败:', e);
		}
	}

	/**
	 * 按当前排行追加到白名单草稿
	 */
	async importWhitelistRanking(button) {
		const limit = document.getElementById('whitelist-ranking-limit');
		const metric = document.getElementById('whitelist-ranking-metric');
		const draft = document.getElementById('symbol-whitelist');
		const status = document.getElementById('whitelist-ranking-status');
		if (button.disabled || !limit.reportValidity()) return;
		const query = new URLSearchParams({ metric: metric.value, limit: limit.value });
		const label = QuantI18n.sourceText(metric.selectedOptions[0]);
		button.disabled = true;
		status.textContent = '正在读取交易所排行…';
		try {
			if (!(await this.ensureAuthenticated())) {
				status.textContent = '请登录后重新拉取。';
				return;
			}
			const response = await fetch(`/api/scanner/symbol-filter/ranking?${query}`, { headers: this.getAuthHeaders() });
			const data = await response.json();
			if (!response.ok || !data.success || !Array.isArray(data.symbols)) throw new Error(data.message || '行情读取失败');
			if (!button.isConnected) return;
			const existing = new Set(draft.value.split('\n').map(s => s.trim().toUpperCase().replace(/[-_]?USDT$/, '')).filter(Boolean));
			const additions = data.symbols.filter(symbol => !existing.has(symbol));
			if (additions.length) {
				draft.value = [draft.value.trimEnd(), ...additions].filter(Boolean).join('\n');
				draft.dispatchEvent(new Event('input', { bubbles: true }));
			}
			status.textContent = `${data.exchange}（${data.network === 'testnet' ? '测试网' : '正式网'}）· ${label}：取到 ${data.symbols.length} 个，新增 ${additions.length} 个。${additions.length ? '待保存。' : '白名单无变化。'}`;
		} catch (error) {
			status.textContent = `拉取失败：${error.message}，请重新拉取。`;
		} finally {
			button.disabled = false;
		}
	}

	symbolFilterChanges() {
		const config = this._symbolFilterConfig;
		const mode = document.getElementById('symbol-filter-mode');
		const white = document.getElementById('symbol-whitelist');
		const black = document.getElementById('symbol-blacklist');
		if (!config || !mode || !white || !black) return {};
		const parse = (value) => [...new Set(value.split(/[,\n]/)
			.map((s) => s.trim().toUpperCase().replace(/[-_]?USDT$/, '')).filter(Boolean))];
		const draft = { mode: mode.value, whitelist: parse(white.value), blacklist: parse(black.value) };
		return Object.fromEntries(Object.entries(draft).filter(([key, value]) =>
			JSON.stringify(value) !== JSON.stringify(config[key])));
	}

	hasSymbolFilterChanges() {
		return Object.keys(this.symbolFilterChanges()).length > 0;
	}

	async saveSymbolFilter() {
		const monitor = window.monitor;
		if (!monitor?.isConfigEditable || monitor.configLocked || this._savingSymbolFilter) return false;
		const payload = this.symbolFilterChanges();
		if (!Object.keys(payload).length) {
			this.showToast('CONFIG', '币种名单没有待保存的修改', 'info');
			return false;
		}
		// 空白名单会回退到环境配置或默认币种，不能当作禁止所有交易。
		if (payload.whitelist?.length === 0 && (payload.mode || this._symbolFilterConfig.mode) === 'whitelist') {
			this.showToast('CONFIG', '白名单模式下至少保留一个币种，清空会触发默认名单', 'error');
			return false;
		}
		const panel = document.getElementById('global-symbol-filter-panel');
		this._savingSymbolFilter = true;
		panel.inert = true;
		monitor.setConfigSaveStatus('tab-account-risk', 'saving', '保存中...');
		try {
			if (!await this.ensureAuthenticated() || !monitor.isConfigEditable || monitor.configLocked) return false;
			const url = '/api/scanner/symbol-filter';
			const headers = this.getAuthHeaders();
			const res = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify(payload) });
			const data = await res.json().catch(() => null);
			if (!res.ok || !data?.success) {
				this.showToast('CONFIG', data?.message || data?.error || '保存失败', 'error');
				return false;
			}

			// 以实际生效值为准，未确认前保留草稿，不刷新其他配置表单。
			const check = await fetch(url, { headers, cache: 'no-store' });
			const result = await check.json().catch(() => null);
			const config = result?.config;
			if (!check.ok || !result?.success || !['whitelist', 'blacklist'].includes(config?.mode) ||
				!Array.isArray(config.whitelist) || !Array.isArray(config.blacklist) ||
				Object.entries(payload).some(([key, value]) => JSON.stringify(config[key]) !== JSON.stringify(value))) {
				throw new Error('symbol-filter readback');
			}
			this._symbolFilterConfig = config;
			this.renderSymbolFilter(config);
			this.showToast('配置', '全局交易币种名单已保存并同步生效', 'success');
			return true;
		} catch {
			this.showToast('CONFIG', '无法确认币种名单已生效，已保留草稿，请核对后重试', 'error');
			return false;
		} finally {
			this._savingSymbolFilter = false;
			panel.inert = false;
			monitor.syncSymbolFilterStatus?.('已保存并生效');
		}
	}

	async addToWhitelistOperation(symbolFromChip) {
		if (!window.monitor?.isConfigEditable || this._savingSymbolFilter) return;
		if (this.hasSymbolFilterChanges()) {
			this.showToast('CONFIG', '请先保存币种名单草稿，再快捷添加币种', 'error');
			return;
		}
		const input = document.getElementById('whitelist-add-input');
		const rawInput = input
			? String(input.value || '')
					.trim()
					.toUpperCase()
			: '';
		const raw = String(symbolFromChip || rawInput)
			.trim()
			.toUpperCase();
		if (!raw) {
			this.showToast('ERROR', '请输入币种', 'error');
			return;
		}
		const ok = await this.ensureAuthenticated();
		if (!ok) return;
		try {
			const res = await fetch('/api/scanner/whitelist', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${this.authToken}`,
				},
				body: JSON.stringify({ symbol: raw }),
			});
			const data = await res.json();
			if (data.success) {
				this.showToast('SCANNER', `已加入白名单：${data.symbol}`, 'success');
				if (input) input.value = '';
				this.loadSymbolFilter();
			} else {
				this.showToast('ERROR', data.message || '加入白名单失败', 'error');
			}
		} catch (e) {
			console.error('加入白名单失败:', e);
			this.showToast('NETWORK ERROR', '加入白名单失败: ' + e.message, 'error');
		}
	}

	async addToBlacklistOperation(symbol) {
		if (!window.monitor?.isConfigEditable || this._savingSymbolFilter) return;
		if (this.hasSymbolFilterChanges()) {
			this.showToast('CONFIG', '请先保存币种名单草稿，再快捷添加币种', 'error');
			return;
		}
		const raw = String(symbol || '')
			.trim()
			.toUpperCase();
		if (!raw) {
			this.showToast('ERROR', '缺少币种', 'error');
			return;
		}
		const ok = await this.ensureAuthenticated();
		if (!ok) return;
		try {
			const res = await fetch('/api/scanner/blacklist', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${this.authToken}`,
				},
				body: JSON.stringify({ symbol: raw }),
			});
			const data = await res.json();
			if (data.success) {
				this.showToast('SCANNER', `已加入黑名单：${data.symbol}`, 'success');
				this.loadSymbolFilter();
			} else {
				this.showToast('ERROR', data.message || '加入黑名单失败', 'error');
			}
		} catch (e) {
			console.error('加入黑名单失败:', e);
			this.showToast('NETWORK ERROR', '加入黑名单失败: ' + e.message, 'error');
		}
	}
}

// 创建全局实例
window.scannerManager = new ScannerManager();

// 页面加载完成后初始化；动态加载脚本时 DOMContentLoaded 可能已经触发过
function initScannerManagerOnce() {
	if (!window.scannerManager || window.scannerManager._initialized) return;
	window.scannerManager._initialized = true;
	window.scannerManager.init();
}

if (document.readyState === 'loading') {
	document.addEventListener('DOMContentLoaded', initScannerManagerOnce);
} else {
	initScannerManagerOnce();
}
