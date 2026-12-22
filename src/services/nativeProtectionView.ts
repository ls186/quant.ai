// Read only the active pointer. Pending replacements and retired IDs are never proof of protection.
export function nativeProtectionView(key: string, raw: unknown, environment: string) {
  try {
    const state = JSON.parse(String(raw));
    if (!state || state.environment !== environment || !environment ||
        !["long", "short"].includes(state.side) || typeof state.contract !== "string" || !state.contract ||
        typeof state.id !== "string" || !state.id.trim() || state.cleanupPending ||
        state.retiredIds?.includes(state.id) || !Number.isFinite(Number(state.price)) || !(Number(state.price) > 0)) return null;
    const suffix = state.contract + ":" + state.side;
    if (key !== "safety:native_stop:" + suffix && key !== "safety:native_tp:" + suffix) return null;
    return { id: String(state.id), price: Number(state.price), contract: String(state.contract), side: String(state.side) };
  } catch {
    return null;
  }
}
