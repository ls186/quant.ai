import { FilterResult, FilterConfig } from "../types";
import { scannerEventBus } from "./eventBus";
import { createLogger } from "../../utils/loggerUtils";

const logger = createLogger({ name: "filter-result-utils", level: "info" });

/**
 * 统一封装：当过滤器数据缺失或不完整时生成标准结果并记录统计
 * 中文注释：规范 reason 文案与元数据结构，便于后续统计与可视化
 */
export function makeMissingDataResult(
  filter: { config: FilterConfig },
  reason: string,
  metadata?: Record<string, any>,
  occurredAt?: number
): FilterResult {
  const result: FilterResult = {
    matched: false,
    score: 0,
    reason,
    metadata,
    filterId: filter.config.id,
    filterWeight: filter.config.weight,
    occurredAt: occurredAt ?? Date.now(),
  };

  try {
    scannerEventBus.emit("scanner:filter_issue", {
      filterId: filter.config.id,
      reason,
      metadata,
    });
  } catch {}

  try {
    logger.debug(`过滤器数据缺失: ${filter.config.name} (${filter.config.id}) - ${reason}`);
  } catch {}

  return result;
}

