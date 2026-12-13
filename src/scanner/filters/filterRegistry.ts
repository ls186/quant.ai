/**
 * quant.ai - 过滤器注册表
 */
import { IFilter, FilterConfig } from "../types";
import { createLogger } from "../../utils/loggerUtils";

const logger = createLogger({ name: "filter-registry", level: "info" });

/**
 * 过滤器注册表
 * 负责管理所有过滤器的注册、注销、配置更新
 */
export class FilterRegistry {
  private filters: Map<string, IFilter> = new Map();

  /**
   * 注册过滤器
   * @param filter 过滤器实例
   */
  register(filter: IFilter): void {
    const id = filter.config.id;

    if (this.filters.has(id)) {
      logger.warn(`过滤器已存在，将被覆盖: ${filter.config.name} (${id})`);
    }

    this.filters.set(id, filter);
    logger.info(`✓ 过滤器已注册: ${filter.config.name} (${id})`);
  }

  /**
   * 批量注册过滤器
   * @param filters 过滤器数组
   */
  registerMultiple(filters: IFilter[]): void {
    for (const filter of filters) {
      this.register(filter);
    }
    logger.info(`批量注册完成: ${filters.length} 个过滤器`);
  }

  /**
   * 注销过滤器
   * @param filterId 过滤器ID
   */
  unregister(filterId: string): boolean {
    const filter = this.filters.get(filterId);

    if (!filter) {
      logger.warn(`过滤器不存在: ${filterId}`);
      return false;
    }

    this.filters.delete(filterId);
    logger.info(`过滤器已注销: ${filter.config.name} (${filterId})`);
    return true;
  }

  /**
   * 获取指定过滤器
   * @param filterId 过滤器ID
   * @returns 过滤器实例或undefined
   */
  get(filterId: string): IFilter | undefined {
    return this.filters.get(filterId);
  }

  /**
   * 获取所有过滤器
   * @returns 过滤器数组
   */
  getAll(): IFilter[] {
    return Array.from(this.filters.values());
  }

  /**
   * 获取所有启用的过滤器
   * @returns 启用的过滤器数组
   */
  getEnabled(): IFilter[] {
    return this.getAll().filter((f) => f.config.enabled);
  }

  /**
   * 获取所有禁用的过滤器
   * @returns 禁用的过滤器数组
   */
  getDisabled(): IFilter[] {
    return this.getAll().filter((f) => !f.config.enabled);
  }

  /**
   * 检查过滤器是否存在
   * @param filterId 过滤器ID
   * @returns 是否存在
   */
  has(filterId: string): boolean {
    return this.filters.has(filterId);
  }

  /**
   * 获取过滤器数量
   * @returns 总数量
   */
  count(): number {
    return this.filters.size;
  }

  /**
   * 获取启用的过滤器数量
   * @returns 启用数量
   */
  countEnabled(): number {
    return this.getEnabled().length;
  }

  /**
   * 更新过滤器配置
   * @param filterId 过滤器ID
   * @param newConfig 新配置（部分）
   * @returns 是否成功
   */
  updateFilterConfig(
    filterId: string,
    newConfig: Partial<FilterConfig>
  ): boolean {
    const filter = this.get(filterId);

    if (!filter) {
      logger.warn(`无法更新配置，过滤器不存在: ${filterId}`);
      return false;
    }

    try {
      // 如果更新参数，先进行类型归一化再验证（中文注释：前端可能传入字符串/对象形式）
      if (newConfig.params) {
        const mergedParams = {
          ...filter.config.params,
          ...newConfig.params,
        };

        const normalize = (params: Record<string, any>): Record<string, any> => {
          const out: Record<string, any> = { ...params };
          const schema = typeof filter.getParamsSchema === "function" ? (filter.getParamsSchema() || []) : [];
          for (const s of schema) {
            const k = s.key;
            const v = out[k];
            if (v === undefined) continue;
            try {
              if (s.type === "number") {
                if (typeof v === "string") out[k] = Number.parseFloat(v);
                if (typeof out[k] === "number") {
                  if (typeof s.min === "number") out[k] = Math.max(out[k], s.min);
                  if (typeof s.max === "number") out[k] = Math.min(out[k], s.max);
                }
              } else if (s.type === "boolean") {
                if (typeof v === "string") {
                  const sv = v.trim().toLowerCase();
                  out[k] = !(sv === "false" || sv === "0" || sv === "no");
                }
              } else if (s.type === "select") {
                if (typeof v === "object" && v && "value" in v) out[k] = (v as any).value;
                // 中文注释：选择值校验，若不在选项中则回退默认
                const allowed = Array.isArray(s.options) ? s.options.map(o => o.value) : [];
                if (allowed.length && !allowed.includes(out[k])) {
                  out[k] = s.default;
                }
              } else if (s.type === "multiselect") {
                if (typeof v === "string") {
                  out[k] = v.split(",").map(x => String(x).trim()).filter(Boolean);
                } else if (Array.isArray(v)) {
                  out[k] = v.map((x: any) => (typeof x === "object" && x && "value" in x) ? String((x as any).value) : String(x));
                } else {
                  out[k] = [String(v)];
                }
                // 中文注释：多选去重与选项校验，过滤未知值
                const allowed = Array.isArray(s.options) ? s.options.map(o => String(o.value)) : [];
                const arr = Array.isArray(out[k]) ? out[k] : [];
                const uniq = Array.from(new Set(arr.map((x: any) => String(x))));
                out[k] = allowed.length ? uniq.filter(x => allowed.includes(x)) : uniq;
              }
            } catch {}
          }

          // 特殊键的兜底归一化（中文注释：兼容不带schema的老前端）
          if (Array.isArray(out.patternsEnabled)) {
            out.patternsEnabled = out.patternsEnabled.map((x: any) => (typeof x === "object" && x && "value" in x) ? String(x.value) : String(x));
          }
          if (typeof out.strictness === "string") out.strictness = Number.parseFloat(out.strictness);
          if (typeof out.volumeRatioThreshold === "string") out.volumeRatioThreshold = Number.parseFloat(out.volumeRatioThreshold);
          if (typeof out.confirmNextCandle === "string") {
            const sv = out.confirmNextCandle.trim().toLowerCase();
            out.confirmNextCandle = !(sv === "false" || sv === "0" || sv === "no");
          }
          // 中文注释：移除 schema 未声明的未知键（防止脏数据进入配置）
          if (Array.isArray(schema) && schema.length > 0) {
            const allowedKeys = new Set(schema.map(s => s.key));
            for (const key of Object.keys(out)) {
              if (!allowedKeys.has(key)) delete out[key];
            }
          }
          return out;
        };

        const normalizedParams = normalize(mergedParams);
        if (!filter.validateParams(normalizedParams)) {
          logger.error(`参数验证失败: ${filterId}`, normalizedParams);
          return false;
        }
        newConfig = { ...newConfig, params: normalizedParams };
      }

      // 调用过滤器的更新方法
      filter.updateConfig(newConfig);

      logger.info(
        `过滤器配置已更新: ${filter.config.name} (${filterId})`,
        newConfig
      );
      return true;
    } catch (error) {
      logger.error(`更新过滤器配置失败: ${filterId}`, error);
      return false;
    }
  }

  /**
   * 启用过滤器
   * @param filterId 过滤器ID
   * @returns 是否成功
   */
  enable(filterId: string): boolean {
    return this.updateFilterConfig(filterId, { enabled: true });
  }

  /**
   * 禁用过滤器
   * @param filterId 过滤器ID
   * @returns 是否成功
   */
  disable(filterId: string): boolean {
    return this.updateFilterConfig(filterId, { enabled: false });
  }

  /**
   * 切换过滤器启用状态
   * @param filterId 过滤器ID
   * @returns 是否成功
   */
  toggle(filterId: string): boolean {
    const filter = this.get(filterId);

    if (!filter) {
      return false;
    }

    return this.updateFilterConfig(filterId, {
      enabled: !filter.config.enabled,
    });
  }

  /**
   * 获取所有过滤器配置（用于序列化/导出）
   * @returns 配置数组
   */
  getAllConfigs(): FilterConfig[] {
    return this.getAll().map((f) => f.config);
  }

  /**
   * 清空所有过滤器
   */
  clear(): void {
    const count = this.filters.size;
    this.filters.clear();
    logger.info(`已清空所有过滤器 (${count} 个)`);
  }

  /**
   * 获取过滤器ID列表
   * @returns ID数组
   */
  getFilterIds(): string[] {
    return Array.from(this.filters.keys());
  }

  /**
   * 按权重排序获取启用的过滤器
   * @param descending 是否降序（默认true）
   * @returns 排序后的过滤器数组
   */
  getEnabledSortedByWeight(descending: boolean = true): IFilter[] {
    const enabled = this.getEnabled();
    return enabled.sort((a, b) => {
      const diff = b.config.weight - a.config.weight;
      return descending ? diff : -diff;
    });
  }

  /**
   * 打印注册表状态（调试用）
   */
  printStatus(): void {
    const all = this.getAll();
    const enabled = this.getEnabled();

    logger.info("=== 过滤器注册表状态 ===");
    logger.info(`总数: ${all.length} 个`);
    logger.info(`启用: ${enabled.length} 个`);
    logger.info(`禁用: ${all.length - enabled.length} 个`);

    if (all.length > 0) {
      logger.info("\n已注册的过滤器:");
      for (const filter of all) {
        const status = filter.config.enabled ? "✓" : "✗";
        logger.info(
          `  ${status} ${filter.config.name} (${filter.config.id}) - 权重: ${filter.config.weight}`
        );
      }
    }
    logger.info("========================\n");
  }
}
