#!/usr/bin/env node
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { promisify } from "node:util";
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

const rootDir = path.resolve(process.cwd(), process.env.PUBLIC_COMPRESS_DIR || "public");
const outputDir = path.resolve(process.cwd(), process.env.PUBLIC_COMPRESS_OUT_DIR || "public-compressed");
const minBytes = Math.max(256, Number.parseInt(process.env.PUBLIC_COMPRESS_MIN_BYTES || "1024", 10) || 1024);
const cleanOutput = process.env.PUBLIC_COMPRESS_CLEAN_OUTPUT !== "false";
const cleanInline = process.env.PUBLIC_COMPRESS_CLEAN_INLINE !== "false";
const algorithms = new Set(
	String(process.env.PUBLIC_COMPRESS_ALGORITHMS || "br,gz")
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean),
);

const compressibleExtensions = new Set([
	".css",
	".csv",
	".html",
	".js",
	".json",
	".mjs",
	".map",
	".otf",
	".svg",
	".ts",
	".ttf",
	".txt",
	".wasm",
	".xml",
]);

const skippedExtensions = new Set([
	".7z",
	".avif",
	".br",
	".gif",
	".gz",
	".ico",
	".jpeg",
	".jpg",
	".mp3",
	".mp4",
	".png",
	".rar",
	".webm",
	".webp",
	".woff",
	".woff2",
	".zip",
]);

async function walk(dir) {
	const entries = await readdir(dir, { withFileTypes: true });
	const files = [];
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await walk(fullPath)));
		} else if (entry.isFile()) {
			files.push(fullPath);
		}
	}
	return files;
}

function shouldCompress(filePath, size) {
	if (size < minBytes) return false;
	const ext = path.extname(filePath).toLowerCase();
	if (skippedExtensions.has(ext)) return false;
	return compressibleExtensions.has(ext);
}

async function writeIfUseful(targetPath, sourceSize, payload) {
	if (payload.length >= sourceSize) {
		await unlink(targetPath).catch(() => undefined);
		return { written: false, bytes: 0 };
	}
	await mkdir(path.dirname(targetPath), { recursive: true });
	await writeFile(targetPath, payload);
	return { written: true, bytes: payload.length };
}

async function compressFile(filePath) {
	const info = await stat(filePath);
	if (!shouldCompress(filePath, info.size)) return null;
	const input = await readFile(filePath);
	const result = {
		filePath,
		sourceBytes: input.length,
		gzipBytes: 0,
		brotliBytes: 0,
	};
	const relativePath = path.relative(rootDir, filePath);
	const outputBasePath = path.join(outputDir, relativePath);

	if (algorithms.has("gz") || algorithms.has("gzip")) {
		const payload = await gzipAsync(input, { level: 9 });
		const written = await writeIfUseful(`${outputBasePath}.gz`, input.length, payload);
		if (written.written) result.gzipBytes = written.bytes;
	}

	if (algorithms.has("br") || algorithms.has("brotli")) {
		const payload = await brotliAsync(input, {
			params: {
				// 中文注释：静态构建阶段可以使用较高质量，运行时直接读取预压缩产物。
				[zlibConstants.BROTLI_PARAM_QUALITY]: 11,
			},
		});
		const written = await writeIfUseful(`${outputBasePath}.br`, input.length, payload);
		if (written.written) result.brotliBytes = written.bytes;
	}

	return result.gzipBytes || result.brotliBytes ? result : null;
}

async function removeInlineCompressedAssets() {
	if (!cleanInline || rootDir === outputDir) return;
	const files = await walk(rootDir);
	for (const file of files) {
		const ext = path.extname(file).toLowerCase();
		if (ext !== ".br" && ext !== ".gz") continue;
		const sourcePath = file.slice(0, -ext.length);
		const sourceInfo = await stat(sourcePath).catch(() => null);
		if (sourceInfo?.isFile() && shouldCompress(sourcePath, sourceInfo.size)) {
			await unlink(file).catch(() => undefined);
		}
	}
}

async function main() {
	if (cleanOutput) await rm(outputDir, { recursive: true, force: true });
	await mkdir(outputDir, { recursive: true });
	await removeInlineCompressedAssets();
	const files = await walk(rootDir);
	const results = [];
	for (const file of files) {
		const result = await compressFile(file);
		if (result) results.push(result);
	}

	const sourceBytes = results.reduce((sum, item) => sum + item.sourceBytes, 0);
	const gzipBytes = results.reduce((sum, item) => sum + item.gzipBytes, 0);
	const brotliBytes = results.reduce((sum, item) => sum + item.brotliBytes, 0);
	const fmt = (bytes) => `${(bytes / 1024).toFixed(1)}KB`;
	console.log(
		`public 静态预压缩完成: 输出=${path.relative(process.cwd(), outputDir) || "."}, 文件=${results.length}, 原始=${fmt(sourceBytes)}, gzip=${gzipBytes ? fmt(gzipBytes) : "未生成"}, brotli=${brotliBytes ? fmt(brotliBytes) : "未生成"}`,
	);
}

main().catch((error) => {
	console.error("public 静态预压缩失败:", error);
	process.exitCode = 1;
});
