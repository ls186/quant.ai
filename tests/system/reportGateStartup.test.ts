import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const enabled = 'DATA_RETENTION_ENABLED';
const gate = 'DATA_RETENTION_GATE_DAYS';
const table = 'DATA_RETENTION_TABLE_DAYS';
const mode = process.argv[2];
const loader = ['--import', import.meta.resolve('tsx')];
if (!mode) {
  const dir = mkdtempSync(join(tmpdir(), 'retention-startup-'));
  try {
    for (const stage of [
      'empty-enabled',
      'empty-gate',
      'legacy',
      'default',
      'reload',
      'rollback',
      'optional',
      'higher',
      'sources',
      'paths',
    ]) {
      execFileSync(
        process.execPath,
        [
          '--import',
          new URL('./helpers/safetyPreload.mjs', import.meta.url).href,
          ...loader,
          fileURLToPath(import.meta.url),
          stage,
        ],
        { cwd: dir, stdio: 'inherit', env: { ...process.env, RETENTION_STARTUP_FIXTURE: dir } },
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
} else {
  assert.equal(process.cwd(), process.env.RETENTION_STARTUP_FIXTURE);
  for (const key of Object.keys(process.env)) if (key.startsWith('DATA_RETENTION_')) delete process.env[key];
  process.env.DATABASE_URL = 'file:' + (mode === 'rollback' ? 'reload' : mode) + '.db';
  process.env.SCANNER_GATE_EVENT_RETENTION_ROWS = '20000';
  const { createClient } = await import('../../src/database/runtimeClient');
  const { prepareRetentionIndexes, readRetentionConfig, getReportGateRetentionStats } = await import(
    '../../src/database/dataRetention'
  );
  const db = createClient({ url: process.env.DATABASE_URL });
  const set = async (key: string, value: string) =>
    db.execute({ sql: 'INSERT OR REPLACE INTO system_config VALUES(?,?,?)', args: [key, value, 'fixture'] });
  const count = async () =>
    Number((await db.execute('SELECT count(*) FROM scanner_report_gates')).rows[0][0]);
  async function checkFixture() {
    if (mode !== 'rollback') {
      await db.executeMultiple(`
        CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT);
        CREATE TABLE scanner_report_gates(id INTEGER PRIMARY KEY,created_at TEXT,gate_id TEXT DEFAULT 'g',
          action TEXT DEFAULT 'block',reason_code TEXT DEFAULT 'r',signal_id TEXT,metadata_json TEXT,symbol TEXT);
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<400)
          INSERT INTO scanner_report_gates(id,created_at) SELECT i,'2000-01-01' FROM seq;`);
      await prepareRetentionIndexes(db);
    }
    if (mode === 'empty-enabled') process.env[enabled] = '';
    if (mode === 'empty-gate') process.env[gate] = '';
    if (mode === 'legacy') {
      process.env[enabled] = 'false';
      await set('runtime:' + enabled, '');
    }
    if (mode === 'reload') {
      process.env[enabled] = 'true';
      await set('runtime:' + enabled, 'false');
    }
    if (mode === 'rollback') process.env[enabled] = 'true';
    // Capture the original environment before startup replaces values with database overrides.
    // The network guard normally substitutes a new empty database. Restore only this fixture.
    const cliEnv = { ...process.env };
    const preload = `const url=process.env.DATABASE_URL;
      await import(${JSON.stringify(new URL('./helpers/safetyPreload.mjs', import.meta.url).href)});
      process.env.DATABASE_URL=url;`;
    function cli(status: number, ...flags: string[]) {
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'data:text/javascript,' + encodeURIComponent(preload),
          ...loader,
          fileURLToPath(new URL('../../scripts/cleanup-process-data.ts', import.meta.url)),
          ...flags,
        ],
        { encoding: 'utf8', env: cliEnv },
      );
      const output = result.stdout + result.stderr;
      assert.equal(result.status, status, output);
      return output;
    }
    if (mode === 'paths') {
      const { createClient: openFixture } = await import('@libsql/client');
      const filename = join(process.cwd(), 'normal space', 'test.db');
      const literal = join(process.cwd(), 'normal%20space', 'test.db');
      const absolute = pathToFileURL(filename).href;
      const relative = 'file:normal%20space/test.db';
      const drive = 'file:' + filename.replaceAll('\\', '/').replaceAll(' ', '%20');
      mkdirSync('normal space');
      await db.execute("VACUUM INTO 'normal space/test.db'");
      const normal = openFixture({ url: 'file:normal space/test.db' });
      const reportIds = async (client: typeof db) =>
        (await client.execute('SELECT id FROM scanner_report_gates ORDER BY id')).rows.map((row) => row.id);
      const version = async (client: typeof db) => (await client.execute('PRAGMA data_version')).rows[0][0];
      try {
        await normal.execute('DELETE FROM scanner_report_gates');
        for (const url of [relative, absolute, drive]) {
          cliEnv.DATABASE_URL = url;
          await normal.execute("INSERT INTO scanner_report_gates(id,created_at) VALUES(101,'2000-01-01')");
          const before = await version(normal);
          assert.match(cli(0), /"matchedCount":1/);
          assert.equal(await version(normal), before);
          assert.equal(existsSync('normal%20space'), false);
          cli(0, '--execute');
          assert.deepEqual(await reportIds(normal), []);
          assert.equal(existsSync('normal%20space'), false);
        }
        await normal.execute("INSERT INTO scanner_report_gates(id,created_at) VALUES(101,'2000-01-01')");
        // Double decoding would silently select the existing normal-space database.
        for (const url of ['file:normal%2520space/test.db', pathToFileURL(literal).href]) {
          cliEnv.DATABASE_URL = url;
          for (const flags of [[], ['--execute']]) {
            assert.match(cli(1, ...flags), /existing database file/);
            assert.equal(existsSync('normal%20space'), false);
            assert.deepEqual(await reportIds(normal), [101]);
          }
        }
        mkdirSync('normal%20space');
        await db.execute("VACUUM INTO 'normal%20space/test.db'");
        const encoded = openFixture({ url: 'file:normal%2520space/test.db' });
        try {
          await encoded.execute('DELETE FROM scanner_report_gates WHERE id<>202');
          for (const url of ['file:normal%2520space/test.db', pathToFileURL(literal).href]) {
            cliEnv.DATABASE_URL = url;
            const before = await version(encoded);
            assert.match(cli(0), /"matchedCount":1/);
            assert.equal(await version(encoded), before);
            cli(0, '--execute');
            assert.deepEqual(await reportIds(encoded), []);
            assert.deepEqual(await reportIds(normal), [101]);
            await encoded.execute("INSERT INTO scanner_report_gates(id,created_at) VALUES(202,'2000-01-01')");
          }
          cliEnv.DATABASE_URL = relative;
          cli(0, '--execute');
          assert.deepEqual(await reportIds(normal), []);
          assert.deepEqual(await reportIds(encoded), [202]);
          assert.equal(existsSync('normal%2520space'), false);
          assert.equal(await count(), 400);
        } finally {
          encoded.close();
        }
      } finally {
        normal.close();
      }
      console.log('PASS relative, native absolute, full URI, literal percent and missing database paths');
      return;
    }
    if (mode === 'sources') {
      const version = async () => (await db.execute('PRAGMA data_version')).rows[0][0];
      const { initializeAdvancedSettings } = await import('../../src/services/advancedSettingsService');
      const fixture = cliEnv.DATABASE_URL;
      cliEnv.DATABASE_URL = 'file:absent/nested.db';
      for (const flags of [[], ['--execute']]) {
        assert.match(cli(1, ...flags), /existing database file/);
        assert.equal(existsSync('absent'), false);
      }
      cliEnv.DATABASE_URL = fixture;
      await db.executeMultiple(`
        CREATE TABLE trading_signals(id INTEGER PRIMARY KEY,timestamp TEXT);
        INSERT INTO trading_signals VALUES(1,'2000-01-01');
        CREATE TABLE scanner_bridge_orders(signal_id TEXT PRIMARY KEY);
        INSERT INTO scanner_bridge_orders VALUES('protected');
        UPDATE scanner_report_gates SET signal_id='protected' WHERE id=1;
        DROP TABLE system_config;`);
      await prepareRetentionIndexes(db);
      const cases = [
        [
          "CREATE TABLE SYSTEM_CONFIG(key TEXT,value TEXT); INSERT INTO SYSTEM_CONFIG VALUES('startup:DATA_RETENTION_ENABLED','false')",
          0,
        ],
        ["CREATE VIEW system_config AS SELECT 'startup:DATA_RETENTION_ENABLED' AS key,'false' AS value", 0],
        [
          "CREATE TABLE system_config(key TEXT,value TEXT); INSERT INTO system_config VALUES('STARTUP:DATA_RETENTION_ENABLED','false')",
          0,
        ],
        [
          "CREATE TABLE System_Config(KEY TEXT,VALUE TEXT); INSERT INTO system_config VALUES('RuNtImE:DATA_RETENTION_ENABLED','false')",
          0,
        ],
        [
          "CREATE TABLE system_config(key TEXT,value TEXT); INSERT INTO system_config VALUES('runtime:DATA_RETENTION_ENABLED','true'),('StArTuP:DATA_RETENTION_ENABLED','false')",
          0,
        ],
        [
          "CREATE TABLE system_config(key TEXT,value TEXT); INSERT INTO system_config VALUES('startup:DATA_RETENTION_ENABLED','false'),('STARTUP:DATA_RETENTION_ENABLED','true')",
          1,
        ],
        [
          "CREATE VIEW system_config AS SELECT 'runtime:DATA_RETENTION_ENABLED' AS key,'false' AS value UNION ALL SELECT 'RUNTIME:DATA_RETENTION_ENABLED','true'",
          1,
        ],
        ['CREATE VIEW system_config AS SELECT key,value FROM missing_config', 1],
        [
          "CREATE TABLE system_config(key BLOB,value TEXT); INSERT INTO system_config VALUES(CAST('startup:DATA_RETENTION_ENABLED' AS BLOB),'false')",
          1,
        ],
        [
          "CREATE TABLE system_config(key TEXT,value TEXT); INSERT INTO system_config VALUES('runtime:DATA_RETENTION_ENABLED',NULL)",
          1,
        ],
      ] as const;
      for (const [sql, status] of cases) {
        await db.executeMultiple(sql);
        const before = await version();
        cli(status);
        assert.equal(await version(), before, sql);
        cli(status, '--execute');
        assert.equal(await version(), before, sql);
        if (status) await assert.rejects(initializeAdvancedSettings(db));
        else {
          process.env[enabled] = 'true';
          await initializeAdvancedSettings(db);
          assert.equal(readRetentionConfig().enabled, false, sql);
        }
        await db.execute(
          sql.startsWith('CREATE VIEW') ? 'DROP VIEW system_config' : 'DROP TABLE system_config',
        );
      }
      // No source at all is a legitimate default. A valid startup override also beats runtime.
      for (const override of [false, true]) {
        if (override)
          await db.executeMultiple(`CREATE TABLE system_config(key TEXT,value TEXT);
          INSERT INTO system_config VALUES('RuNtImE:DATA_RETENTION_ENABLED','false'),('STARTUP:DATA_RETENTION_ENABLED','true');
          INSERT INTO scanner_report_gates(id,created_at) VALUES(2,'2000-01-01');`);
        const before = await version();
        cli(0);
        assert.equal(await version(), before);
        cli(0, '--execute');
        assert.deepEqual(
          (await db.execute('SELECT id FROM scanner_report_gates')).rows.map((r) => r.id),
          [1],
        );
      }
      console.log('PASS sources, duplicate rejection, whole-database write checks and missing paths');
      return;
    }
    const parity = mode === 'optional' || mode === 'higher';
    const ids = async () =>
      (await db.execute('SELECT id FROM scanner_report_gates ORDER BY id')).rows.map((r) => Number(r.id));
    const seed = () =>
      db.executeMultiple(`DELETE FROM scanner_report_gates;
      INSERT INTO scanner_report_gates(id,created_at,signal_id) VALUES
        (1,'2000-01-01','protected'),(2,'2000-01-01',NULL),(3,datetime('now','-7 days','-30 minutes'),NULL);`);
    if (parity) {
      await db.executeMultiple(
        "CREATE TABLE scanner_bridge_orders(signal_id TEXT PRIMARY KEY); INSERT INTO scanner_bridge_orders VALUES('protected');",
      );
      await prepareRetentionIndexes(db);
      if (mode === 'optional') cliEnv[table] = process.env[table] = '';
      else {
        cliEnv[enabled] = process.env[enabled] = '';
        await set('runtime:' + enabled, 'true');
        await set('startup:' + enabled, 'true');
      }
      await seed();
      const version = async () => (await db.execute('PRAGMA data_version')).rows[0][0];
      const before = await version();
      assert.match(cli(0), /"matchedCount":1/);
      assert.equal(await version(), before, 'preview must not commit writes');
      assert.deepEqual(await ids(), [1, 2, 3]);
      if (mode === 'optional') {
        // With valid environment defaults, a failed settings query must never fall back to deletion.
        assert.match(cli(1, '--prepare-indexes', '--execute'), /Usage:/);
        await db.execute('ALTER TABLE system_config RENAME COLUMN value TO unreadable');
        assert.match(cli(1, '--execute'), /no such column: value/);
        await db.execute('ALTER TABLE system_config RENAME COLUMN unreadable TO value');
        assert.deepEqual(await ids(), [1, 2, 3]);
      }
      cli(0, '--execute');
      assert.deepEqual(await ids(), [1, 3]);
      await seed();
    }
    // The same startup barrier as src/index.ts, without importing the server.
    await import('../../src/config/loadStartupSettings');
    const { createDataRetentionScheduler } = await import('../../src/scheduler/dataRetentionScheduler');
    const { recordScannerGateEvent } = await import('../../src/scanner/utils/gateEvents');
    const {
      initializeAdvancedSettings,
      readAdvancedSettings,
      saveAdvancedSettings,
      reloadAdvancedSettings,
      publishPersistedOverrides,
    } = await import('../../src/services/advancedSettingsService');
    const warnings: string[] = [];
    const scheduler = createDataRetentionScheduler(db, {
      logger: {
        info() {},
        warn(s) {
          warnings.push(s);
        },
      },
    });
    const real = Date.now;
    let clock = real();
    function assertFailedPass(expectedTime?: number) {
      const result = getReportGateRetentionStats();
      assert.ok(result?.failed);
      assert.equal(result.backlogRows, null);
      assert.equal(result.eligibleRows, null);
      assert.equal(result.lastFailureAt, result.updatedAt);
      if (expectedTime !== undefined) assert.equal(result.updatedAt, expectedTime);
    }
    async function both(deleted: number, invalid = false) {
      const before = await count();
      warnings.length = 0;
      await scheduler.runOnce();
      assert.equal(await count(), before - deleted, 'scheduled');
      if (invalid) {
        assertFailedPass();
        assert.ok(
          warnings.some((s) => s.includes('DATA_RETENTION_')),
          warnings.join('\n'),
        );
      }
      if (parity) {
        assert.deepEqual(await ids(), [1, 3]);
        await seed();
      }
      clock += 301000;
      Date.now = () => clock;
      try {
        await recordScannerGateEvent({
          stage: 'aggregator',
          gateId: 'grade',
          action: 'block',
          reasonCode: 'low',
          symbol: 'TEST',
        });
      } finally {
        Date.now = real;
      }
      if (parity) assert.deepEqual(await ids(), [1, 3]);
      else assert.equal(await count(), before - 2 * deleted, 'write path');
      if (invalid) assertFailedPass(clock);
    }
    if (mode === 'empty-enabled' || mode === 'empty-gate' || mode === 'legacy') {
      assert.throws(() => readRetentionConfig(), /Invalid DATA_RETENTION_/);
      await both(0, true);
      assert.match(
        cli(1, '--execute'),
        mode === 'empty-gate' ? /Invalid DATA_RETENTION_GATE_DAYS/ : /Invalid DATA_RETENTION_ENABLED/,
      );
      assert.equal(await count(), 400);
    } else if (parity) {
      await both(1);
    } else if (mode === 'default') {
      assert.equal(readRetentionConfig().reportGateDays, 8);
      assert.equal(readRetentionConfig().gateDays, 14);
      await both(125);
    } else if (mode === 'rollback') {
      assert.equal(readRetentionConfig().enabled, false);
      cli(0, '--execute');
      assert.equal(await count(), 150);
      await both(0);
    } else {
      assert.equal(readRetentionConfig().enabled, false);
      await both(0);
      const revision = async () => (await readAdvancedSettings(db)).revision;
      for (const [key, value] of [
        [enabled, ''],
        [enabled, '  '],
        [gate, ''],
        [gate, '1e1'],
        [gate, '-1'],
      ]) {
        const current = await revision();
        await assert.rejects(saveAdvancedSettings(db, { updates: { [key]: value }, revision: current }));
        assert.equal(await revision(), current);
      }
      await set('startup:' + enabled, '');
      await assert.rejects(reloadAdvancedSettings(db, await revision(), 'retention'));
      await assert.rejects(initializeAdvancedSettings(db));
      assert.equal(process.env[enabled], 'false');
      await both(0);
      await db.execute("DELETE FROM system_config WHERE key LIKE 'startup:%'");
      await assert.rejects(
        initializeAdvancedSettings({
          ...db,
          execute: async () => {
            throw Error('read fault');
          },
        }),
        /read fault/,
      );
      await both(0);
      for (const [key, value] of [
        [enabled, '  '],
        [gate, 'bad'],
        [gate, '\t'],
        ['DATA_RETENTION_BATCH_SIZE', ''],
      ]) {
        await publishPersistedOverrides({ [enabled]: 'true', [key]: value });
        await both(0, true);
        delete process.env[key];
      }
      process.env[gate] = '0';
      await set('runtime:' + gate, '');
      await initializeAdvancedSettings(db);
      await both(0, true);
      await set('runtime:' + gate, '0');
      await set('runtime:' + enabled, 'true');
      await initializeAdvancedSettings(db);
      assert.equal(readRetentionConfig().enabled, true);
      assert.equal(readRetentionConfig().gateDays, 0);
      await both(0);
      await set('startup:' + enabled, 'false');
      await initializeAdvancedSettings(db);
      await both(0);
      const apply = async (updates: Record<string, string>) => {
        const saved = await saveAdvancedSettings(db, { updates, revision: await revision() });
        await reloadAdvancedSettings(db, saved.revision, 'retention');
      };
      await apply({ [enabled]: 'true', [gate]: '0' });
      assert.equal(readRetentionConfig().gateDays, 0);
      await both(0);
      await apply({ [gate]: '8', [table]: '{"scanner_report_gates":0}' });
      await both(0);
      await apply({ [table]: '' });
      assert.equal(process.env[table], undefined);
      await both(125);
      await apply({ [enabled]: 'false' });
      await set('runtime:' + enabled, 'false');
      await both(0);
    }
    console.log('PASS', mode, await count());
  }
  try {
    await checkFixture();
  } finally {
    db.close();
  }
}
