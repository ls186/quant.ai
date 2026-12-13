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
 * 日志工具模块
 * 提供统一的日志记录功能，支持中国时区和中文编码处理
 */

import { createPinoLogger } from "@voltagent/logger";
import { createSafeLogger } from "./encodingUtils";
import { devLogDestination } from "./devLogDestination";
import { fileURLToPath } from 'node:url';

/**
 * 日志级别类型定义
 */
export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace";

/**
 * 日志配置接口
 */
export interface LoggerConfig {
	/** 日志名称 */
	name: string;
	/** 日志级别 */
	level: LogLevel;
	/** 是否启用颜色 */
	colorize?: boolean;
	/** 时间格式 */
	timeFormat?: string;
	/** 是否启用单行模式 */
	singleLine?: boolean;
}

type SafeLogMethod = (...args: unknown[]) => unknown;

interface LoggerSourceMethod {
	bind(thisArg: unknown): SafeLogMethod;
}

interface LoggerSource {
	info: LoggerSourceMethod;
	error: LoggerSourceMethod;
	warn: LoggerSourceMethod;
	debug: LoggerSourceMethod;
	trace: LoggerSourceMethod;
	fatal: LoggerSourceMethod;
	child(bindings: Record<string, unknown>): LoggerSource;
}

export interface SafeLogger {
	info: SafeLogMethod;
	error: SafeLogMethod;
	warn: SafeLogMethod;
	debug: SafeLogMethod;
	trace: SafeLogMethod;
	fatal: SafeLogMethod;
	child(bindings: Record<string, unknown>): SafeLogger;
}

/**
 * 默认日志配置
 */
const DEFAULT_CONFIG: LoggerConfig = {
	name: "ai-btc",
	level: "info",
	colorize: true,
	timeFormat: "SYS:yyyy-mm-dd HH:MM:ss",
	singleLine: true,
};

function resolveLogLevel(level: LogLevel): LogLevel {
	const override = String(
		process.env.NOF1_LOG_LEVEL || process.env.LOG_LEVEL || "",
	).toLowerCase();
	if (["fatal", "error", "warn", "info", "debug", "trace"].includes(override))
		return override as LogLevel;
	return level;
}

const sharedLoggers = new Map<string, ReturnType<typeof createPinoLogger>>();

/** Share transports by output policy; each caller keeps its own named child. */
function createPinoInstance(config: LoggerConfig) {
	const level = resolveLogLevel(config.level);
	const options = {
		colorize: config.colorize ?? true,
		translateTime: config.timeFormat ?? "SYS:yyyy-mm-dd HH:MM:ss",
		ignore: "pid,hostname,env,component",
		messageFormat: "{msg}",
		singleLine: config.singleLine ?? true,
	};
	// A module name is a binding, not a reason to allocate another transport worker.
	// Keep level/format roots separate so one module cannot alter another's filtering.
	const destination = devLogDestination();
	const key = JSON.stringify([level, options, destination]);
	let shared = sharedLoggers.get(key);
	if (!shared) {
		shared = createPinoLogger({
			level,
			// Multi-target routing needs numeric Pino levels; keep VoltAgent redaction/serializers.
			...(destination ? {formatters: {bindings: (bindings: Record<string, unknown>) => ({...bindings, component: 'VoltAgent'})}} : {}),
			transport: destination ? {targets: [
				{target: "pino-pretty", level, options},
				{target: fileURLToPath(new URL('./devLogTransport.mjs', import.meta.url)), level, options: {destination}},
			]} : {
				target: "pino-pretty",
				options,
			},
		});
		sharedLoggers.set(key, shared);
	}
	return shared.child({ name: config.name });
}

/**
 * 包装日志方法，处理中文编码问题
 * @param loggerInstance Pino日志实例
 * @returns 安全的日志方法对象
 */
function bindLoggerMethod(
	loggerInstance: LoggerSource,
	method: LoggerSourceMethod,
): SafeLogMethod {
	const bound = method.bind(loggerInstance);
	return createSafeLogger((...args: unknown[]) => {
		// VoltAgent accepts (message, context); existing callers also use Pino's (context, message).
		if (args[0] !== null && typeof args[0] === "object" && typeof args[1] === "string")
			return bound(args[1], args[0]);
		if (args.length === 1 && args[0] instanceof Error) return bound(args[0].message, args[0]);
		return bound(...args);
	});
}

function wrapLoggerMethods(loggerInstance: LoggerSource): SafeLogger {
	return {
		info: bindLoggerMethod(loggerInstance, loggerInstance.info),
		error: bindLoggerMethod(loggerInstance, loggerInstance.error),
		warn: bindLoggerMethod(loggerInstance, loggerInstance.warn),
		debug: bindLoggerMethod(loggerInstance, loggerInstance.debug),
		trace: bindLoggerMethod(loggerInstance, loggerInstance.trace),
		fatal: bindLoggerMethod(loggerInstance, loggerInstance.fatal),
		// 添加 child 方法支持
		child: (bindings: Record<string, unknown>) => {
			const childLogger = loggerInstance.child(bindings);
			return wrapLoggerMethods(childLogger);
		},
	};
}

/**
 * 创建自定义配置的日志实例
 * @param config 日志配置
 * @returns 配置好的安全日志实例
 */
export function createLogger(config: LoggerConfig) {
	const pinoInstance = createPinoInstance(config);
	return wrapLoggerMethods(pinoInstance);
}

/**
 * 创建默认配置的日志实例
 * @param options 可选配置，可覆盖默认配置
 * @returns 默认配置的安全日志实例
 */
export function createDefaultLogger(options: Partial<LoggerConfig> = {}) {
	const config: LoggerConfig = { ...DEFAULT_CONFIG, ...options };
	return createLogger(config);
}

/**
 * 默认的日志实例（单例模式）
 * 使用默认配置创建的安全日志实例
 */
export const logger = createDefaultLogger();
