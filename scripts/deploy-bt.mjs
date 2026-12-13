#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULTS = {
  user: "root",
  port: "22",
  remoteRoot: "/www/wwwroot/nof1",
  pm2Name: "nof1",
  upload: "dist,public",
  restartMode: "ssh",
  restartCommand: "pm2 restart nof1 --update-env",
  remoteOwner: "",
};

function parseArgs(argv) {
  const args = { ...DEFAULTS };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw.startsWith("--")) {
      throw new Error(`未知参数：${raw}`);
    }

    const [key, inlineValue] = raw.slice(2).split("=", 2);
    const value = inlineValue ?? argv[index + 1];

    switch (key) {
      case "host":
      case "user":
      case "port":
      case "key":
      case "remote-root":
      case "pm2-name":
      case "upload":
      case "restart-mode":
      case "restart-command":
      case "remote-owner":
      case "bt-panel-url":
      case "bt-api-key":
      case "bt-restart-path":
      case "bt-restart-data-json":
        if (inlineValue === undefined) index += 1;
        args[toCamelCase(key)] = value;
        break;
      case "skip-build":
      case "force-restart":
      case "no-restart":
        args[toCamelCase(key)] = true;
        break;
      default:
        throw new Error(`未知参数：--${key}`);
    }
  }

  if (!args.host) {
    throw new Error("缺少 ECS 地址，请传入 --host <ip或域名>");
  }

  return args;
}

function toCamelCase(value) {
  return value.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    stdio: options.capture ? "pipe" : "inherit",
    encoding: "utf8",
    shell: false,
  });

  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${command} 执行失败${output ? `：${output}` : ""}`);
  }

  return result.stdout?.trim() ?? "";
}

function collectFiles(root, paths) {
  const files = [];

  for (const item of paths) {
    const target = join(root, item);
    if (!existsSync(target)) {
      throw new Error(`缺少发布目录或文件：${item}`);
    }

    walk(target, files);
  }

  return files.sort((left, right) => left.localeCompare(right));
}

function walk(target, files) {
  const stats = statSync(target);

  if (stats.isDirectory()) {
    for (const child of readdirSync(target)) {
      walk(join(target, child), files);
    }
    return;
  }

  if (stats.isFile()) {
    files.push(target);
  }
}

function getReleaseHash(root, paths) {
  const hash = createHash("sha256");

  for (const file of collectFiles(root, paths)) {
    const rel = relative(root, file).replaceAll("\\", "/");
    const fileHash = createHash("sha256").update(readFileSync(file)).digest("hex");
    hash.update(`${rel} ${statSync(file).size} ${fileHash}\n`);
  }

  return hash.digest("hex");
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function getSshBaseArgs(args) {
  const baseArgs = [];

  if (args.key) {
    baseArgs.push("-i", args.key);
  }

  baseArgs.push("-p", args.port);
  return baseArgs;
}

function getScpBaseArgs(args) {
  const baseArgs = [];

  if (args.key) {
    baseArgs.push("-i", args.key);
  }

  baseArgs.push("-P", args.port);
  return baseArgs;
}

function ssh(args, remoteCommand, options = {}) {
  const target = `${args.user}@${args.host}`;
  return run("ssh", [...getSshBaseArgs(args), target, remoteCommand], options);
}

function scp(args, localPath, remotePath) {
  const target = `${args.user}@${args.host}:${remotePath}`;
  run("scp", [...getScpBaseArgs(args), localPath, target]);
}

async function callBtApi(args) {
  if (!args.btPanelUrl || !args.btApiKey || !args.btRestartPath) {
    throw new Error("restart-mode=bt 需要传入 --bt-panel-url、--bt-api-key、--bt-restart-path");
  }

  const requestTime = Math.floor(Date.now() / 1000).toString();
  const keyHash = createHash("md5").update(args.btApiKey).digest("hex");
  const requestToken = createHash("md5").update(`${requestTime}${keyHash}`).digest("hex");
  const extraData = args.btRestartDataJson ? JSON.parse(args.btRestartDataJson) : {};
  const body = new URLSearchParams({
    request_time: requestTime,
    request_token: requestToken,
    ...extraData,
  });

  const panelUrl = args.btPanelUrl.replace(/\/$/, "");
  const restartPath = args.btRestartPath.startsWith("/") ? args.btRestartPath : `/${args.btRestartPath}`;
  const response = await fetch(`${panelUrl}${restartPath}`, {
    method: "POST",
    body,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`宝塔 API 请求失败：HTTP ${response.status} ${text}`);
  }

  console.log(`宝塔 API 返回：${text}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const normalizedRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const uploadItems = args.upload.split(",").map((item) => item.trim()).filter(Boolean);

  if (uploadItems.length === 0) {
    throw new Error("发布列表不能为空，请传入 --upload dist,public");
  }

  for (const item of uploadItems) {
    if (item.startsWith("/") || item.includes("..") || item.includes("\\")) {
      throw new Error(`发布路径只能是项目内的相对路径：${item}`);
    }
  }

  process.chdir(normalizedRoot);

  if (!args.skipBuild) {
    console.log("开始构建 dist...");
    run("npm", ["run", "build"]);
  }

  const releaseHash = getReleaseHash(normalizedRoot, uploadItems);
  const deployDir = join(normalizedRoot, "dist", "deploy");
  const packageName = `nof1-${Date.now()}.tgz`;
  const packagePath = join(deployDir, packageName);
  const remotePackagePath = `/tmp/${packageName}`;
  const remoteHashPath = `${args.remoteRoot}/.deploy/release.sha256`;

  mkdirSync(deployDir, { recursive: true });
  if (existsSync(packagePath)) {
    rmSync(packagePath, { force: true });
  }

  console.log(`本次发布哈希：${releaseHash}`);
  ssh(args, `mkdir -p ${shellQuote(args.remoteRoot)} ${shellQuote(`${args.remoteRoot}/.deploy`)}`);

  const remoteHash = ssh(args, `test -f ${shellQuote(remoteHashPath)} && cat ${shellQuote(remoteHashPath)} || true`, {
    capture: true,
  });

  const changed = remoteHash.trim() !== releaseHash;
  if (!changed && !args.forceRestart) {
    console.log("远程文件未变化，跳过上传和重启。");
    return;
  }

  if (changed) {
    console.log(`开始打包：${uploadItems.join(", ")}`);
    run("tar", ["-czf", packagePath, ...uploadItems]);

    console.log(`上传部署包到 ECS：${remotePackagePath}`);
    scp(args, packagePath, remotePackagePath);

    console.log(`覆盖解压到：${args.remoteRoot}`);
    const removeTargets = uploadItems.map((item) => shellQuote(`${args.remoteRoot}/${item}`)).join(" ");
    const ownerCommand = args.remoteOwner
      ? `chown -R ${shellQuote(args.remoteOwner)} ${removeTargets}`
      : "true";
    const extractCommand = [
      `mkdir -p ${shellQuote(args.remoteRoot)}`,
      `rm -rf -- ${removeTargets}`,
      `tar -xzf ${shellQuote(remotePackagePath)} -C ${shellQuote(args.remoteRoot)}`,
      ownerCommand,
      `printf %s ${shellQuote(releaseHash)} > ${shellQuote(remoteHashPath)}`,
      `rm -f ${shellQuote(remotePackagePath)}`,
    ].join(" && ");
    ssh(args, extractCommand);
  }

  if (args.noRestart) {
    console.log("已按参数跳过服务重启。");
    return;
  }

  if (args.restartMode === "bt") {
    console.log("通过宝塔 API 重启 Node 服务...");
    await callBtApi(args);
  } else {
    const restartCommand = args.restartCommand.replaceAll("{name}", args.pm2Name);
    console.log(`通过 SSH 执行重启命令：${restartCommand}`);
    ssh(args, restartCommand);
  }

  console.log("自动化部署完成。");
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
