/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 * 
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import "dotenv/config";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createClient } from "./runtimeClient";
import { initDatabase } from "./init";
import { getPrimaryDatabaseUrl } from "./fileDatabase";
import { bindRuntimeOwner, executionIdentity } from "../quant/environment";
import { createExchangeClient } from "../services/exchangeClient";
import { recordAccountAssets } from "../scheduler/accountRecorder";
import { reconcileLocalPositionsWithExchange } from "../utils/tradeReconciliation";

/** Append a verified observation and reconcile positions without resetting history or halts. */
export async function syncFromExchange(gateOnly = false) {
  const env = executionIdentity();
  if (gateOnly && env.exchange !== "gate") throw new Error("Gate sync requires EXCHANGE=gate");
  await initDatabase({ exitOnError: false });
  const db = createClient({ url: getPrimaryDatabaseUrl() });
  try {
    await bindRuntimeOwner(db, env.id);
    const exchangeClient = createExchangeClient();
    const account = await exchangeClient.getFuturesAccount();
    const exchangePositions = await exchangeClient.getPositions();
    await bindRuntimeOwner(db, env.id);
    if (!await recordAccountAssets(false, account, db)) throw new Error("账户快照未通过验证，同步停止");
    await bindRuntimeOwner(db, env.id);
    return await reconcileLocalPositionsWithExchange({ dbClient: db, exchangeClient, exchangePositions });
  } finally {
    db.close();
  }
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  syncFromExchange().catch(error => { console.error(error.message); process.exitCode = 1; });
}
