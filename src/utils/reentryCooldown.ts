import { getRuntimeNumber } from "./runtimeConfig";

/** scalp 使用独立默认值；显式通用配置继续作为兼容回退。单位：分钟。 */
export async function getReentryCooldownMinutes(
  profile: string,
  env: Record<string, string | undefined> = process.env,
  read = getRuntimeNumber,
): Promise<number> {
  const interval = Number(env.TRADING_INTERVAL_MINUTES || 5);
  const fallback = profile === "scalp" ? 10 : (Number.isFinite(interval) && interval > 0 ? interval / 2 : 2.5);
  const envGeneral = Number(env.RECENT_CLOSE_COOLDOWN_MINUTES);
  const general = await read("RECENT_CLOSE_COOLDOWN_MINUTES", Number.isFinite(envGeneral) && envGeneral >= 0 ? envGeneral : fallback);
  if (profile !== "scalp") return Number.isFinite(general) && general >= 0 ? general : fallback;
  const envScalp = Number(env.SCALP_RECENT_CLOSE_COOLDOWN_MINUTES);
  const value = await read("SCALP_RECENT_CLOSE_COOLDOWN_MINUTES",
    Number.isFinite(envScalp) && envScalp >= 0 ? envScalp : general);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
