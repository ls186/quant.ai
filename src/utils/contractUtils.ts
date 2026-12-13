/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 * 
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * 合约工具函数
 */
import { createExchangeClient } from "../services/exchangeClient";
import { createLogger } from "./loggerUtils";

const logger = createLogger({
  name: "contract-utils",
  level: "info",
});

// 合约乘数缓存（避免重复API调用）
const quantoMultiplierCache = new Map<string, number>();

/**
 * 默认合约乘数映射
 * 从 Gate.io API 获取失败时使用
 */
const DEFAULT_MULTIPLIERS: Record<string, number> = {
  'BTC': 0.0001,  // 1张 = 0.0001 BTC
  'ETH': 0.01,    // 1张 = 0.01 ETH
  'SOL': 1,       // 1张 = 1 SOL
  'XRP': 10,      // 1张 = 10 XRP
  'BNB': 0.001,   // 1张 = 0.001 BNB (修复：原来错误地配置为0.01)
  'BCH': 0.01,    // 1张 = 0.01 BCH
  'POL': 1,       // 1张 = 1 POL
};

/**
 * 获取合约乘数（quanto multiplier）
 * 
 * 合约乘数表示：1张合约代表多少个币
 * 例如：BTC_USDT合约，1张 = 0.0001 BTC
 * 
 * 优先从 Gate.io API 获取，失败时使用默认值
 * 支持缓存以减少API调用次数
 * 
 * @param contract 合约名称，如 "BTC_USDT"
 * @param useCache 是否使用缓存（默认true）
 * @returns 合约乘数
 */
export async function getQuantoMultiplier(
  contract: string,
  useCache: boolean = true
): Promise<number> {
  // 检查缓存
  if (useCache && quantoMultiplierCache.has(contract)) {
    const cached = quantoMultiplierCache.get(contract)!;
    logger.debug(`使用缓存的 ${contract} 合约乘数: ${cached}`);
    return cached;
  }
  
  try {
    const client = createExchangeClient();
    const contractInfo = await client.getContractInfo(contract);
    const multiplier = Number.parseFloat(
      (contractInfo.quantoMultiplier ?? contractInfo.quanto_multiplier ?? contractInfo.ctVal ?? "0").toString()
    );
    
    // 验证乘数有效性
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      throw new Error(`Invalid quanto multiplier: ${multiplier}`);
    }
    
    logger.debug(`从API获取 ${contract} 合约乘数: ${multiplier}`);
    
    // 缓存结果
    if (useCache) {
      quantoMultiplierCache.set(contract, multiplier);
    }
    
    return multiplier;
    
  } catch (error: any) {
    logger.warn(`获取 ${contract} 合约信息失败: ${error.message}，使用默认值`);
    
    // 使用默认值
    const symbol = contract.replace("_USDT", "");
    const defaultValue = DEFAULT_MULTIPLIERS[symbol] || 0.01;
    
    logger.info(`使用 ${contract} 默认合约乘数: ${defaultValue}`);
    
    // 缓存默认值（避免重复尝试失败的API调用）
    if (useCache) {
      quantoMultiplierCache.set(contract, defaultValue);
    }
    
    return defaultValue;
  }
}

/**
 * 将基础符号标准化为合约名（永续）：如 "BTC" -> "BTC_USDT"
 * 中文注释：兼容输入已包含 -USDT 或 _USDT 的情况
 */
export function toContract(symbol: string): string {
  const upper = String(symbol || "").toUpperCase();
  let contract = upper;
  if (contract.includes("-USDT")) contract = contract.replace("-USDT", "_USDT");
  if (!contract.includes("_USDT")) contract = `${contract}_USDT`;
  return contract;
}

/**
 * 将交易所 instId 标准化为基础符号：如 "BTC-USDT-SWAP" -> "BTC_USDT" 或 "BTC_USDT"
 * 中文注释：用于WS/REST返回的 instId 到内部统一格式
 */
export function normalizeSymbol(instId: string): string {
  const parts = String(instId || "").split("-");
  if (parts.length >= 2) return `${parts[0].toUpperCase()}_${parts[1].toUpperCase()}`;
  return String(instId || "").toUpperCase().replace(/-/g, "_");
}

/**
 * 反标准化基础符号为交易所 instId（OKX永续）：如 "BTC_USDT" -> "BTC-USDT-SWAP"
 * 中文注释：仅针对OKX公共WS通道
 */
export function denormalizeSymbol(symbol: string): string {
  const parts = String(symbol || "").split("_");
  if (parts.length >= 2) return `${parts[0].toUpperCase()}-${parts[1].toUpperCase()}-SWAP`;
  return `${String(symbol || "").toUpperCase().replace(/_/g, "-")}-SWAP`;
}

/**
 * 清除缓存（用于测试或强制刷新）
 */
export function clearQuantoMultiplierCache(contract?: string) {
  if (contract) {
    quantoMultiplierCache.delete(contract);
    logger.debug(`清除 ${contract} 合约乘数缓存`);
  } else {
    quantoMultiplierCache.clear();
    logger.debug(`清除所有合约乘数缓存`);
  }
}

/**
 * 预加载常用合约的乘数（可选，用于启动时预热缓存）
 */
export async function preloadQuantoMultipliers(contracts: string[]): Promise<void> {
  logger.info(`预加载 ${contracts.length} 个合约的乘数...`);
  
  const results = await Promise.allSettled(
    contracts.map(contract => getQuantoMultiplier(contract, true))
  );
  
  const successCount = results.filter(r => r.status === 'fulfilled').length;
  logger.info(`成功预加载 ${successCount}/${contracts.length} 个合约乘数`);
}

