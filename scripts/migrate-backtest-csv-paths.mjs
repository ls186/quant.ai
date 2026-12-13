import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function migrationTarget(root, source) {
 const target = path.resolve(root, path.relative(root, source).replace(/\\/g, '/'));
 const relative = path.relative(path.resolve(root, 'data_cache'), target);
 if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || path.extname(target) !== '.csv') {
  throw new Error(`迁移目标不在 data_cache 内：${source}`);
 }
 return target;
}

export function migrateBacktestCsvPaths(root, execute = false) {
 root = fs.realpathSync(root);
 if (process.platform === 'win32') throw new Error('此脚本须在出现异常文件名的 Linux 服务器运行');
 const files = [];
 function scan(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
   const source = path.join(dir, entry.name);
   if (entry.isDirectory() && (dir !== root || entry.name === 'data_cache')) scan(source);
   if (entry.isFile() && entry.name.includes('\\') && entry.name.endsWith('.csv') && (dir !== root || entry.name.startsWith('data_cache\\'))) files.push(source);
  }
 }
 scan(root);
 const plans = files.map(source => ({ source, target: migrationTarget(root, source), backup: `${source}.legacy-backup` }));
 const targets = new Set();
 // Preflight all paths before modifying any file. Never traverse symlinks or overwrite a target.
 for (const plan of plans) {
  if (targets.has(plan.target) || fs.existsSync(plan.target) || fs.existsSync(plan.backup)) throw new Error(`目标或备份已存在，请人工比较，未覆盖：${plan.target}`);
  targets.add(plan.target);
  let parent = path.dirname(plan.target);
  while (parent !== root) {
   if (fs.existsSync(parent) && (!fs.lstatSync(parent).isDirectory() || fs.lstatSync(parent).isSymbolicLink())) throw new Error(`目标父目录无效：${parent}`);
   parent = path.dirname(parent);
  }
 }
 for (const plan of plans) {
  if (!execute) continue;
  const original = fs.readFileSync(plan.source);
  fs.mkdirSync(path.dirname(plan.target), { recursive: true });
  fs.copyFileSync(plan.source, plan.target, fs.constants.COPYFILE_EXCL);
  if (!original.equals(fs.readFileSync(plan.target)) || !original.equals(fs.readFileSync(plan.source))) throw new Error(`文件在迁移期间发生变化，停止：${plan.source}`);
  fs.renameSync(plan.source, plan.backup);
 }
 return plans;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
 try {
  const execute = process.argv.includes('--execute');
  const rootArg = process.argv.indexOf('--root');
  const root = rootArg < 0 ? process.cwd() : process.argv[rootArg + 1];
  if (!root) throw new Error('--root 需要项目根目录');
  if (execute && !process.argv.includes('--writers-stopped')) throw new Error('先停止回测采集及写入进程，确认后添加 --writers-stopped');
  const plans = migrateBacktestCsvPaths(root, execute);
  console.log(JSON.stringify({ mode: execute ? 'migrated' : 'dry-run', files: plans }, null, 2));
 } catch (error) { console.error(error.message); process.exitCode = 1; }
}
