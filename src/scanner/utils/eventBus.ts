/**
 * quant.ai - 事件总线
 * 用于市场扫描器各组件之间的通信
 */
import { EventEmitter } from "node:events";
import { MarketData, MarketSnapshot, TickData, Signal, SignalCandidate } from "../types";
import type { ScannerBridgeTerminalEvent, ScannerGateEvent } from "../types/decision";
import { createLogger } from "../../utils/loggerUtils";

const logger = createLogger({ name: "scanner-event-bus", level: "info" });

/**
 * 扫描器事件类型
 */
export interface ScannerEvents {
  // 数据获取层事件
  "market:snapshots": (snapshots: MarketSnapshot[]) => void;
  "market:tick": (tick: TickData) => void;
  "market:data": (marketData: MarketData[]) => void;

  // 分层扫描事件
  "market:coarse_snapshots": (snapshots: MarketSnapshot[]) => void;  // 粗筛快照
  "market:fine_snapshots": (snapshots: MarketSnapshot[]) => void;    // 精细扫描快照
  "candidate_pool:started": () => void;                               // 候选池管理器启动
  "candidate_pool:stopped": () => void;                               // 候选池管理器停止
  "candidate_pool:updated": (result: any) => void;                    // 候选池更新
  "scanner:candidate_pool_updated": (data: { poolSize: number; candidates: string[] }) => void; // 候选池更新通知

  // 过滤层事件
  "scanner:process": (marketData: MarketData[]) => void;
  "scanner:candidates": (candidates: SignalCandidate[]) => void;

  // 信号层事件
  "scanner:signal": (signal: Signal) => void;
  "scanner:signals": (signals: Signal[]) => void;
  "scanner:high_quality_signal": (signal: Signal) => void; // S级或A级信号
  "scanner:scalp_quant_signal": (signal: Signal) => void;
  "scanner:bridge_terminal": (event: ScannerBridgeTerminalEvent) => void;
  "scanner:forward_evaluation": (event: { candidate: SignalCandidate; evaluation: any; score: number; grade: string }) => void;
  "scanner:gate_event": (event: ScannerGateEvent) => void;

  // 系统事件
  "scanner:started": () => void;
  "scanner:stopped": () => void;
  "scanner:error": (error: Error) => void;
  "ws:degraded": (event: { provider: string; cooldownMs: number }) => void;

  // 配置事件
  "config:filter_updated": (filterId: string) => void;
  "config:scanner_updated": () => void;

  // AI 终端事件（用于前端终端窗口显示提示词与触发信息）
  "ai:terminal": (event: { terminalId: string; type: string; payload: any }) => void;
  // 过滤器诊断事件（数据缺失/不完整等）
  "scanner:filter_issue": (event: { filterId: string; reason: string; metadata?: any }) => void;
  // 过滤器运行事件（用于耗时与命中统计）
  "scanner:filter_run": (event: { filterId: string; durationMs: number; matched: boolean; reason?: string }) => void;
}

/**
 * 类型安全的事件总线
 */
class ScannerEventBus {
  private emitter: EventEmitter;
  private eventCounts: Map<string, number> = new Map();
  // 中文注释：过滤器运行统计
  private filterStats: Map<string, {
    runs: number;
    matched: number;
    missing: number;
    totalDuration: number;
    minDuration: number;
    maxDuration: number;
    durations: number[];
  }> = new Map();

  constructor() {
    this.emitter = new EventEmitter();
    // 增加最大监听器数量限制，避免警告
    this.emitter.setMaxListeners(50);
  }

  /**
   * 监听事件
   */
  on<K extends keyof ScannerEvents>(
    event: K,
    listener: ScannerEvents[K]
  ): void {
    this.emitter.on(event, listener);
  }

  /**
   * 监听一次性事件
   */
  once<K extends keyof ScannerEvents>(
    event: K,
    listener: ScannerEvents[K]
  ): void {
    this.emitter.once(event, listener);
  }

  /**
   * 发射事件
   */
  emit<K extends keyof ScannerEvents>(
    event: K,
    ...args: Parameters<ScannerEvents[K]>
  ): void {
    // 统计事件触发次数
    const count = (this.eventCounts.get(event) || 0) + 1;
    this.eventCounts.set(event, count);

    this.emitter.emit(event, ...args);

    // 中文注释：特殊事件的统计处理
    try {
      if (event === "scanner:filter_run") {
        const payload: any = args[0] || {};
        const id = String(payload.filterId || "");
        if (!id) return;
        const d: number = Number.parseFloat(String(payload.durationMs || 0)) || 0;
        const matched: boolean = !!payload.matched;
        const st = this.filterStats.get(id) || { runs: 0, matched: 0, missing: 0, totalDuration: 0, minDuration: Number.POSITIVE_INFINITY, maxDuration: 0, durations: [] };
        st.runs += 1;
        if (matched) st.matched += 1;
        st.totalDuration += d;
        st.minDuration = Math.min(st.minDuration, d);
        st.maxDuration = Math.max(st.maxDuration, d);
        // 中文注释：保存最近N次耗时用于分位数估计
        st.durations.push(d);
        const MAX_RECENT = 300;
        if (st.durations.length > MAX_RECENT) st.durations = st.durations.slice(-MAX_RECENT);
        this.filterStats.set(id, st);
      } else if (event === "scanner:filter_issue") {
        const payload: any = args[0] || {};
        const id = String(payload.filterId || "");
        if (!id) return;
        const st = this.filterStats.get(id) || { runs: 0, matched: 0, missing: 0, totalDuration: 0, minDuration: Number.POSITIVE_INFINITY, maxDuration: 0, durations: [] };
        st.missing += 1;
        this.filterStats.set(id, st);
      }
    } catch {}
  }

  /**
   * 移除事件监听器
   */
  off<K extends keyof ScannerEvents>(
    event: K,
    listener: ScannerEvents[K]
  ): void {
    this.emitter.off(event, listener);
  }

  /**
   * 移除所有监听器
   */
  removeAllListeners(event?: keyof ScannerEvents): void {
    if (event) {
      this.emitter.removeAllListeners(event);
    } else {
      this.emitter.removeAllListeners();
    }
  }

  /**
   * 获取事件监听器数量
   */
  listenerCount(event: keyof ScannerEvents): number {
    return this.emitter.listenerCount(event);
  }

  /**
   * 检查指定监听器是否仍注册在事件总线。
   */
  hasListener<K extends keyof ScannerEvents>(
    event: K,
    listener: ScannerEvents[K]
  ): boolean {
    return this.emitter.listeners(event).includes(listener);
  }

  /**
   * 获取所有事件名称
   */
  eventNames(): Array<keyof ScannerEvents> {
    return this.emitter.eventNames() as Array<keyof ScannerEvents>;
  }

  /**
   * 获取事件触发次数统计
   */
  getEventCounts(): Map<string, number> {
    return new Map(this.eventCounts);
  }

  /**
   * 重置事件计数
   */
  resetEventCounts(): void {
    this.eventCounts.clear();
  }

  /**
   * 打印事件统计
   */
  printStats(): void {
    logger.info("=== 事件总线统计 ===");
    for (const [event, count] of this.eventCounts.entries()) {
      logger.info(`  ${event}: ${count} 次`);
    }
    if (this.filterStats.size > 0) {
      logger.info("\n=== 过滤器运行统计 ===");
      for (const [id, st] of this.filterStats.entries()) {
        const avg = st.runs > 0 ? (st.totalDuration / st.runs) : 0;
        const missRate = st.runs > 0 ? (st.missing / st.runs) * 100 : 0;
        // 中文注释：计算分位数
        const sorted = st.durations.slice().sort((a,b)=>a-b);
        const pct = (p: number) => {
          if (sorted.length === 0) return 0;
          const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p/100) * (sorted.length - 1))));
          return sorted[idx];
        };
        const p50 = pct(50), p90 = pct(90), p99 = pct(99);
        logger.info(`  ${id}: 运行${st.runs}次, 命中${st.matched}次, 缺失${st.missing}次(${missRate.toFixed(2)}%), 时长(avg/min/max/p50/p90/p99)=${avg.toFixed(2)}/${isFinite(st.minDuration) ? st.minDuration.toFixed(2) : "-"}/${st.maxDuration.toFixed(2)}/${p50.toFixed(2)}/${p90.toFixed(2)}/${p99.toFixed(2)}ms`);
      }
      logger.info("==================\n");
    }
    logger.info("==================\n");
  }

  /**
   * 获取过滤器统计信息（供外部状态报告使用）
   */
  getFilterStatsSnapshot(): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [id, st] of this.filterStats.entries()) {
      const avg = st.runs > 0 ? (st.totalDuration / st.runs) : 0;
      const missRate = st.runs > 0 ? (st.missing / st.runs) * 100 : 0;
      const sorted = st.durations.slice().sort((a,b)=>a-b);
      const pct = (p: number) => {
        if (sorted.length === 0) return 0;
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p/100) * (sorted.length - 1))));
        return sorted[idx];
      };
      out[id] = {
        runs: st.runs,
        matched: st.matched,
        missing: st.missing,
        missRate,
        avgDuration: avg,
        minDuration: isFinite(st.minDuration) ? st.minDuration : 0,
        maxDuration: st.maxDuration,
        p50: pct(50),
        p90: pct(90),
        p99: pct(99),
      };
    }
    return out;
  }
}

// 导出单例实例
export const scannerEventBus = new ScannerEventBus();

// 便捷函数
export const on = scannerEventBus.on.bind(scannerEventBus);
export const once = scannerEventBus.once.bind(scannerEventBus);
export const emit = scannerEventBus.emit.bind(scannerEventBus);
export const off = scannerEventBus.off.bind(scannerEventBus);
