import { createHash } from "node:crypto";
import type { StrategyParams } from "../strategies/types";

/** Whitelisted, immutable diagnostic evidence. No trading, runtime lookup or database imports. */
const paths = ["enableCodeLevelProtection", "allowAiOverrideProtection", "leverageMin", "leverageMax",
  ...["low", "mid", "high"].map(k => `stopLoss.${k}`),
  ...["level1", "level2", "level3"].flatMap(k => [`trailingStop.${k}.trigger`, `trailingStop.${k}.stopAt`]),
  ...["stage1", "stage2", "stage3"].flatMap(k => [`partialTakeProfit.${k}.trigger`, `partialTakeProfit.${k}.closePercent`]),
  ...["stopLoss", "trailingStop", "partialProfit", "pyramidAdd", "dynamicReduce"].map(k => `monitoringConfig.minHoldMs.${k}`),
  "monitoringConfig.cooldownMs", "monitoringConfig.stopLossPriorityBuffer",
  ...["window", "highThresholdPercent", "lowThresholdPercent", "partialProfitFactorHigh", "partialProfitFactorLow",
    "trailingStopFactorHigh", "trailingStopFactorLow", "stopLossFactorHigh", "stopLossFactorLow"].map(k => `monitoringConfig.atr.${k}`),
  ...["enabled", "decayPerHour", "maxDecay", "disableOnProfit"].map(k => `monitoringConfig.timeDecay.${k}`),
] as const;
type Value = number | boolean | null;
type Values = Record<string, Value>;
export type RiskLayer = "caller_strategy_profile" | "global_runtime_override" | "dynamic_position_config" | "runtime_min_hold" | "symbol_and_ALL_override";
export interface RiskLayerObservation { layer: RiskLayer; values: Values; state: "resolved" | "fallback_after_error" }
export interface RiskResolutionEvidence {
  protocol: 1; resolvedAt: number; configHash: string; layers: RiskLayerObservation[]; effective: Values;
  sourceSemantics: "last_changed_layer_not_database_origin";
  lastChangedLayer: Record<string, RiskLayer>;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function numeric(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null; }
function selectValues(params: unknown): Values {
  const result: Values = {};
  for (const path of paths) {
    let value: unknown = params;
    for (const part of path.split(".")) value = object(value)[part];
    result[path] = typeof value === "boolean" ? value : numeric(value);
  }
  return result;
}
export function riskLayer(layer: RiskLayer, params: unknown, state: RiskLayerObservation["state"] = "resolved"): RiskLayerObservation {
  return { layer, state, values: selectValues(params) };
}
const resolutions = new WeakMap<object, RiskResolutionEvidence>();
export function rememberRiskResolution(params: StrategyParams, layers: RiskLayerObservation[], resolvedAt = Date.now()): void {
  const effective = selectValues(params), lastChangedLayer: Record<string, RiskLayer> = {};
  for (let i = 0; i < layers.length; i++) for (const path of paths) {
    if (i === 0 || layers[i].values[path] !== layers[i - 1].values[path]) lastChangedLayer[path] = layers[i].layer;
  }
  resolutions.set(params, { protocol: 1, resolvedAt, configHash: hash({ layers, effective }),
    layers: structuredClone(layers), effective, sourceSemantics: "last_changed_layer_not_database_origin", lastChangedLayer });
}
export function getRiskResolutionEvidence(params: StrategyParams): RiskResolutionEvidence | undefined {
  const value = resolutions.get(params);
  // Never return another position's snapshot or misrepresent a mutated params object.
  if (!value || hash(selectValues(params)) !== hash(value.effective)) return undefined;
  return structuredClone(value);
}

const states = ["confirmationWindowMs", "profitAwareActive", "profitActivationRoiPercent", "profitBufferRoiPercent", "baseThresholdRoiPercent", "adjustedThresholdRoiPercent", "atrPercent", "volatilityFactor", "timeDecayFactor",
  "profitAwareFloorRoiPercent", "profileExtremeRoiPercent", "minHoldMs", "cooldownMs", "confirmationCount", "requiredConfirmationCount",
  "firstConfirmationAt", "lastConfirmationAt", "lastRecoveryAt", "peakPnlRoiPercent", "pnlRoiPercent", "trailingStopAtRoiPercent",
  "peakHoldMs", "peakHoldSince", "trendScore", "minProfitFloorRoiPercent", "firstPartialMinGrossProfitUsdt", "alreadyClosedPercent",
  "targetClosedPercent", "remainingClosePercent", "adjustedTriggerRoiPercent"] as const;
type StateInput = Partial<Record<typeof states[number], number | null>>;
export interface RiskDecisionInput {
  monitor: "stop_loss" | "trailing_stop" | "partial_profit";
  params: StrategyParams;
  position: { positionUid?: string; side: string; entryPrice: number; quantity: number; leverage: number; openedAtMs: number };
  observedAt: number; currentPrice: number; intentNote?: unknown;
  state?: StateInput;
  confirmationMode?: "accumulated_without_ttl" | "consecutive_with_ttl" | "hysteresis_reset" | "consecutive_same_basis" | "not_applicable";
}
export function createRiskDecisionObservation(input: RiskDecisionInput) {
  const p = input.position;
  const identityValid = typeof p.positionUid === "string" && p.positionUid.length > 0 &&
    [p.entryPrice, p.quantity, p.leverage, input.observedAt, input.currentPrice].every(n => Number.isFinite(n) && n > 0) &&
    ["long", "short"].includes(p.side);
  const state: Record<string, number | null> = {};
  for (const name of states) state[name] = numeric(input.state?.[name]);
  let note: Record<string, unknown> = {};
  try { note = object(object(JSON.parse(String(input.intentNote || "{}"))).multiQuant); } catch { /* Old prose is not frozen policy evidence. */ }
  const raw = object(note.exitPolicy);
  const policyKeys = ["protocol", "strategyStopPrice", "hardStopPrice", "stopPrice", "targetPrice", "extremeRoiPercent", "maxHoldingHours"];
  const frozen = raw.protocol === 1 && raw.side === p.side && policyKeys.every(k => numeric(raw[k]) !== null) ?
    Object.fromEntries(policyKeys.map(k => [k, raw[k] as number])) : null;
  const resolution = getRiskResolutionEvidence(input.params) ?? null;
  const threshold = state.adjustedThresholdRoiPercent ?? state.trailingStopAtRoiPercent;
  const direction = p.side === "long" ? 1 : -1;
  const price = identityValid && threshold !== null ? p.entryPrice * (1 + direction * threshold / (100 * p.leverage)) : null;
  const snapshot = { protocol: 1 as const, monitor: input.monitor, observedAt: numeric(input.observedAt),
    completeness: identityValid && resolution ? "resolved_parameters" : "partial_evidence",
    position: { positionUid: typeof p.positionUid === "string" ? p.positionUid : null, side: p.side === "long" || p.side === "short" ? p.side : null,
      entryPrice: numeric(p.entryPrice), quantity: numeric(p.quantity), leverage: numeric(p.leverage), openedAtMs: numeric(p.openedAtMs) },
    market: { price: numeric(input.currentPrice), source: "monitor_current_price_source_unverified", exchangeTimestamp: null },
    units: { roi: "percentage_points_on_margin", priceDistance: "fraction_of_entry_price", durations: "milliseconds", money: "USDT" },
    resolution, frozenQuantPolicy: frozen,
    effectiveThresholdPrice: price !== null && price > 0 ? price : null,
    confirmationMode: input.confirmationMode ?? "not_applicable", state };
  return { ...snapshot, digest: hash(snapshot) };
}
export type RiskDecisionObservation = ReturnType<typeof createRiskDecisionObservation>;
/** Diagnostics must never prevent an already-authorized protective close. Missing evidence stays explicit. */
export function captureRiskDecisionObservation(input: RiskDecisionInput): RiskDecisionObservation | undefined {
  try { return createRiskDecisionObservation(input); } catch { return undefined; }
}

/** Decode only our exact schema; arbitrary metadata and prompts must not escape via diagnostic exports. */
export function readRiskDecisionObservation(value: unknown): RiskDecisionObservation | null {
  const row = object(value), { digest, ...body } = row;
  if (row.protocol !== 1 || typeof digest !== "string" || hash(body) !== digest) return null;
  const allowed = ["protocol", "monitor", "observedAt", "completeness", "position", "market", "units", "resolution",
    "frozenQuantPolicy", "effectiveThresholdPrice", "confirmationMode", "state", "digest"];
  if (Object.keys(row).some(k => !allowed.includes(k))) return null;
  const resolution = object(row.resolution);
  if (row.resolution !== null && (!isRiskResolutionEvidence(resolution))) return null;
  const p = object(row.position), s = object(row.state), market = object(row.market);
  if (Object.keys(p).some(k => !["positionUid", "side", "entryPrice", "quantity", "leverage", "openedAtMs"].includes(k)) ||
      Object.keys(s).some(k => !(states as readonly string[]).includes(k)) || Object.values(s).some(v => v !== null && numeric(v) === null) ||
      Object.keys(market).some(k => !["price", "source", "exchangeTimestamp"].includes(k))) return null;
  // Reconstruct with whitelists instead of returning nested raw fields.
  const result = { protocol: 1, monitor: ["stop_loss", "trailing_stop", "partial_profit"].includes(String(row.monitor)) ? row.monitor : "stop_loss",
    observedAt: numeric(row.observedAt), completeness: row.completeness === "resolved_parameters" ? "resolved_parameters" : "partial_evidence",
    position: { positionUid: typeof p.positionUid === "string" ? p.positionUid : null,
      side: p.side === "long" || p.side === "short" ? p.side : null,
      entryPrice: numeric(p.entryPrice), quantity: numeric(p.quantity), leverage: numeric(p.leverage), openedAtMs: numeric(p.openedAtMs) },
    market: { price: numeric(market.price), source: "monitor_current_price_source_unverified", exchangeTimestamp: null },
    units: { roi: "percentage_points_on_margin", priceDistance: "fraction_of_entry_price", durations: "milliseconds", money: "USDT" },
    resolution: row.resolution === null ? null : structuredClone(resolution),
    frozenQuantPolicy: row.frozenQuantPolicy === null ? null : Object.fromEntries(["protocol", "strategyStopPrice", "hardStopPrice", "stopPrice", "targetPrice", "extremeRoiPercent", "maxHoldingHours"].map(k => [k, numeric(object(row.frozenQuantPolicy)[k])])),
    effectiveThresholdPrice: numeric(row.effectiveThresholdPrice), confirmationMode: ["accumulated_without_ttl", "consecutive_with_ttl", "hysteresis_reset", "consecutive_same_basis", "not_applicable"].includes(String(row.confirmationMode)) ? row.confirmationMode : "not_applicable",
    // Preserve the original signed shape of records written before these optional fields existed.
    state: Object.fromEntries(states.filter(k => !["confirmationWindowMs", "profitAwareActive", "profitActivationRoiPercent", "profitBufferRoiPercent"].includes(k) || Object.prototype.hasOwnProperty.call(s, k)).map(k => [k, numeric(s[k])])), digest } as RiskDecisionObservation;
  const { digest: verifiedDigest, ...sanitized } = result;
  return hash(sanitized) === verifiedDigest ? result : null;
}
export function isRiskResolutionEvidence(value: unknown): value is RiskResolutionEvidence {
  const r = object(value), layers = r.layers;
  if (r.protocol !== 1 || numeric(r.resolvedAt) === null || !Array.isArray(layers) || layers.length > 5 || layers.length < 1 ||
      Object.keys(r).some(k => !["protocol", "resolvedAt", "configHash", "layers", "effective", "sourceSemantics", "lastChangedLayer"].includes(k)) ||
      r.sourceSemantics !== "last_changed_layer_not_database_origin") return false;
  const validValues = (value: unknown) => {
    const v = object(value); return Object.keys(v).length === paths.length && paths.every(k => Object.hasOwn(v, k) &&
      (v[k] === null || typeof v[k] === "boolean" || numeric(v[k]) !== null));
  };
  const layerNames = ["caller_strategy_profile", "global_runtime_override", "dynamic_position_config", "runtime_min_hold", "symbol_and_ALL_override"];
  const changed: Record<string, unknown> = {};
  for (let i = 0; i < layers.length; i++) for (const path of paths) {
    if (i === 0 || object(object(layers[i]).values)[path] !== object(object(layers[i - 1]).values)[path]) changed[path] = object(layers[i]).layer;
  }
  return validValues(r.effective) && hash(changed) === hash(r.lastChangedLayer) &&
    Object.entries(object(r.lastChangedLayer)).every(([k, v]) => paths.includes(k as typeof paths[number]) && layerNames.includes(String(v))) &&
    layers.every(v => { const l = object(v); return Object.keys(l).length === 3 && layerNames.includes(String(l.layer)) &&
      ["resolved", "fallback_after_error"].includes(String(l.state)) && validValues(l.values); }) &&
    hash({ layers, effective: r.effective }) === r.configHash;
}
