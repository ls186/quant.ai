/**
 * 扫描器决策与执行类型定义（中文注释）
 */
import type { Signal } from "./index";

/**
 * 扫描侧决策动作
 */
export type ScannerAction =
  | "ignore"
  | "monitor"
  | "collect_more_data"
  | "recommend_trade"
  | "enter_long"
  | "enter_short"
  | "close_long"
  | "close_short";

/**
 * 扫描器决策对象
 */
export interface ScannerDecision {
  signal: Signal;                   // 原始信号
  action: ScannerAction;            // 动作
  reasoning: string;                // 中文理由（结构化简述）
  confidence: number;               // 0-1 置信度
  requestedData?: string[];         // 需要补充的数据项（工具名或特征名）
  toolCalls?: Array<{               // 工具调用轨迹回显（名称与关键参数）
    name: string;
    params: Record<string, unknown>;
  }>;
  ttlMs?: number;                   // 决策有效期
}

/**
 * 交易执行摘要
 */
export interface TradeExecutionSummary {
  symbol: string;                   // 符号
  orderId?: string;                 // 订单ID（若有）
  side?: "long" | "short";         // 方向
  leverage?: number;                // 杠杆
  amountUsdt?: number;              // USDT 金额
  entryPrice?: number;              // 入场价
  stopLoss?: {                      // 保护性止损规则摘要
    low?: number;
    mid?: number;
    high?: number;
  };
  takeProfitStages?: Array<{        // 分批止盈规则
    trigger: number;
    closePercent: number;
  }>;
  trailingStops?: Array<{           // 跟踪止盈规则
    trigger: number;
    stopAt: number;
  }>;
  alertsCreated?: number;           // 创建的预警任务数量
  createdAt: string;                // 创建时间
}

/**
 * 扫描执行漏斗阶段。
 */
export type ScannerExecutionStage =
  | "candidate"
  | "signal"
  | "forward"
  | "bridge"
  | "position_cycle"
  | "direct_open"
  | "auto_ai"
  | "llm"
  | "paper"
  | "order"
  | "position"
  | "outcome";

/**
 * 扫描链路轻量执行事件，用于只读 API 和前端漏斗展示。
 */
export interface ScannerExecutionEvent {
  signalId?: string;
  symbol: string;
  stage: ScannerExecutionStage;
  route?: string;
  reasonCode?: string;
  grade?: string;
  score?: number;
  direction?: "long" | "short";
  createdAt: string;
  detail?: Record<string, unknown>;
}

/**
 * Scanner 桥接层终态事件。
 */
export interface ScannerBridgeTerminalEvent {
  signalId?: string;
  symbol: string;
  grade: string;
  effectiveGrade?: string;
  direction?: "long" | "short";
  route: string;
  reasonCode: string;
  accepted: boolean;
  createdAt: string;
  candleKey?: string;
  forwardOriginalDecision?: string;
  executionPolicy?: string;
  riskFamilies?: string[];
}

/**
 * 扫描链路统一 gate 动作。
 */
export type ScannerGateAction =
  | "pass"
  | "degrade"
  | "wait"
  | "block"
  | "dedup"
  | "rate_limit";

/**
 * 扫描链路统一 gate 事件。
 */
export interface ScannerGateEvent {
  signalId?: string;
  stage: string;
  stageLabel?: string;
  gateId: string;
  gateIdLabel?: string;
  action: ScannerGateAction;
  actionLabel?: string;
  reasonCode: string;
  reasonLabel?: string;
  riskFamilies?: string[];
  riskFamilyLabels?: string[];
  originalGrade?: string;
  effectiveGrade?: string;
  symbol: string;
  side?: "long" | "short";
  score?: number;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

