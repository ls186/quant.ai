import "./offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";

const [, , url, key, raw] = process.argv;
process.env.DATABASE_URL = url;
const { verifiedNativeStopPrice } = await import("../../../src/services/nativeProtection");
const { suspendStopBuffer } = await import("../../../src/services/nativeStopRevision");
const db = createClient({ url });
const leg = JSON.parse(raw);
assert.equal((await db.execute({ sql: "SELECT key FROM system_config WHERE key=?", args: [key] })).rows.length, 1);
assert.equal(await verifiedNativeStopPrice(db, key, leg), undefined, "a restart has no recent local inspection");
await suspendStopBuffer(db, leg.environment, leg.symbol + "_USDT");
db.close();
process.exit(0);
