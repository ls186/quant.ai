// Preload before isolated trading tests; all credentials are fake and external I/O is denied.
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const deny = () => { throw new Error('Offline trading regression forbids network'); };
globalThis.fetch = async () => deny();
http.request = http.get = https.request = https.get = deny;
syncBuiltinESMExports();
Object.assign(process.env, {
  // Static application imports may create clients before a test configures its own database.
  DATABASE_URL: `file:${join(mkdtempSync(join(tmpdir(), 'offline-trading-import-')), 'test.db').replaceAll('\\', '/')}`,
  BINANCE_API_KEY: 'offline-fixture', BINANCE_API_SECRET: 'offline-fixture',
  OKX_API_KEY: 'offline-fixture', OKX_API_SECRET: 'offline-fixture', OKX_API_PASSPHRASE: 'offline-fixture',
  TELEGRAM_ENABLED: 'false',
  EXECUTION_SNAPSHOT_CAPTURE: 'false',
});
