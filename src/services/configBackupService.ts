import {isPolicyKey} from "../system/policyKeys";
import {
	ADVANCED_SETTINGS,
	RELOADABLE_ADVANCED_KEYS,
	validateAdvancedValue,
	type AdvancedSetting,
} from "../config/advancedSettings";
import { DASHBOARD_SETTINGS, validateDashboardSettings } from "../config/dashboardSettings";
import { validateSwingStopConfig } from "../config/globalRiskValidation";
import {
	FRED_API_KEY_SETTING,
	NEWS_CALENDAR_SETTING_KEYS,
	validateNewsCalendarSettings,
} from "../config/newsCalendarSettings";
import {
	SYSTEM_DEFAULT_ACCOUNT_CONFIG,
	SYSTEM_DEFAULT_RUNTIME_CONFIG_MAP,
} from "../config/systemDefaultParams";
import { tradingIntervalMs } from "../system/tradingStartupGate";
import { portfolioPolicy, type Policy } from "../portfolio/policy";
import { validateQuantConfig } from "../quant/strategies";
import { canReloadAdvancedKey } from "./advancedSettingsService";
import { TOKENIZED_STOCK_CONTRACT_RUNTIME_KEYS } from "./tokenizedStockContractConfig";

export const CONFIG_BACKUP_FORMAT = "quant.config.backup";
export const CONFIG_BACKUP_VERSION = 3;

export const CONFIG_BACKUP_EXCHANGE_RUNTIME_KEYS = new Set([
	"EXCHANGE",
	"GATE_USE_TESTNET",
	"OKX_USE_TESTNET",
	"BINANCE_USE_TESTNET",
	"BINANCE_USE_WEBSOCKET",
	"BINANCE_WS_URL",
	"OKX_WS_URL",
	"GATE_API_KEY",
	"GATE_API_SECRET",
	"OKX_API_KEY",
	"OKX_API_SECRET",
	"OKX_API_PASSPHRASE",
	"BINANCE_API_KEY",
	"BINANCE_API_SECRET",
]);

export const CONFIG_BACKUP_SECRET_RUNTIME_KEYS = new Set([
	"OPENAI_API_KEY",
	FRED_API_KEY_SETTING,
	"NOTIFICATION_WEBHOOK_URL",
	"NOTIFICATION_WEBHOOK_SECRET",
	"NOTIFICATION_TELEGRAM_BOT_TOKEN",
	"NOTIFICATION_BARK_URL",
	"GATE_API_KEY",
	"GATE_API_SECRET",
	"OKX_API_KEY",
	"OKX_API_SECRET",
	"OKX_API_PASSPHRASE",
	"BINANCE_API_KEY",
	"BINANCE_API_SECRET",
]);

export const CONFIG_BACKUP_RUNTIME_KEYS = new Set(
	[
		...Object.keys(SYSTEM_DEFAULT_RUNTIME_CONFIG_MAP),
		...Object.keys(DASHBOARD_SETTINGS),
		...NEWS_CALENDAR_SETTING_KEYS,
		...TOKENIZED_STOCK_CONTRACT_RUNTIME_KEYS,
	].filter((key) => !CONFIG_BACKUP_SECRET_RUNTIME_KEYS.has(key) && !isPolicyKey(key)),
);

export const CONFIG_BACKUP_ACCOUNT_KEYS = new Map<string, string>([
	["ACCOUNT_STOP_LOSS_USDT", "account_stop_loss_usdt"],
	["ACCOUNT_TAKE_PROFIT_USDT", "account_take_profit_usdt"],
	["ACCOUNT_MAX_LOSS_USDT", "account_max_loss_usdt"],
]);

const STARTUP_DEFINITIONS = new Map<string, AdvancedSetting>(
	ADVANCED_SETTINGS.map((setting) => [setting.key, setting]),
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeBackupExchangeRuntimeValue(key: string, value: unknown): string {
	const raw = String(value ?? "").trim();
	if (key === "EXCHANGE") {
		const exchange = raw.toLowerCase();
		return exchange === "okx" || exchange === "binance" ? exchange : "gate";
	}
	if (key.endsWith("_USE_TESTNET") || key === "BINANCE_USE_WEBSOCKET") {
		return ["true", "1", "on", "yes"].includes(raw.toLowerCase()) ? "true" : "false";
	}
	return raw;
}

export function pickRuntimeBackupValue(key: string, kv: Map<string, string>): string {
	const dbKey = `runtime:${key}`;
	if (kv.has(dbKey)) return kv.get(dbKey) || "";
	if (process.env[key] !== undefined) return String(process.env[key]);
	return (
		SYSTEM_DEFAULT_RUNTIME_CONFIG_MAP[key] ??
		String((DASHBOARD_SETTINGS as Record<string, { default: unknown }>)[key]?.default ?? "")
	);
}

export function pickAccountBackupValue(
	envKey: string,
	dbKey: string,
	kv: Map<string, string>,
): string {
	if (kv.has(dbKey)) return kv.get(dbKey) || "";
	if (process.env[envKey] !== undefined) return String(process.env[envKey]);
	const defaultEntry = SYSTEM_DEFAULT_ACCOUNT_CONFIG.find(([key]) => key === dbKey);
	return defaultEntry?.[1] ?? "";
}

export function pickStartupBackupValue(
	setting: AdvancedSetting,
	kv: Map<string, string>,
): string {
	return (
		kv.get(`startup:${setting.key}`) ??
		kv.get(`runtime:${setting.key}`) ??
		process.env[setting.key] ??
		setting.defaultValue
	);
}

export interface ConfigBackupExtras {
	portfolioConfig?: Policy | null;
	quantConfig?: Record<string, unknown> | null;
}

export function buildConfigBackupSnapshot(
	kv: Map<string, string>,
	extras: ConfigBackupExtras = {},
) {
	const runtimeConfig: Record<string, string> = {};
	for (const key of Array.from(CONFIG_BACKUP_RUNTIME_KEYS).sort()) {
		if (STARTUP_DEFINITIONS.has(key)) continue;
		runtimeConfig[key] = pickRuntimeBackupValue(key, kv);
	}
	const accountConfig: Record<string, string> = {};
	for (const [envKey, dbKey] of CONFIG_BACKUP_ACCOUNT_KEYS) {
		accountConfig[envKey] = pickAccountBackupValue(envKey, dbKey, kv);
	}
	const startupConfig = Object.fromEntries(
		ADVANCED_SETTINGS.map((setting) => [setting.key, pickStartupBackupValue(setting, kv)]),
	);
	const portfolioConfig = extras.portfolioConfig ?? undefined;
	const quantConfig = extras.quantConfig ?? undefined;
	return {
		format: CONFIG_BACKUP_FORMAT,
		version: CONFIG_BACKUP_VERSION,
		app: "quant.ai",
		exportedAt: new Date().toISOString(),
		restartRequired: ADVANCED_SETTINGS.some((s) => !RELOADABLE_ADVANCED_KEYS.has(s.key)),
		runtimeConfig,
		accountConfig,
		startupConfig,
		...(portfolioConfig ? { portfolioConfig } : {}),
		...(quantConfig ? { quantConfig } : {}),
		excludedSecretKeys: Array.from(CONFIG_BACKUP_SECRET_RUNTIME_KEYS).sort(),
		scope:
			"运行参数（含动态仓位、宏观事件日历与美股永续三引擎）、账户风控、启动配置、组合 AI 策略与多策略量化配置；不包含密钥、业务数据、独立表中的过滤器参数和回测任务计划",
		counts: {
			runtime: Object.keys(runtimeConfig).length,
			startup: Object.keys(startupConfig).length,
			account: Object.keys(accountConfig).length,
			portfolio: portfolioConfig ? 1 : 0,
			quant: quantConfig ? 1 : 0,
		},
	};
}

export type NormalizedConfigBackupImport =
	| {
			ok: true;
			version: number;
			runtimeConfig: Array<[string, string]>;
			accountConfig: Array<[string, string]>;
			startupConfig: Array<[string, string]>;
			portfolioConfig: Policy | null;
			quantConfig: ReturnType<typeof validateQuantConfig> | null;
			skippedKeys: string[];
			downgradedKeys: string[];
	  }
	| {
			ok: false;
			message: string;
	  };

export function normalizeConfigBackupPayload(rawBackup: unknown): NormalizedConfigBackupImport {
	if (!isPlainRecord(rawBackup)) {
		return { ok: false, message: "配置备份格式无效" };
	}
	const backupFormat = String(rawBackup.format || "");
	const version = Number(rawBackup.version);
	if (backupFormat !== CONFIG_BACKUP_FORMAT || version !== CONFIG_BACKUP_VERSION) {
		return { ok: false, message: `仅支持 ${CONFIG_BACKUP_FORMAT} v${CONFIG_BACKUP_VERSION} 备份格式` };
	}
	const hasAnySection =
		isPlainRecord(rawBackup.runtimeConfig) ||
		isPlainRecord(rawBackup.accountConfig) ||
		isPlainRecord(rawBackup.startupConfig) ||
		isPlainRecord(rawBackup.portfolioConfig) ||
		isPlainRecord(rawBackup.quantConfig);
	if (!hasAnySection) {
		return { ok: false, message: "配置备份缺少可识别的配置段" };
	}

	const runtimeMap = new Map<string, string>();
	const accountConfig: Array<[string, string]> = [];
	const startupMap = new Map<string, string>();
	const skipped = new Set<string>();
	const downgraded = new Set<string>();

	const addSkipped = (key: string) => {
		if (key) skipped.add(key);
	};

	const normalizeRuntimeEntry = (key: string, value: unknown): string | { error: string } => {
		if (key === "TRADING_INTERVAL_MINUTES") {
			try {
				tradingIntervalMs(value);
			} catch (error) {
				return { error: (error as Error).message };
			}
		}
		const swingValueError = validateSwingStopConfig({ [key]: value });
		if (swingValueError) return { error: swingValueError };
		let normalized = CONFIG_BACKUP_EXCHANGE_RUNTIME_KEYS.has(key)
			? normalizeBackupExchangeRuntimeValue(key, value)
			: String(value ?? "");
		// 安全守卫：禁止通过配置备份绕过美股永续正式盘实盘双闸门
		if (key === "TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED" && normalized.trim().toLowerCase() === "true") {
			normalized = "false";
			downgraded.add("TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED(true->false)");
		}
		if (key === "TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE" && normalized.trim().toLowerCase() === "live") {
			normalized = "dry_run";
			downgraded.add("TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE(live->dry_run)");
		}
		return normalized;
	};

	if (isPlainRecord(rawBackup.runtimeConfig)) {
		for (const [key, value] of Object.entries(rawBackup.runtimeConfig)) {
			if (
				STARTUP_DEFINITIONS.has(key) ||
				CONFIG_BACKUP_SECRET_RUNTIME_KEYS.has(key) ||
				!CONFIG_BACKUP_RUNTIME_KEYS.has(key)
			) {
				addSkipped(key);
				continue;
			}
			const normalized = normalizeRuntimeEntry(key, value);
			if (typeof normalized !== "string") return { ok: false, message: normalized.error };
			runtimeMap.set(key, normalized);
		}
	}

	if (isPlainRecord(rawBackup.accountConfig)) {
		for (const [key, value] of Object.entries(rawBackup.accountConfig)) {
			const dbKey = CONFIG_BACKUP_ACCOUNT_KEYS.get(key);
			if (!dbKey) {
				addSkipped(key);
				continue;
			}
			accountConfig.push([dbKey, String(value ?? "")]);
		}
	}

	if (rawBackup.startupConfig !== undefined) {
		if (!isPlainRecord(rawBackup.startupConfig)) {
			return { ok: false, message: "startupConfig 必须为配置对象" };
		}
		try {
			for (const [key, value] of Object.entries(rawBackup.startupConfig)) {
				const definition = STARTUP_DEFINITIONS.get(key);
				if (!definition) {
					addSkipped(key);
					continue;
				}
				startupMap.set(key, validateAdvancedValue(definition, value));
			}
		} catch (error) {
			return { ok: false, message: String(error) };
		}
	}

	let portfolioConfig: Policy | null = null;
	if (rawBackup.portfolioConfig !== undefined && rawBackup.portfolioConfig !== null) {
		if (!isPlainRecord(rawBackup.portfolioConfig)) {
			return { ok: false, message: "portfolioConfig 必须为对象" };
		}
		const parsed = portfolioPolicy.safeParse(rawBackup.portfolioConfig);
		if (!parsed.success) {
			return {
				ok: false,
				message: `组合 AI 配置无效：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
			};
		}
		portfolioConfig = parsed.data;
	}

	let quantConfig: ReturnType<typeof validateQuantConfig> | null = null;
	if (rawBackup.quantConfig !== undefined && rawBackup.quantConfig !== null) {
		if (!isPlainRecord(rawBackup.quantConfig)) {
			return { ok: false, message: "quantConfig 必须为对象" };
		}
		try {
			quantConfig = validateQuantConfig(rawBackup.quantConfig);
		} catch (error) {
			return { ok: false, message: `多策略量化配置无效：${String((error as Error)?.message || error)}` };
		}
	}

	const runtimeConfig = Array.from(runtimeMap.entries());
	const startupConfig = Array.from(startupMap.entries());

	if (
		runtimeConfig.length +
			accountConfig.length +
			startupConfig.length +
			(portfolioConfig ? 1 : 0) +
			(quantConfig ? 1 : 0) ===
		0
	) {
		return { ok: false, message: "配置备份没有可导入的配置项" };
	}

	const runtimeObj = Object.fromEntries(runtimeConfig);
	const swingError = validateSwingStopConfig(runtimeObj);
	if (swingError) return { ok: false, message: swingError };
	const dashboardError = validateDashboardSettings(runtimeObj);
	if (dashboardError) return { ok: false, message: dashboardError };
	const newsCalendarError = validateNewsCalendarSettings(runtimeObj);
	if (newsCalendarError) return { ok: false, message: newsCalendarError };

	for (const [key, value] of accountConfig) {
		const n = Number(value);
		if (!value.trim() || !Number.isFinite(n) || n < 0 || (key === "account_take_profit_usdt" && n <= 0)) {
			return { ok: false, message: `账户风控参数无效：${key}` };
		}
	}

	return {
		ok: true,
		version,
		runtimeConfig,
		accountConfig,
		startupConfig,
		portfolioConfig,
		quantConfig,
		skippedKeys: Array.from(skipped).sort(),
		downgradedKeys: Array.from(downgraded).sort(),
	};
}

export interface ConfigBackupDiffItem {
	section: "runtime" | "startup" | "account" | "portfolio" | "quant";
	key: string;
	before: string;
	after: string;
	reloadable?: boolean;
}

export function buildConfigBackupDiff(
	normalized: Extract<NormalizedConfigBackupImport, { ok: true }>,
	currentKv: Map<string, string>,
	currentPortfolio: Policy | null,
	currentQuant: Record<string, unknown> | null,
) {
	const changes: ConfigBackupDiffItem[] = [];
	const accountEnvByDbKey = new Map(
		Array.from(CONFIG_BACKUP_ACCOUNT_KEYS.entries()).map(([envKey, dbKey]) => [dbKey, envKey]),
	);

	for (const [key, after] of normalized.runtimeConfig) {
		const before = pickRuntimeBackupValue(key, currentKv);
		if (before !== after) {
			changes.push({ section: "runtime", key, before, after, reloadable: true });
		}
	}

	let autoReloadableStartupCount = 0;
	let restartRequiredStartupCount = 0;
	for (const [key, after] of normalized.startupConfig) {
		const def = STARTUP_DEFINITIONS.get(key);
		if (!def) continue;
		const before = pickStartupBackupValue(def, currentKv);
		if (before !== after) {
			const reloadable = canReloadAdvancedKey(def.key, before, after);
			if (reloadable) autoReloadableStartupCount += 1;
			else restartRequiredStartupCount += 1;
			changes.push({ section: "startup", key, before, after, reloadable });
		}
	}

	for (const [dbKey, after] of normalized.accountConfig) {
		const envKey = accountEnvByDbKey.get(dbKey) || dbKey;
		const before = pickAccountBackupValue(envKey, dbKey, currentKv);
		if (before !== after) {
			changes.push({ section: "account", key: envKey, before, after, reloadable: true });
		}
	}

	const portfolioChangedKeys: string[] = [];
	if (normalized.portfolioConfig) {
		const beforeObj = (currentPortfolio || {}) as Record<string, unknown>;
		const afterObj = normalized.portfolioConfig as Record<string, unknown>;
		const allKeys = new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]);
		for (const k of allKeys) {
			const b = JSON.stringify(beforeObj[k]);
			const a = JSON.stringify(afterObj[k]);
			if (b !== a) {
				portfolioChangedKeys.push(k);
				changes.push({
					section: "portfolio",
					key: `portfolio.${k}`,
					before: beforeObj[k] === undefined ? "(默认)" : String(beforeObj[k]),
					after: afterObj[k] === undefined ? "(默认)" : String(afterObj[k]),
					reloadable: true,
				});
			}
		}
	}

	const quantChangedKeys: string[] = [];
	if (normalized.quantConfig) {
		const beforeObj = (currentQuant || {}) as Record<string, unknown>;
		const afterObj = normalized.quantConfig as unknown as Record<string, unknown>;
		const allKeys = new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]);
		for (const k of allKeys) {
			const b = JSON.stringify(beforeObj[k]);
			const a = JSON.stringify(afterObj[k]);
			if (b !== a) {
				quantChangedKeys.push(k);
				changes.push({
					section: "quant",
					key: `quant.${k}`,
					before: beforeObj[k] === undefined ? "(默认)" : JSON.stringify(beforeObj[k]),
					after: afterObj[k] === undefined ? "(默认)" : JSON.stringify(afterObj[k]),
					reloadable: true,
				});
			}
		}
	}

	return {
		version: normalized.version,
		totalItems:
			normalized.runtimeConfig.length +
			normalized.startupConfig.length +
			normalized.accountConfig.length +
			(normalized.portfolioConfig ? 1 : 0) +
			(normalized.quantConfig ? 1 : 0),
		changedCount: changes.length,
		counts: {
			runtime: normalized.runtimeConfig.length,
			startup: normalized.startupConfig.length,
			account: normalized.accountConfig.length,
			portfolio: normalized.portfolioConfig ? 1 : 0,
			quant: normalized.quantConfig ? 1 : 0,
			changedRuntime: changes.filter((c) => c.section === "runtime").length,
			changedStartup: changes.filter((c) => c.section === "startup").length,
			changedAccount: changes.filter((c) => c.section === "account").length,
			changedPortfolioFields: portfolioChangedKeys.length,
			changedQuantFields: quantChangedKeys.length,
		},
		autoReloadableStartupCount,
		restartRequiredStartupCount,
		restartRequired: restartRequiredStartupCount > 0,
		skippedKeys: normalized.skippedKeys,
		downgradedKeys: normalized.downgradedKeys,
		allChanges: changes,
		sampleChanges: changes.slice(0, 40),
		truncatedChanges: Math.max(0, changes.length - 40),
	};
}
