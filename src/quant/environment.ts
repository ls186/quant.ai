import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import type { QuantConfig } from "./strategies";

export type QuantEnvironment = { exchange: "binance" | "okx" | "gate"; network: "testnet" | "live"; account: string; id: string };

/** Never persist keys. An explicit account ID survives key rotation; otherwise isolate by key fingerprint. */
export function quantEnvironment(): QuantEnvironment {
	const exchange = (process.env.EXCHANGE || "gate").toLowerCase();
	if (exchange !== "binance" && exchange !== "okx" && exchange !== "gate") throw new Error("不支持的量化交易所");
	const network = process.env[`${exchange.toUpperCase()}_USE_TESTNET`] === "true" ? "testnet" : "live";
	const identity = process.env.TRADING_ACCOUNT_ID || process.env[`${exchange.toUpperCase()}_API_KEY`];
	const account = identity?.trim() ? createHash("sha256").update(`${exchange}:${identity}`).digest("hex").slice(0, 24) : "unconfigured";
	return { exchange, network, account, id: `${exchange}:${network}:${account}` };
}

export function assertQuantEnvironment(execution: QuantConfig["execution"], expected?: string) {
	const environment = quantEnvironment();
	if (execution !== "paper") {
		if (environment.network !== execution) throw new Error(`量化选择 ${execution}，但当前交易所连接为 ${environment.network}，禁止跨环境下单`);
		if (environment.account === "unconfigured") throw new Error("量化实际执行缺少交易账户配置");
		if (execution === "live" && process.env[`${environment.exchange.toUpperCase()}_USE_TESTNET`] !== "false")
			throw new Error("正式盘要求明确配置对应交易所 USE_TESTNET=false");
	}
	if (expected && expected !== environment.id) throw new Error("交易环境或账户已变化，本批次禁止继续开仓");
	return environment;
}

type Db = Pick<Client, "execute">;
export const EXECUTION_OWNER_KEY = "safety:execution_environment";

export function executionIdentity() {
	const env = quantEnvironment();
	const network = process.env[`${env.exchange.toUpperCase()}_USE_TESTNET`];
	if (env.account === "unconfigured" || (network !== "true" && network !== "false"))
		throw new Error("账户或交易网络未明确配置，禁止执行");
	return env;
}

/** Read the active account/network binding from quant or general execution owner, rejecting conflicts. */
export async function readExecutionEnvironmentBinding(db: Db): Promise<QuantEnvironment | null> {
	const rows = (await db.execute(
		"SELECT key,value FROM system_config WHERE key IN ('quant:execution_environment','safety:execution_environment')",
	)).rows;
	if (!rows.length) return null;
	let resolved: QuantEnvironment | null = null;
	for (const row of rows) {
		const parsed = JSON.parse(String(row.value)) as Partial<QuantEnvironment> | null;
		if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string" || !parsed.id.trim()) {
			throw new Error("执行环境绑定格式无效");
		}
		const normalized: QuantEnvironment = {
			exchange: parsed.exchange as QuantEnvironment["exchange"],
			network: parsed.network as QuantEnvironment["network"],
			account: String(parsed.account ?? ""),
			id: parsed.id,
		};
		if (!resolved) {
			resolved = normalized;
		} else if (
			resolved.id !== normalized.id ||
			(resolved.exchange && normalized.exchange && resolved.exchange !== normalized.exchange) ||
			(resolved.network && normalized.network && resolved.network !== normalized.network) ||
			(resolved.account && normalized.account && resolved.account !== normalized.account)
		) {
			throw new Error("当前交易账户/环境与执行库绑定不一致，请使用独立 DATABASE_URL");
		}
	}
	return resolved;
}

/** Check both the general execution owner and the independent quant ledger binding. */
export async function checkExecutionOwner(db: Db, expected = executionIdentity().id) {
	const env = executionIdentity();
	const rows = (await db.execute("SELECT key,value FROM system_config WHERE key IN ('safety:execution_environment','quant:execution_environment')")).rows;
	for (const row of rows) {
		const stored = JSON.parse(String(row.value));
		if (stored?.id !== env.id || stored.exchange !== env.exchange || stored.network !== env.network || stored.account !== env.account)
			throw new Error("当前交易账户/环境与执行库绑定不一致，请使用独立 DATABASE_URL");
	}
	if (env.id !== expected || executionIdentity().id !== expected) throw new Error("交易账户/环境已变化，禁止执行");
	return rows.length > 0;
}

// The migration inventory and the restart dispatcher must see identical requests.
export const pendingExitSql = `SELECT e.*,p.quantity AS remaining FROM quant_exit_requests e
  JOIN positions p ON p.position_uid=e.position_uid WHERE ABS(CAST(p.quantity AS REAL))>0`;

// Only fixed schema names and predicates may enter this SQL. Older installations
// may not yet contain every execution journal.
const activeState: Record<string, string> = {
	positions: "quantity IS NULL OR quantity<>0",
	tokenized_stock_contract_positions: "status IS NULL OR upper(status)<>'CLOSED' OR quantity<>0",
	quant_order_intents: "status IS NULL OR status NOT IN ('completed','unfilled','aborted')",
	tokenized_stock_contract_orders: "status IS NULL OR status NOT IN ('completed','unfilled','aborted')",
	llm_resting_orders: "status IS NULL OR status NOT IN ('filled','cancelled','expired','failed')",
	tokenized_stock_resting_orders: "status IS NULL OR status NOT IN ('filled','cancelled','expired','failed')",
	native_protection_intents: "status<>'closed'",
	position_action_intents: "status NOT IN ('committed','failed')",
	position_cycle_candidates: "status IN ('created','promoted_to_llm') AND claim_token IS NOT NULL",
	scanner_cooldown_receipts: "status='pending'",
	ai_portfolio_actions: "status IN ('submitting','check_required')",
	account_risk_reservations: "status NOT IN ('released','settled')",
	quant_reduction_requests: "1",
	quant_exit_requests: "1",
	scanner_bridge_orders: "1",
	quant_emergency_pool_plans: "1",
	system_config: "(key='account_history:origin' AND value='unverified') OR key='safety:account_halt' OR key GLOB 'safety:native_reduction:*' OR key GLOB 'safety:native_stop:*' OR key GLOB 'safety:native_tp:*'",
};

export async function executionInventoryQueries(db: Db) {
	const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r => r.name));
	const hasUid = tables.has("quant_exit_requests") && tables.has("positions") &&
		(await db.execute("PRAGMA table_info(positions)")).rows.some(r => r.name === "position_uid");
	return Object.entries(activeState).filter(([name]) => tables.has(name)).map(([name, where]) => {
		// Incomplete old schemas retain the entire journal for manual review.
		if (name === "quant_exit_requests" && hasUid) return { name, sql: pendingExitSql };
		if (name === "scanner_bridge_orders" && tables.has("scanner_cooldown_receipts") && tables.has("position_action_intents"))
			where = `EXISTS (SELECT 1 FROM scanner_cooldown_receipts r WHERE r.signal_id=scanner_bridge_orders.signal_id
				AND r.environment_id=scanner_bridge_orders.environment_id AND r.status='pending')
				OR EXISTS (SELECT 1 FROM position_action_intents a WHERE a.intent_id=scanner_bridge_orders.action_intent_id
					AND a.status IN ('pending','uncertain'))`;
		if (name === "quant_emergency_pool_plans" && tables.has("quant_order_intents"))
			where = `EXISTS (SELECT 1 FROM quant_order_intents i WHERE i.client_order_id=quant_emergency_pool_plans.client_order_id
				AND (i.status IS NULL OR i.status NOT IN ('completed','unfilled','aborted')))`;
		if (name === "quant_reduction_requests" && tables.has("quant_reduction_completions"))
			where = "NOT EXISTS (SELECT 1 FROM quant_reduction_completions c WHERE c.action_key=quant_reduction_requests.action_key)";
		return { name, sql: `SELECT * FROM ${name} WHERE ${where}` };
	});
}

/** Every ordinary entry point uses the same atomic first-owner guard. */
export async function bindExecutionOwner(db: Db, expected = executionIdentity().id) {
	const env = executionIdentity();
	if (!await checkExecutionOwner(db, expected)) {
		const queries = await executionInventoryQueries(db);
		const guard = queries.map(q => ` AND NOT EXISTS (${q.sql})`).join("");
		await db.execute({sql:`INSERT OR IGNORE INTO system_config(key,value,updated_at)
			SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM system_config WHERE key='quant:execution_environment')${guard}`,
			args:[EXECUTION_OWNER_KEY, JSON.stringify(env), new Date().toISOString()]});
		if (!await checkExecutionOwner(db, expected)) throw new Error("执行库已有未绑定持仓、订单或熔断，请先离线核对账户归属");
	}
	return env;
}

export const bindRuntimeOwner = bindExecutionOwner;

/** One execution DB belongs to one account/network. Never relabel historical testnet fills as live. */
export async function bindQuantEnvironment(db: Client, execution: QuantConfig["execution"]) {
	const environment = assertQuantEnvironment(execution);
	if (execution === "paper") return environment;
	await checkExecutionOwner(db, environment.id);
	const key = "quant:execution_environment";
	const existing = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [key] });
	if (!existing.rows.length) {
		const history = await db.execute("SELECT DISTINCT execution FROM quant_events WHERE execution<>'paper'");
		if (history.rows.some(row => row.execution !== execution)) throw new Error("数据库已有其他执行环境的量化记录，请使用该账户/环境的独立 DATABASE_URL");
		// Old live positions have no network/account attribution. Require reconciliation before adopting them.
		if (execution === "live") {
			const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='positions'");
			if (table.rows.length) {
				const positions = await db.execute("SELECT COUNT(*) AS n FROM positions WHERE ABS(CAST(quantity AS REAL))>0");
				if (Number(positions.rows[0].n)) throw new Error("首次绑定正式量化账户前存在未归属环境的持仓，请先完成账户与持仓核对");
			}
		}
		await bindExecutionOwner(db, environment.id);
		await db.execute({ sql: "INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: [key, JSON.stringify(environment), new Date().toISOString()] });
	}
	const stored = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [key] });
	if (JSON.parse(String(stored.rows[0]?.value)).id !== environment.id)
		throw new Error("当前交易账户/环境与量化账本绑定不一致，请使用对应的独立 DATABASE_URL");
	return environment;
}
