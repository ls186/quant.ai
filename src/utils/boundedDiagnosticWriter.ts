import {appendFile, mkdir, rename, stat, unlink} from 'node:fs/promises';
import {dirname} from 'node:path';

/** Best-effort diagnostics only. No caller waits for disk; memory and retained disk are bounded. */
export function createDiagnosticWriter(path: string, options: {capacity?: number; maxBytes?: number; backups?: number;
  onError?: (error: unknown) => void} = {}) {
  const capacity = options.capacity ?? 512, maxBytes = options.maxBytes ?? 8 * 1024 * 1024, backups = options.backups ?? 4;
  let pending = 0, dropped = 0, failed = 0, size: number | undefined;
  let tail = Promise.resolve();
  const ignoreMissing = (error: unknown) => {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;};
  async function write(line: string) {
    if (size === undefined) {
      await mkdir(dirname(path), {recursive: true});
      size = await stat(path).then(s => s.size).catch(error => {ignoreMissing(error); return 0;});
    }
    const bytes = Buffer.byteLength(line);
    if (size + bytes > maxBytes) {
      await unlink(`${path}.${backups}`).catch(ignoreMissing);
      for (let i = backups - 1; i >= 1; i--) await rename(`${path}.${i}`, `${path}.${i + 1}`).catch(ignoreMissing);
      await rename(path, `${path}.1`).catch(ignoreMissing);
      size = 0;
    }
    await appendFile(path, line, {encoding: 'utf8', mode: 0o600});
    size += bytes;
  }
  return {
    enqueue(value: unknown) {
      try {
        const line = JSON.stringify(value) + '\n';
        // Bound individual payloads as well as queue length.
        if (pending >= capacity || Buffer.byteLength(line) > Math.min(maxBytes, 64 * 1024)) {dropped++; return false;}
        pending++;
        tail = tail.then(() => write(line)).catch(error => {
          failed++; size = undefined;
          try {options.onError?.(error);} catch { /* Never change trading behavior. */ }
        }).finally(() => {pending--;});
        return true;
      } catch {failed++; return false;}
    },
    stats: () => ({pending, dropped, failed, capacity, path}),
    flush: async () => {await tail;},
  };
}
