import "dotenv/config";
import { acquireRuntimeInstanceGuard } from "./runtimeInstanceGuard";
import { ensureRuntimeDatabaseFilesSync, getPrimaryDatabaseUrl, getTradingMemoryDatabaseUrl } from "./fileDatabase";
import { configuredInitialBalance, seedConfiguredAccountHistory } from "./accountHistorySeed";
import { createClient } from "./runtimeClient";
import { ensureDatabaseWal } from "./wal";

// Must run before business imports construct clients or start storage tasks.
const primaryUrl = getPrimaryDatabaseUrl();
await acquireRuntimeInstanceGuard(primaryUrl);
ensureRuntimeDatabaseFilesSync();
await ensureDatabaseWal(primaryUrl);
await ensureDatabaseWal(getTradingMemoryDatabaseUrl());

// loadStartupSettings may create system_config before the server runs db:init.
const primary = createClient({url:primaryUrl});
try { await seedConfiguredAccountHistory(primary, configuredInitialBalance(), "startup"); }
finally { primary.close(); }
