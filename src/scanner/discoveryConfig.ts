import { discoveryInteger } from "./dataAcquisition/discoveryRanking";

export const DISCOVERY_FIELDS = {
  discoveryVolumeTopN: { env: "SCANNER_DISCOVERY_VOLUME_TOP_N", fallback: 20, max: 100 },
  discoveryGainersTopN: { env: "SCANNER_DISCOVERY_GAINERS_TOP_N", fallback: 20, max: 100 },
  discoveryLosersTopN: { env: "SCANNER_DISCOVERY_LOSERS_TOP_N", fallback: 20, max: 100 },
  discoveryNewTopN: { env: "SCANNER_DISCOVERY_NEW_TOP_N", fallback: 10, max: 100 },
  discoveryNewDays: { env: "SCANNER_DISCOVERY_NEW_DAYS", fallback: 30, max: 365 },
} as const;
export type DiscoveryConfig = Record<keyof typeof DISCOVERY_FIELDS, number>;

export function loadDiscoveryConfig(kv: Record<string, string> = {}, env = process.env): DiscoveryConfig {
  return Object.fromEntries(Object.entries(DISCOVERY_FIELDS).map(([key, field]) => {
    const legacy = key === "discoveryVolumeTopN" || key === "discoveryGainersTopN" || key === "discoveryLosersTopN"
      ? env.SCANNER_DISCOVERY_TOP_N : undefined;
    return [key, discoveryInteger(kv[`runtime:${field.env}`] ?? env[field.env] ?? legacy, field.fallback, field.max)];
  })) as DiscoveryConfig;
}

export function validateDiscoveryConfig(updates: Partial<DiscoveryConfig>): void {
  for (const [key, field] of Object.entries(DISCOVERY_FIELDS)) {
    const value = updates[key as keyof DiscoveryConfig];
    if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > field.max)) {
      throw new Error(`${key} 必须是 0–${field.max} 的整数`);
    }
  }
}

export function pickDiscoveryConfig(config: DiscoveryConfig): DiscoveryConfig {
  return Object.fromEntries(Object.keys(DISCOVERY_FIELDS).map(key => [key, config[key as keyof DiscoveryConfig]])) as DiscoveryConfig;
}
