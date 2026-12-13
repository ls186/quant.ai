import "dotenv/config";
import { acquireRuntimeInstanceGuard } from "./runtimeInstanceGuard";
import { ensureRuntimeDatabaseFilesSync, getPrimaryDatabaseUrl, getTradingMemoryDatabaseUrl } from "./fileDatabase";
import { ensureDatabaseWal } from "./wal";

// Must run before business imports construct clients or start storage tasks.
await acquireRuntimeInstanceGuard(getPrimaryDatabaseUrl());
ensureRuntimeDatabaseFilesSync();
await ensureDatabaseWal(getPrimaryDatabaseUrl());
await ensureDatabaseWal(getTradingMemoryDatabaseUrl());
