import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { freezeForwardExperiment, verifyForwardExperiment, type ForwardExperimentInput, type ForwardExperimentProtocol } from './forwardExperimentProtocol';

function slotPath(root: string, id: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) throw new Error('invalid_experiment_registry_id');
  // Case-fold identity on all platforms; hash avoids Windows reserved filenames and path traversal.
  return join(resolve(root), `id-${createHash('sha256').update(id.toLowerCase()).digest('hex')}`);
}
function writeExclusive(path: string, value: unknown) {
  const fd = openSync(path, 'wx');
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', 'utf8'); fsyncSync(fd); }
  finally { closeSync(fd); }
}

/** One canonical registry per research project. Failed or interrupted slots are never silently reused. */
export function registerForwardExperiment(input: ForwardExperimentInput, registryRoot: string) {
  freezeForwardExperiment(input); // Reject malformed/late inputs before reserving an identity.
  const root = resolve(registryRoot), slot = slotPath(root, input.id);
  mkdirSync(root, { recursive: true });
  try { mkdirSync(slot); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('experiment_id_already_reserved');
    throw error;
  }
  // From here failures intentionally leave the slot for inspection; there is no delete/retry takeover.
  const protocol = freezeForwardExperiment(input);
  const protocolPath = join(slot, 'protocol.json'), receiptPath = join(slot, 'registration.json');
  writeExclusive(protocolPath, protocol);
  const committedAt = Date.now();
  if (committedAt < protocol.registeredAt || committedAt >= protocol.holdout.from) throw new Error('registration_clock_or_deadline_changed');
  writeExclusive(receiptPath, { version: 1, id: protocol.id, protocolHash: protocol.hash, committedAt });
  return { protocol, protocolPath, receiptPath };
}

export function readRegisteredForwardExperiment(registryRoot: string, id: string) {
  const slot = slotPath(registryRoot, id), protocolPath = join(slot, 'protocol.json'), receiptPath = join(slot, 'registration.json');
  let protocol: ForwardExperimentProtocol, receipt: Record<string, unknown>;
  try {
    if (!lstatSync(slot).isDirectory() || lstatSync(slot).isSymbolicLink()
      || !lstatSync(protocolPath).isFile() || lstatSync(protocolPath).isSymbolicLink()
      || !lstatSync(receiptPath).isFile() || lstatSync(receiptPath).isSymbolicLink()) throw new Error('invalid_registry_files');
    protocol = JSON.parse(readFileSync(protocolPath, 'utf8'));
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('invalid_registry_receipt');
  } catch { throw new Error('experiment_registration_missing_or_incomplete'); }
  verifyForwardExperiment(protocol);
  if (protocol.id.toLowerCase() !== id.toLowerCase() || receipt.version !== 1 || receipt.id !== protocol.id
    || receipt.protocolHash !== protocol.hash || !Number.isSafeInteger(receipt.committedAt)
    || Number(receipt.committedAt) < protocol.registeredAt || Number(receipt.committedAt) >= protocol.holdout.from) {
    throw new Error('experiment_registration_receipt_mismatch');
  }
  return { protocol, protocolPath, receiptPath, committedAt: Number(receipt.committedAt),
    uniquenessScope: 'same_registry_directory_case_insensitive_id', trustedTimestamp: false };
}
