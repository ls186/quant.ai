import "./helpers/offlineTrading.mjs";
import { mkdtempSync } from "node:fs";
import { pendingQuantOrders } from "../../src/quant/orderJournal";
import { confirmQuantOrder } from "../../src/quant/orderConfirmation";
import { settlePositionAddition, finalizePositionAddition } from "../../src/quant/positionAddition";
import { ExchangeReadUnavailableError } from "../../src/services/exchangeReadFailure";
import { getAccountHalt, isNativeLegHalt, latchAccountHalt } from "../../src/services/accountSafety";
import { retryNativeReductions } from "../../src/services/nativeProtectionReduction";
import { isTransientReadHalt } from "../../src/services/protectedHaltRecovery";
import { recoverTransientReadHalt } from "../../src/services/automaticHaltRecovery";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { operationalRecoveryProof } from "../../src/services/operationalHaltPolicy";
import { initPortfolio } from "../../src/portfolio/store";
import { reconcilePendingPortfolioExits, recoverPortfolio } from "../../src/portfolio/recovery";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { initMidTermTrendStorage } from "../../src/services/midTermTrendEngine";
import { prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { recoverQuantOrders } from "../../src/quant/orderRecovery";
import { freezePositionPoolSnapshot, poolPositions } from "../../src/quant/positionPoolProof";
import { mockNativeStops } from "./helpers/protectiveStops";

import { bindQuantEnvironment } from "../../src/quant/environment";
import { initQuantStorage } from "../../src/quant/storage";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	BINANCE_API_KEY: "offline",
	BINANCE_API_SECRET: "offline",
});

async function exercise(mode: "429" | "timeout" | "missing" | "write" | "portfolio" | "wrong" | "zero" | "portfolioZero" | "other429" | "own429", restart: boolean) {
	const folder = mkdtempSync(join(tmpdir(), "receipts-"));
	const connect = () => createClient({ url: "file:" + join(folder, "test.db").replaceAll("\\", "/") });
	let db = connect();
	try {
		await db.executeMultiple(CREATE_TABLES_SQL);
		await initMidTermTrendStorage(db);
		await initQuantStorage(db);
		const env = await bindQuantEnvironment(db,"testnet");
		const stamp = Date.now() - 1000,
			contract = "BTC_USDT";
		let submits = 0,
			remaining = 0;
		let order = { id: "101", contract, status: "finished", size: 3, filled: 2, fill_price: 100 };
		const entry = {
			id: "01",
			orderId: "101",
			contract,
			positionSide: "long",
			side: "buy",
			quantity: 2,
			price: 100,
			fee: 0.1,
			feeCurrency: "USDT",
			realizedPnl: 0,
			timestamp: stamp,
		};
		const fills = [entry];
		const query = async () => order;
		const client: any = {
			...mockNativeStops("stop-1"),
			placeOrder: async () => {
				submits++;
				return order;
			},
			getOrder: query,
			getOrderByClientId: query,
			getExecutionFills: async () => fills,
			getOpenOrders: async () => [],
			getOpenConditionalOrders: async () => [],
			getContractInfo: async () => ({ quantoMultiplier: 1, priceTick: 0.01, takerFeeRate: 0.0005 }),
			getPositions: async () =>
				remaining
					? [
							{
								contract,
								size: String(remaining),
								positionSide: "LONG",
								entryPrice: "100",
								markPrice: "100",
								leverage: "2",
							},
						]
					: [],
		};
		const common = { execution: "testnet" as const, environmentId: env.id, symbol: "BTC" };
		const recover = async (status = "completed") => {
			const result = await recoverQuantOrders(db, client);
			assert.equal(result[0]?.status, status, JSON.stringify(result));
			assert.deepEqual(await recoverQuantOrders(db, client), []);
		};
		const count = async () => Number((await db.execute("SELECT count(*) n FROM trades")).rows[0].n);
		const id = await prepareQuantOrder(db, {
			...common,
			action: "open",
			request: { contract, size: 3, price: 101, tif: "ioc", expectedLeverage: 2 },
			context: {
				keltner: {
					setup: {
						side: "long",
						reason: "fixture",
						metrics: { adx14: 25, er20: 0.4, atr14: 2, extensionAtr: 0.1 },
					} as any,
					effectiveRiskPct: 1,
					equity: 1000,
					available: 800,
					fundingStats: null,
					barClose: stamp,
					leverage: 2,
					tick: 0.01,
					stopDist: 5,
					multiplier: 1,
					liveCount: 0,
					expiresAt: Date.now() + 30000,
				},
			},
		});
		await submitQuantOrder(db, client, id);
		assert.equal(await count(), 0);
		remaining = order.filled;
		await recover();
		assert.equal(await count(), 1);
		assert.equal(submits, 1);

		const position = (await poolPositions(db, "BTC", "long"))[0];
		assert.equal(position.stop_loss, 95);
		assert.equal(position.quantity, 2);
		const pool = await freezePositionPoolSnapshot(db, client, [position]);
		const portfolio = mode === "portfolio" || mode === "portfolioZero";
		const add = await prepareQuantOrder(db, {
			...common,
			action: "open",
			request: { contract, size: 2, price: 0 },
			context: {
				position,
				positionAddition: {
					version: 1,
					reason: portfolio ? "portfolio_add" : "dashboard_manual_add",
					tightenStopLoss: portfolio ? 96 : undefined,
					persistLayer: true,
					maxMargin: 150,
					pool,
					expiresAt: Date.now() + 60000,
				},
			},
		});
		const zero = mode === "zero" || mode === "portfolioZero";
		order = { ...order, id: "102", size: 2, filled: zero ? 0 : 1, status: zero ? "cancelled" : "finished" };

		await submitQuantOrder(db, client, add);
		remaining = zero ? 2 : 3;
		const added = { ...entry, id: "02", orderId: "102", quantity: 1, fee: 0.05, timestamp: Date.now() };
		if (!zero) fills.push(added);
		const reopen = () => { db.close(); db = connect(); };
		const portfolioState = async () => {
			const rows = async (sql:string) => (await db.execute(sql)).rows.map(r => ({...r}));
			return {
				actions: await rows("SELECT * FROM ai_portfolio_actions"),
				cycles: await rows("SELECT * FROM ai_portfolio_cycles"),
				halt: await getAccountHalt(db),
				audit: await rows("SELECT value FROM system_config WHERE key='safety:last_account_halt_reset'"),
				ledger: await Promise.all(["positions","trades","quant_order_intents","quant_order_observations","quant_exchange_fills"]
					.map(table => rows("SELECT * FROM "+table+" ORDER BY rowid"))),
			};
		};
		await db.execute(`INSERT INTO positions(position_uid,exchange,symbol,quantity,entry_price,current_price,liquidation_price,
    unrealized_pnl,leverage,side,stop_loss,entry_order_id,opened_at,source,opened_strategy)
    SELECT 'healthy','binance','ETH',1,100,100,0,0,2,'long',95,'healthy-order',opened_at,source,opened_strategy FROM positions WHERE symbol='BTC'`);
		const positions = await client.getPositions();
		positions.push({ ...positions[0], contract: "ETH_USDT", size: "1" });
		client.getContractInfo = async () => ({
			quantoMultiplier: 1,
			lotSize: 1,
			priceTick: 0.01,
			takerFeeRate: 0.0005,
		});
		client.getPendingOrderRisk = async () => [];
		let outages = 0,
			writes = 0;
		client.getPositions = async () => {
			if ((mode === "429" || mode === "timeout") && !outages && (await count()) === 2) {
				outages++;
				throw new ExchangeReadUnavailableError(mode);
			}
			return positions;
		};
		const stopOutage = mode === "other429" || mode === "own429";
		if (stopOutage) {
			positions[0].size="2";
			await ensureNativeProtection(db,client);
			positions[0].size="3";
		}
		const read = client.getProtectiveStop,
			place = client.placeProtectiveStop;
		client.getProtectiveStop = async (c: string, id: string) => {
			if (stopOutage && c === (mode === "other429" ? "ETH_USDT" : contract)) {
				outages++;
				throw new ExchangeReadUnavailableError("429");
			}
			if (c === contract && mode === "missing") return null;
			if (c === contract && mode === "write") {
				if (writes) throw new ExchangeReadUnavailableError("timeout after write");
				return { ...(await read(c, id)), active: false };
			}
			return read(c, id);
		};
		client.placeProtectiveStop = async (c: string, ...args: any[]) => {
			if (c === contract) {
				writes++;
				// The failed BTC stop is terminal. Its replacement must have a new ID.
				if (mode === "write") return mockNativeStops("stop-2").placeProtectiveStop(c, args[0], args[1]);
			}
			return place(c, ...args);
		};
		if (restart) {
			db.close();
			db = connect();
			if (mode === "wrong" || zero) {
				client.getOrder = async () => {
					if (zero) throw new ExchangeReadUnavailableError("timeout");
					return { ...order, clientOrderId: id };
				};
				for (let i = 0; i < 2; i++) {
					const [result] = await recoverQuantOrders(db, client);
					assert.equal(result.status, "uncertain");
					assert.match(result.reason!, zero ? /timeout/ : /客户端标识不一致/);
					assert.equal(await count(), 1);
					assert.equal(submits, 2);
					assert.equal((await getAccountHalt(db))?.reason, "unknown_add_order:BTC:" + add);
					db.close();
					db = connect();
				}
				client.getOrder = async () => ({ ...order, clientOrderId: add });
			}
			await recover(zero ? "unfilled" : "completed");
		} else {
			const terminal = await confirmQuantOrder(db, client, add);
			const intent = (await pendingQuantOrders(db))[0];
			const result = await settlePositionAddition(db, client, intent, "102", terminal.filledSize);
			assert.equal(await finalizePositionAddition(db, client, intent, result), portfolio || mode==="other429");
		}
		if (stopOutage) {
			assert.ok(outages > 0);
			assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'safety:native_reduction:*'")).rows.length,0);
			client.getProtectiveStop=read;
		}
		if (portfolio) {
			await initPortfolio(db);
			await db.execute({
				sql: `INSERT INTO ai_portfolio_cycles(id,environment,epoch,cycle,mode,as_of,expires,snapshot,status,updated)
       VALUES('c',?,'e','1','execute',0,0,'{}','check_required',0)`,
				args: [env.id],
			});
			await db.execute({
				sql: `INSERT INTO ai_portfolio_actions VALUES('c',?,'add','{}','check_required',?,'{}',0)`,
				args: ["position:" + position.position_uid, add],
			});
			await new Promise((resolve) => setTimeout(resolve, 5));
			const halt = zero ? (await getAccountHalt(db))! : await latchAccountHalt(db, "portfolio_add:BTC:" + add);
			if (!zero) assert.ok(
				Date.parse(
					String(
						(await db.execute("SELECT updated_at FROM quant_order_intents WHERE order_id='102'")).rows[0]
							.updated_at,
					),
				) < Date.parse(halt.triggeredAt),
			);
			await assert.rejects(operationalRecoveryProof(db, halt));
			const get = client.getPositions;
			client.getPositions = async () => {
				throw new ExchangeReadUnavailableError("429");
			};
			await reconcilePendingPortfolioExits(db, client);
			await assert.rejects(operationalRecoveryProof(db, halt));
			client.getPositions = get;
			const expectPending = async () => {
				const before = await portfolioState();
				assert.equal(before.actions[0].status,"check_required");
				assert.equal(before.cycles[0].status,"check_required");
				assert.deepEqual(before.halt,halt);
				assert.deepEqual(before.audit,[]);
				await reconcilePendingPortfolioExits(db,client);
				reopen();
				assert.deepEqual(await portfolioState(),before);
				assert.equal(submits,2);
			};
			const readFills = client.getExecutionFills;
			const ownerKeys = "key IN ('safety:execution_environment','quant:execution_environment')";
			const bindings = async () => (await db.execute("SELECT * FROM system_config WHERE "+ownerKeys+" ORDER BY key")).rows;
			const owners = await bindings();
			assert.equal(owners.length, 2);
			const original = await portfolioState();
			for (const change of [
				"DELETE FROM system_config WHERE "+ownerKeys,
				"UPDATE system_config SET value=json_set(value,'$.account','other') WHERE key='safety:execution_environment'",
			]) for (const concurrent of [false,true]) {
				let reads = 0;
				const invalidate = async () => {
					const other = connect();
					try { await other.execute(change); } finally { other.close(); }
					return bindings();
				};
				let changed = concurrent ? undefined : await invalidate();
				client.getPositions = async () => { reads++; return get(); };
				client.getExecutionFills = async () => {
					reads++;
					if (concurrent) changed = await invalidate();
					return fills;
				};
				await recoverPortfolio(db,client);
				assert.ok(changed);
				assert.equal(reads>0,concurrent);
				reopen();
				assert.equal(await recoverTransientReadHalt(db,client,Date.now()+120000),false);
				reopen();
				assert.deepEqual(await bindings(),changed);
				const pending = await portfolioState();
				assert.ok(pending.halt?.ownershipUnverified);
				const raw = await db.execute("SELECT value FROM system_config WHERE key='safety:account_halt'");
				assert.deepEqual({...pending,halt:JSON.parse(String(raw.rows[0].value))},original);
				assert.equal(submits,2);
				for (const owner of owners) await db.execute({
					sql:"INSERT OR REPLACE INTO system_config(id,key,value,updated_at) VALUES(?,?,?,?)",
					args:[owner.id,owner.key,owner.value,owner.updated_at],
				});
			}
			client.getPositions = get;
			// Recheck the frozen pool even if the position and its stop still look healthy.
			client.getExecutionFills = async () => zero ? [...fills,added] : [entry,{...added,price:101}];
			await expectPending();
			await expectPending();
			client.getExecutionFills = async () => { throw new ExchangeReadUnavailableError("429"); };
			await expectPending();
			client.getExecutionFills = async () => [];
			await expectPending();
			client.getExecutionFills = readFills;
			if (zero) {
				for (const conflict of [{state:"filled"},{state:"partially_filled"},{filledSize:1},{quantity:1},
					{reasonCode:"protection_pending"},{orderId:"101"},{intentId:id},{price:100},{fee:0.1}]) {
					await db.execute({sql:"UPDATE ai_portfolio_actions SET receipt=?",args:[JSON.stringify(conflict)]});
					await expectPending();
				}
				await db.execute("UPDATE ai_portfolio_actions SET receipt='{}'");
				// A second connection changes local evidence while the remote request is in flight.
				let changed = false;
				client.getExecutionFills = async () => {
					const other=connect();
					try {
						await other.execute("UPDATE positions SET quantity=3 WHERE symbol='BTC'");
						changed=true;
					} finally { other.close(); }
					return fills;
				};
				const before = await portfolioState();
				await reconcilePendingPortfolioExits(db,client);
				assert.ok(changed);
				reopen();
				assert.equal((await poolPositions(db,"BTC","long"))[0].quantity,3);
				await db.execute("UPDATE positions SET quantity=2 WHERE symbol='BTC'");
				assert.deepEqual(await portfolioState(),before);
				client.getExecutionFills=readFills;
			}
		}
		let proof = "";
		for (let i = 0; i < 2; i++) {
			db.close();
			db = connect();
			assert.deepEqual(await recoverQuantOrders(db, client), []);
			const halt = (await getAccountHalt(db))!;
			const closed: string[] = [];
			await retryNativeReductions(db, client, async (leg) => closed.push(leg.positionUid));
			assert.deepEqual(closed, mode === "missing" ? [position.position_uid] : []);
			assert.equal(writes, mode === "write" ? 1 : 0);
			if (portfolio && zero) {
				await recoverPortfolio(db, client);
				assert.equal((await db.execute("SELECT status FROM ai_portfolio_actions")).rows[0].status,"rejected");
			}
			if (portfolio && !zero) {
				await recoverPortfolio(db, client);
				const next = await operationalRecoveryProof(db, halt);
				if (proof) assert.equal(next, proof);
				proof = next;
				for (const sql of [
					"UPDATE ai_portfolio_actions SET receipt=json_set(receipt,'$.orderId','101')",
					"UPDATE ai_portfolio_actions SET receipt=json_set(receipt,'$.stopPrice',90)",
					"UPDATE ai_portfolio_actions SET target='position:healthy'",
					"UPDATE ai_portfolio_actions SET updated=0",
					"UPDATE ai_portfolio_actions SET receipt=json_set(receipt,'$.protectionCheckedAt',1)",
					"UPDATE ai_portfolio_cycles SET environment='wrong'",
					"UPDATE quant_exchange_fills SET position_uid='healthy' WHERE order_id='102'",
					"DELETE FROM quant_exchange_fills WHERE order_id='102'",
					"DELETE FROM quant_order_observations WHERE client_order_id=(SELECT client_order_id FROM quant_order_intents WHERE order_id='102')",
					"UPDATE trades SET quantity=2 WHERE order_id='102'",
				]) {
					const tx = await db.transaction("write");
					try {
						// Simulate a damaged legacy ledger only inside the rolled-back fixture.
						for (const trigger of [
							"quant_fills_no_update",
							"quant_fills_no_delete",
							"quant_order_observations_no_delete",
						])
							await tx.execute("DROP TRIGGER " + trigger);
						await tx.execute(sql);
						await assert.rejects(operationalRecoveryProof(tx, halt), sql);
					} finally {
						await tx.rollback();
						tx.close();
					}
				}
			} else if (mode === "wrong" || zero) {
				await operationalRecoveryProof(db, halt);
				const defects = zero ? [
					"UPDATE positions SET quantity=3 WHERE symbol='BTC'",
					"UPDATE positions SET entry_order_id='other' WHERE symbol='BTC'",
					"UPDATE trades SET order_id='102' WHERE order_id='101'",
					"INSERT INTO quant_exchange_fills SELECT environment,contract,'extra',position_uid,'102',payload,timestamp,risk_profile,type,pnl FROM quant_exchange_fills WHERE order_id='101'",
				] : [
					"UPDATE trades SET position_uid='healthy' WHERE order_id='102'",
					"UPDATE trades SET quantity=88 WHERE order_id='102'",
					"UPDATE trades SET side='short' WHERE order_id='102'",
					"UPDATE quant_exchange_fills SET position_uid='healthy' WHERE order_id='102'",
					"UPDATE quant_exchange_fills SET payload=json_set(payload,'$.side','sell') WHERE order_id='102'",
					"DELETE FROM quant_exchange_fills WHERE order_id='102'",
				];
				defects.push("DELETE FROM quant_order_observations WHERE client_order_id=(SELECT client_order_id FROM quant_order_intents WHERE order_id='102')");
				for (const sql of defects) {
					const tx = await db.transaction("write");
					try {
						for (const trigger of ["quant_fills_no_update","quant_fills_no_delete","quant_order_observations_no_delete"])
							await tx.execute("DROP TRIGGER " + trigger);
						await tx.execute(sql);
						await assert.rejects(operationalRecoveryProof(tx, halt), sql);
					} finally { await tx.rollback(); tx.close(); }
				}
			} else if (mode === "429" || mode === "timeout" || stopOutage) {
				if (!stopOutage) assert.equal(outages, 1);
				const diagnostic = (
					await db.execute("SELECT value FROM system_config WHERE key='safety:native_protection_failure'")
				).rows[0];
				assert.ok(isTransientReadHalt(halt, JSON.parse(String(diagnostic.value))));
			} else {
				if (mode==="missing") assert.ok(halt.closeRequired && isNativeLegHalt(halt));
				else assert.equal(halt.closeRequired,false);
				if (mode === "write")
					assert.ok(
						(
							await db.execute(
								"SELECT 1 FROM native_protection_intents WHERE contract='BTC_USDT' AND status NOT IN ('verified','closed')",
							)
						).rows.length,
					);
			}
		}
		if (portfolio || mode === "429" || mode === "timeout" || mode === "wrong" || zero || stopOutage) {
			client.getFuturesAccount = async () => ({ total: 5000, unrealisedPnl: 0 });
			await ensureNativeProtection(db, client);
			client.placeProtectiveStop = client.cancelProtectiveStop = async () =>
				assert.fail("recovery wrote to exchange");
			await assert.rejects(recoverTransientReadHalt(db, client, Date.now() + 120000), /缺少原生止损挂单/);
			assert.ok(await getAccountHalt(db));
			client.getPendingOrderRisk = async () =>
				positions.map(({ contract }: any) => ({ contract, id: "stop-1", kind: "conditional", reduceOnly: true }));
			const retry = () => recoverTransientReadHalt(db, client, Date.now() + 120000);
			const halt = await getAccountHalt(db);
			if (portfolio && zero) {
				const verified=await portfolioState();
				const receipt=JSON.parse(String(verified.actions[0].receipt));
				assert.equal(verified.actions[0].status,"rejected");
				assert.equal(verified.cycles[0].status,"failed");
				assert.equal(receipt.quantity,0);
				assert.equal(receipt.orderId,"102");
				for (const conflict of [{state:"filled"},{state:"partially_filled"},{filled:1},{quantity:1},
					{quantity:undefined},{reasonCode:undefined},{intentId:id},{orderId:"101"},{stopPrice:undefined},
					{protectionCheckedAt:undefined},{protectionCheckedAt:0},{fee:0.1}]) {
					await db.execute({sql:"UPDATE ai_portfolio_actions SET receipt=?",args:[JSON.stringify({...receipt,...conflict})]});
					const before=await portfolioState();
					await assert.rejects(retry(),/零成交保护复核回执/);
					reopen();
					assert.deepEqual(await portfolioState(),before);
					assert.deepEqual(before.halt,halt);
					assert.deepEqual(before.audit,[]);
				}
				await db.execute({sql:"UPDATE ai_portfolio_actions SET receipt=?",args:[JSON.stringify(receipt)]});
			}
			await db.execute({sql:"INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('quant:execution_environment',?,datetime('now'))",
				args:[JSON.stringify({...env,id:env.id+"-other",account:"other"})]});
			assert.equal(await retry().catch(() => false),false);
			await db.execute({sql:"UPDATE system_config SET value=? WHERE key='quant:execution_environment'",args:[JSON.stringify(env)]});
			if (zero) {
				fills.push(added);
				await assert.rejects(retry(),/逐笔成交冲突/);
				fills.pop();
				positions[0].size="3";
				await assert.rejects(retry(),/数量/);
				positions[0].size="2";
			}
			if (mode === "wrong") {
				await db.execute("UPDATE trades SET position_uid='healthy',side='short',quantity=88 WHERE order_id='102'");
				await assert.rejects(retry(),/入账数量/);
				await db.execute({sql:"UPDATE trades SET position_uid=?,side='long',quantity=1 WHERE order_id='102'",args:[position.position_uid]});
			}
			assert.deepEqual(await getAccountHalt(db),halt);
			const beforeReset=portfolio ? await portfolioState() : undefined;
			assert.equal(await recoverTransientReadHalt(db, client, Date.now() + 120000), true);
			reopen();
			assert.equal(await getAccountHalt(db), null);
			if (beforeReset) {
				const settled=await portfolioState();
				assert.deepEqual(settled.ledger,beforeReset.ledger);
				assert.equal(settled.actions[0].status,zero?"rejected":"settled");
				assert.equal(settled.cycles[0].status,zero?"failed":"reviewed");
				assert.equal(JSON.parse(String(settled.actions[0].receipt)).quantity,zero?0:1);
				assert.equal(settled.audit.length,1);
				assert.deepEqual(JSON.parse(String(settled.audit[0].value)).previousHalt,halt);
				assert.equal(await retry(),false);
				await reconcilePendingPortfolioExits(db,client);
				reopen();
				assert.deepEqual(await portfolioState(),settled);
			}
		}
		assert.equal(submits, 2);
		assert.equal(await count(), zero ? 1 : 2);
	} finally {
		db.close();
	}
}
await exercise("wrong", true);
await exercise("zero", true);
await exercise("portfolioZero", true);
for (const mode of ["429", "timeout", "missing", "write", "portfolio", "other429", "own429"] as const)
	for (const restart of [false, true]) await exercise(mode, restart);
console.log("PASS addition read halts, owned reduction, unknown write and portfolio recovery across two restarts");
