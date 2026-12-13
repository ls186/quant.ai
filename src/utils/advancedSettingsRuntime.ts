/** Loaded services register lifecycle updates without importing/starting inactive services. */
type Prepare = (updates: Record<string, string>) => (() => void) | Promise<() => void>;
const handlers = new Map<string, Prepare>();
export function registerAdvancedReload(name: string, prepare: Prepare) {
  handlers.set(name, prepare);
}
export async function prepareAdvancedReload(updates: Record<string, string>) {
  const commits: Array<() => void> = [];
  for (const prepare of handlers.values()) commits.push(await prepare(updates));
  return () => { for (const commit of commits) commit(); };
}
