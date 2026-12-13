import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';

let destination: string | undefined;
/** Called only by the dev entry before importing application loggers. No env/config mutation. */
export function enableDevLogDestination() {
  const directory = resolve('logs/dev');
  mkdirSync(directory, {recursive: true});
  destination = resolve(directory, `dev-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.jsonl`);
  return destination;
}
export function devLogDestination() {return destination;}
