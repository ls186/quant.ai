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

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Next } from "hono";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({
  name: "ip-blacklist",
  level: "info",
});

/**
 * 从文件加载 IP 黑名单
 */
function loadBlacklist(): Set<string> {
  const blacklistPath = join(process.cwd(), "ip-blacklist.txt");
  const blacklist = new Set<string>();

  try {
    if (existsSync(blacklistPath)) {
      const content = readFileSync(blacklistPath, "utf-8");
      const lines = content.split("\n");

      for (const line of lines) {
        const trimmedLine = line.trim();
        // 跳过空行和注释行（以 # 开头）
        if (trimmedLine && !trimmedLine.startsWith("#")) {
          blacklist.add(trimmedLine);
        }
      }

      logger.info(`已加载 ${blacklist.size} 个 IP 黑名单`);
    } else {
      // 中文注释：黑名单文件不存在时，自动创建一个空文件，保证后续追加与热更新生效
      try {
        writeFileSync(blacklistPath, "# IP Blacklist\n# 每行一个IP，支持IPv4/IPv6\n", { encoding: "utf-8" });
        logger.info(`已创建空的黑名单文件: ${blacklistPath}`);
      } catch (e) {
        logger.warn("创建黑名单文件失败，将使用空黑名单", e);
      }
    }
  } catch (error: any) {
    logger.error("读取 IP 黑名单文件失败:", error);
  }

  return blacklist;
}

// 加载黑名单
let ipBlacklist = loadBlacklist();

/**
 * 重新加载黑名单（用于热更新）
 */
export function reloadBlacklist() {
  ipBlacklist = loadBlacklist();
}

type HonoEnvWithIp = {
  ip?: unknown;
};

type RawSocketLike = {
  remoteAddress?: unknown;
};

type RawRequestLike = {
  socket?: RawSocketLike;
  req?: {
    socket?: RawSocketLike;
  };
  remoteAddress?: unknown;
};

function getEnvIp(c: Context): string | null {
  const env = c.env as HonoEnvWithIp | undefined;
  if (!env?.ip) return null;
  const ip = normalizeIp(String(env.ip));
  logger.debug(`从 Hono env 获取 IP: ${ip}`);
  return ip;
}

function getRawRemoteIp(c: Context): string | null {
  try {
    const raw = (c.req as unknown as { raw?: RawRequestLike }).raw;
    const remote = raw?.socket?.remoteAddress || raw?.req?.socket?.remoteAddress || raw?.remoteAddress;
    if (!remote) return null;
    const ip = normalizeIp(String(remote));
    logger.debug(`从 raw.socket 获取 IP: ${ip}`);
    return ip;
  } catch {
    return null;
  }
}

/**
 * 获取客户端真实 IP 地址
 */
export function getClientIp(c: Context): string {
  const trustProxyHeaders = ["1", "true", "yes"].includes(
    String(process.env.TRUST_PROXY_HEADERS || process.env.TRUST_PROXY || "").trim().toLowerCase(),
  );

  // 中文注释：默认只信任直连 socket IP；只有明确启用可信反代时才读取可伪造的代理头。
  if (!trustProxyHeaders) {
    try {
      const ip = normalizeIp(String(getConnInfo(c)?.remote?.address || ""));
      if (ip && ip !== "unknown") {
        logger.debug(`从直连 socket 获取 IP: ${ip}`);
        return ip;
      }
    } catch {}

    const envIp = getEnvIp(c);
    if (envIp) return envIp;

    const rawIp = getRawRemoteIp(c);
    if (rawIp) return rawIp;

    logger.debug("无法获取客户端 IP，使用 unknown");
    return "unknown";
  }
  // 检查常见的代理头（按优先级）
  const forwardedFor = c.req.header("x-forwarded-for");
  if (forwardedFor) {
    // X-Forwarded-For 可能包含多个 IP，取第一个
    const ip = normalizeIp(forwardedFor.split(",")[0].trim());
    logger.debug(`从 X-Forwarded-For 获取 IP: ${ip}`);
    return ip;
  }

  const realIp = c.req.header("x-real-ip");
  if (realIp) {
    const ip = normalizeIp(realIp.trim());
    logger.debug(`从 X-Real-IP 获取 IP: ${ip}`);
    return ip;
  }

  // 检查 CF-Connecting-IP (Cloudflare)
  const cfIp = c.req.header("cf-connecting-ip");
  if (cfIp) {
    const ip = normalizeIp(cfIp.trim());
    logger.debug(`从 CF-Connecting-IP 获取 IP: ${ip}`);
    return ip;
  }

  // 尝试从 Hono 的环境变量中获取
  const envIp = getEnvIp(c);
  if (envIp) return envIp;

  // Node 原生请求远端地址（开发环境最可靠）
  const rawIp = getRawRemoteIp(c);
  if (rawIp) return rawIp;

  logger.debug("无法获取客户端 IP，使用 unknown");
  return "unknown";
}

/**
 * IP 黑名单中间件
 */
export async function ipBlacklistMiddleware(c: Context, next: Next) {
  const clientIp = getClientIp(c);
  
  // 记录所有请求的 IP（用于调试）
  logger.debug(`请求 IP: ${clientIp} - 路径: ${c.req.path} - 方法: ${c.req.method}`);

  if (ipBlacklist.has(clientIp)) {
    logger.warn(`🚫 拦截黑名单 IP: ${clientIp} - 路径: ${c.req.path}`);
    return c.text("Forbidden", 403);
  }

  await next();
}

/**
 * 将指定 IP 加入黑名单并实时生效（写入文件 + 内存集合）
 */
export function addIpToBlacklist(ip: string): boolean {
  try {
    const norm = normalizeIp(String(ip || "").trim());
    if (!norm) return false;
    if (ipBlacklist.has(norm)) return true;
    const blacklistPath = join(process.cwd(), "ip-blacklist.txt");
    try {
      appendFileSync(blacklistPath, `${norm}\n`, { encoding: "utf-8" });
    } catch {}
    ipBlacklist.add(norm);
    logger.warn(`已将 IP 加入黑名单并即时生效: ${norm}`);
    return true;
  } catch (e) {
    logger.error("加入IP黑名单失败", e);
    return false;
  }
}

/**
 * 统一归一化IP（处理 ::1 / ::ffff:127.0.0.1 / 多值 / 端口等）
 */
function normalizeIp(ip: string): string {
  let v = String(ip || "").trim();
  if (!v) return "unknown";
  // 切掉首个（若意外出现多值）
  if (v.includes(",")) v = v.split(",")[0].trim();
  // IPv6映射到IPv4
  if (v.startsWith("::ffff:")) v = v.replace("::ffff:", "");
  // 本地环回转IPv4形式
  if (v === "::1") v = "127.0.0.1";
  // 去除地址中的端口（极少数情况）
  if (v.includes(":") && /^[0-9.:]+$/.test(v)) {
    // 对纯IPv4:port 情况做处理；IPv6含多冒号不处理
    const parts = v.split(":");
    if (parts.length === 2 && parts[0].includes(".")) v = parts[0];
  }
  return v;
}

