(() => {
	const keys = [
		"SCANNER_MARKET_DATA_SOURCE",
		"SCALP_DIAGNOSTICS_ENABLED",
		"SCANNER_EXECUTION_MAX_PRICE_DEVIATION_BPS",
		"SCANNER_EXECUTION_MAX_SPREAD_BPS",
		"SCANNER_EXECUTION_MIN_DEPTH_USDT",
	];
	let current = null;
	const field = (key) => document.getElementById(`connection-${key}`);
	const result = document.getElementById("scanner-connection-result");
	const isConfigReadOnly = () =>
		document.getElementById("tab-config")?.dataset?.configReadonly === "1";
	function syncReadOnly() {
		const ro = isConfigReadOnly();
		const saveBtn = document.getElementById("scanner-connection-save");
		if (saveBtn) saveBtn.disabled = ro;
		for (const key of keys) {
			const el = field(key);
			if (el) el.disabled = ro;
		}
		const fs = document.getElementById("scanner-independent-execution-fields");
		if (fs) {
			const binance = current ? current.exchange === "binance" : false;
			fs.disabled = !binance || ro;
		}
	}
	function render(data) {
		current = data;
		for (const key of keys) {
			const el = field(key);
			if (el.type === "checkbox") el.checked = data.saved[key] === "true";
			else el.value = data.saved[key];
		}
		const binance = data.exchange === "binance";
		field("SCANNER_MARKET_DATA_SOURCE").querySelector(
			'[value="binance_mainnet"]',
		).disabled = !binance;
		document.getElementById("scanner-independent-execution-fields").disabled =
			!binance || isConfigReadOnly();
		document.getElementById("scanner-independent-execution-fields").hidden =
			!binance;
		syncReadOnly();
		document.getElementById("scanner-connection-status").textContent =
			`交易所：${data.exchange.toUpperCase()}；下单环境：${data.executionEnvironment === "testnet" ? "测试网 / 模拟盘" : "正式盘"}；当前行情源：${data.activeSource}。${data.publicMarketDescription}`;
		result.textContent = data.restartRequired
			? "已保存的行情源尚未生效，请重启服务。"
			: "当前行情源配置已生效。";
	}
	async function load() {
		try {
			const token = sessionStorage.getItem("auth_token");
			const headers = token ? { Authorization: `Bearer ${token}` } : {};
			const res = await fetch("/api/scanner/connection-settings", { headers });
			const data = await res.json();
			if (!res.ok || !data.success) throw new Error(data.message || "读取失败");
			render(data);
		} catch (error) {
			result.textContent = error.message;
		}
	}
	document
		.getElementById("scanner-connection-refresh")
		.addEventListener("click", load);
	document
		.getElementById("scanner-connection-save")
		.addEventListener("click", async (event) => {
			const button = event.currentTarget;
			button.disabled = true;
			try {
				if (!current) throw new Error("请先读取配置");
				const token = sessionStorage.getItem("auth_token");
				if (!token) throw new Error("请先登录后保存配置");
				const values = {};
				for (const key of keys) {
					const el = field(key);
					if (el.closest("fieldset")?.disabled) continue;
					if (!el.checkValidity()) throw new Error("请检查参数范围");
					values[key] = el.type === "checkbox" ? String(el.checked) : el.value;
				}
				const res = await fetch("/api/scanner/connection-settings", {
					method: "PATCH",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${token}`,
					},
					body: JSON.stringify(values),
				});
				const data = await res.json();
				if (!res.ok || !data.success)
					throw new Error(data.message || "保存失败");
				render(data);
				if (!data.restartRequired)
					result.textContent = "已保存，诊断和执行保护参数即时生效。";
			} catch (error) {
				result.textContent = error.message;
			} finally {
				button.disabled = isConfigReadOnly();
			}
		});
	window.addEventListener?.("quant:config-readonly-change", syncReadOnly);
	document
		.querySelector('[data-tab="tab-scanner"]')
		?.addEventListener("click", load);
	if (sessionStorage.getItem("auth_token")) {
		load();
	} else {
		syncReadOnly();
	}
})();
