import "dotenv/config";
import { initializeTerminalEncoding } from "./utils/encodingUtils";
import { enableDevLogDestination } from "./utils/devLogDestination";

initializeTerminalEncoding();
let logPath: string | undefined;
let fileLoggingUnavailable = false;
try {logPath = enableDevLogDestination();} catch {fileLoggingUnavailable = true;}
const {createLogger} = await import('./utils/loggerUtils');
const logger = createLogger({name: 'dev', level: 'info'});
if (fileLoggingUnavailable) logger.warn('[dev-log] 无法创建日志目录，仅保留终端日志，请检查磁盘权限。');

const startedAt = new Date().toLocaleString("zh-CN", {
	timeZone: "Asia/Shanghai",
	hour12: false,
});

logger.info(`[dev] ${startedAt} 正在加载应用模块...`, {logPath});

const slowImportTimer = setTimeout(() => {
	logger.warn(
		"[dev] 应用模块加载超过 8 秒，可能卡在静态导入、数据库客户端初始化或本地文件权限检查阶段。",
	);
}, 8000);

try {
	await import("./database/startupPreflight");
	await import("./index");
	logger.info("[dev] 应用入口已完成初始化，tsx watch 正在监听文件变更。");
} catch (error) {
	logger.error("[dev] 应用启动失败:", error);
	process.exitCode = 1;
} finally {
	clearTimeout(slowImportTimer);
}
