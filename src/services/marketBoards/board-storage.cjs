// The file driver can perform synchronous SQLite work. Only this worker touches the board file.
const { parentPort, workerData } = require('node:worker_threads');
const { existsSync, mkdirSync, realpathSync, statSync } = require('node:fs');
const { resolve } = require('node:path');
const { createClient } = require('@libsql/client');

async function openDatabase() {
  const { directory, protectedFiles } = workerData;
  mkdirSync(directory, { recursive: true });
  const file = resolve(realpathSync(directory), 'market-boards.db');
  const target = existsSync(file) ? statSync(file) : null;
  for (const source of protectedFiles) {
    const existing = target && existsSync(source) ? statSync(source) : null;
    if (source.toLowerCase() === file.toLowerCase() ||
        (existing && target.dev === existing.dev && target.ino === existing.ino)) {
      throw new Error('board_storage_file_conflict');
    }
  }
  const db = createClient({ url: `file:${file}` });
  try {
    await db.executeMultiple('PRAGMA busy_timeout=50; PRAGMA journal_mode=WAL;');
    const mode = await db.execute('PRAGMA journal_mode');
    if (mode.rows[0]?.journal_mode !== 'wal') throw new Error('board_storage_wal_required');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function start() {
  let db = await openDatabase();
  const constraint = error => String(error?.code).startsWith('SQLITE_CONSTRAINT');

  // A native BUSY can leave a pending statement on the idle handle. Discard it
  // before accepting another group. Opening again also rechecks the file identity.
  function discard() {
    const previous = db;
    db = null;
    previous?.close();
  }

  // The local batch commits in FIFO order or rolls back. A bad row should not
  // discard its neighbours. Never retry an ambiguous disk or commit error.
  async function executeGroup(statements) {
    db ??= await openDatabase();
    if (statements.length > 1) {
      try {
        return await db.batch(statements, 'write');
      } catch (error) {
        if (!constraint(error)) {
          discard();
          return statements.map(() => null);
        }
      }
    }
    const results = [];
    for (const stmt of statements) {
      try {
        results.push(await db.execute(stmt));
      } catch (error) {
        if (!constraint(error)) {
          discard();
          return results.concat(Array(statements.length - results.length).fill(null));
        }
        results.push(null);
      }
    }
    return results;
  }

  // A single group in flight. Do not return SQL text, parameters or native errors.
  parentPort.on('message', async statements => {
    if (statements === null) {
      discard();
      parentPort.close();
      return;
    }
    try {
      parentPort.postMessage(await executeGroup(statements));
    } catch {
      // A failed open or cleanup invalidates this worker and its pending queue.
      parentPort.postMessage(null);
    }
  });
}

start().catch(() => { throw new Error('board_storage_unavailable'); });
