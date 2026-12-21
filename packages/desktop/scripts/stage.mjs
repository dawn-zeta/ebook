import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const tauriDir = path.join(desktopDir, 'src-tauri');
const resDir = path.join(tauriDir, 'resources');
const appDir = path.join(resDir, 'app');
const webDist = path.join(repoRoot, 'packages/web/dist');
const hostDir = path.join(repoRoot, 'packages/host');

function fail(msg) {
  console.error(`[stage] ${msg}`);
  process.exit(1);
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(p);
    else if (entry.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

if (!fs.existsSync(path.join(webDist, 'index.html'))) {
  fail('未找到前端构建产物 packages/web/dist，请先执行 npm run build');
}

const hostPkg = JSON.parse(fs.readFileSync(path.join(hostDir, 'package.json'), 'utf8'));
if (!hostPkg.dependencies) fail('packages/host/package.json 缺少 dependencies');

if (!fs.existsSync(path.join(tauriDir, 'icons', 'icon.ico'))) {
  const icon = spawnSync(process.execPath, [path.join(here, 'gen-icon.mjs')], { stdio: 'inherit' });
  if (icon.status !== 0) fail('生成应用图标失败');
}

console.log('[stage] 清理并准备资源目录…');
fs.rmSync(resDir, { recursive: true, force: true });
fs.mkdirSync(path.join(resDir, 'node'), { recursive: true });

console.log('[stage] 复制 Node 运行时（node.exe）…');
fs.copyFileSync(process.execPath, path.join(resDir, 'node', 'node.exe'));

console.log('[stage] 复制宿主与 SDK 源码…');
fs.cpSync(path.join(hostDir, 'src'), path.join(appDir, 'packages/host/src'), { recursive: true });
fs.cpSync(path.join(repoRoot, 'packages/sdk/src'), path.join(appDir, 'packages/sdk/src'), { recursive: true });
fs.writeFileSync(
  path.join(appDir, 'packages/host/package.json'),
  JSON.stringify({ name: '@ebook/host', version: hostPkg.version, private: true, type: 'module' }, null, 2),
);

console.log('[stage] 安装宿主生产依赖（仅 dependencies）…');
const depStage = fs.mkdtempSync(path.join(os.tmpdir(), 'ebook-host-deps-'));
try {
  fs.writeFileSync(
    path.join(depStage, 'package.json'),
    JSON.stringify({ name: 'ebook-host-deps', version: '0.0.0', private: true, dependencies: hostPkg.dependencies }, null, 2),
  );
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const install = spawnSync(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: depStage,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (install.status !== 0) fail('安装宿主生产依赖失败');
  fs.cpSync(path.join(depStage, 'node_modules'), path.join(appDir, 'node_modules'), { recursive: true });
} finally {
  fs.rmSync(depStage, { recursive: true, force: true });
}

const required = [
  'node_modules/esbuild/package.json',
  'node_modules/@esbuild/win32-x64/esbuild.exe',
  'node_modules/quickjs-emscripten/package.json',
  'node_modules/@jitl/quickjs-wasmfile-release-asyncify/dist/emscripten-module.wasm',
  'node_modules/playwright-core/package.json',
];
for (const rel of required) {
  if (!fs.existsSync(path.join(appDir, rel))) fail(`依赖暂存缺失：${rel}`);
}

console.log('[stage] 复制前端构建产物…');
fs.cpSync(webDist, path.join(resDir, 'web'), { recursive: true });

console.log('[stage] 复制内置书源种子数据…');
for (const sub of ['plugins', 'rules', 'portals']) {
  const src = path.join(repoRoot, 'data', sub);
  if (!fs.existsSync(src)) fail(`缺少内置书源目录 data/${sub}`);
  fs.cpSync(src, path.join(resDir, 'seed', sub), { recursive: true });
}

for (const part of ['node', 'app', 'web', 'seed']) {
  console.log(`[stage]   resources/${part}: ${mb(dirSize(path.join(resDir, part)))}`);
}
console.log(`[stage] 完成，资源总计 ${mb(dirSize(resDir))} -> ${resDir}`);
