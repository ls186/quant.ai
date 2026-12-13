import { createClient } from "../../database/runtimeClient";
import { createLogger } from "../../utils/loggerUtils";
import type { FilterConfig } from "../types";
import { FilterRegistry } from "../filters";

const logger = createLogger({ name: "filter-persistence", level: "info" });

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export async function loadScannerFilterConfigs(): Promise<FilterConfig[]> {
  const res = await dbClient.execute(
    "SELECT filter_id, name, enabled, weight, params FROM scanner_config"
  );
  const list: FilterConfig[] = (res.rows || []).map((row: any) => {
    let paramsObj: Record<string, any> = {};
    try {
      paramsObj = JSON.parse(String(row.params || "{}"));
    } catch {}
    return {
      id: String(row.filter_id || ""),
      name: String(row.name || ""),
      enabled: Boolean(row.enabled),
      weight: Number.parseFloat(String(row.weight || 1)),
      params: paramsObj,
    };
  });
  return list;
}

export function scannerFilterConfigStatement(cfg: FilterConfig, now = new Date().toISOString()) {
  return {
    sql: `INSERT OR REPLACE INTO scanner_config (filter_id, name, enabled, weight, params, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    args: [
      cfg.id,
      cfg.name,
      cfg.enabled,
      cfg.weight,
      JSON.stringify(cfg.params || {}),
      now,
    ] as [string, string, boolean, number, string, string],
  };
}

export async function upsertScannerFilterConfig(cfg: FilterConfig): Promise<void> {
  await dbClient.execute(scannerFilterConfigStatement(cfg));
  logger.info(`已保存过滤器配置: ${cfg.id}`);
}

export async function applyPersistedFilterConfigs(registry: FilterRegistry): Promise<void> {
  try {
    const rows = await loadScannerFilterConfigs();
    let applied = 0;
    for (const row of rows) {
      if (
        registry.has(row.id) &&
        registry.updateFilterConfig(row.id, {
          enabled: row.enabled,
          weight: row.weight,
          params: row.params,
        })
      ) {
        applied++;
      }
    }
    logger.info(`已应用持久化过滤器配置: ${applied}/${rows.length} 项`);
  } catch (e) {
    logger.warn(`应用持久化过滤器配置失败: ${String(e)}`);
  }
}

