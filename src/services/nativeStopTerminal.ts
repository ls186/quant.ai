import type { Client } from "@libsql/client";

// A cancellation can precede the POST response. Never depend on an already bound pointer.
export function terminalKey(environment: string, contract: string, side: string, id?: string) {
  const prefix = "safety:stop_terminal:" + environment + ":" + contract + ":" + side;
  return id === undefined ? prefix : prefix + ":" + id;
}

export function terminalKeys(environment: string, contract: string, side: string, id: string) {
  return [terminalKey(environment, contract, side, id), terminalKey(environment, contract, "unknown", id),
    terminalKey(environment, contract, side)]; // pre-upgrade single-ID marker
}

// Keep a synchronous fence through outstanding reads. Failed writes remain fenced locally.
const pending = new Set<string>();
const readers = new Set<{ keys: string[]; invalidated: boolean }>();
export function markTerminal(key: string) {
  pending.add(key);
  for (const reader of readers) if (reader.keys.includes(key)) reader.invalidated = true;
}
export function terminalPending(keys: string[]) { return keys.some(key => pending.has(key)); }

export async function readUnlessTerminal<T>(keys: string[], read: () => Promise<T>) {
  if (terminalPending(keys)) return undefined;
  const reader = { keys, invalidated: false };
  readers.add(reader);
  try {
    const result = await read();
    return reader.invalidated ? undefined : result;
  } finally { readers.delete(reader); }
}

export async function persistTerminal(db: Client, key: string, id: string) {
  markTerminal(key);
  await db.execute({
    sql: "INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
    args: [key, id, new Date().toISOString()],
  });
  pending.delete(key);
}

export async function stopIsTerminal(db: Pick<Client, "execute">, environment: string, contract: string, side: string, id: string) {
  const keys = terminalKeys(environment, contract, side, id);
  const rows = await readUnlessTerminal(keys, () => db.execute({ sql: "SELECT 1 FROM system_config WHERE key IN (?,?,?) AND value=? LIMIT 1",
    args: [...keys, id] }));
  return !rows || rows.rows.length > 0;
}
