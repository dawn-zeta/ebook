import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export type BrowserSource = 'env' | 'custom' | 'detected';

export interface BrowserCandidate {
  id: string;
  name: string;
  path: string;
  source: BrowserSource;
}

export interface DetectBrowserOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  customPath?: string;
}

export interface DetectBrowserResult {
  candidates: BrowserCandidate[];
  warnings: string[];
}

interface KnownBrowser {
  id: string;
  name: string;
  /** Windows 可执行文件名（同时用于注册表 exe 名匹配） */
  winExeNames: string[];
  /** Windows 常见安装目录，相对 Program Files / LocalAppData 等基准目录 */
  winDirs: string[];
  macPaths?: string[];
  linuxCommands?: string[];
}

const KNOWN_BROWSERS: KnownBrowser[] = [
  {
    id: 'msedge',
    name: 'Microsoft Edge',
    winExeNames: ['msedge.exe'],
    winDirs: [
      'Microsoft\\Edge\\Application\\msedge.exe',
      'Microsoft\\Edge Beta\\Application\\msedge.exe',
      'Microsoft\\Edge Dev\\Application\\msedge.exe',
    ],
    macPaths: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    linuxCommands: ['microsoft-edge', 'microsoft-edge-stable'],
  },
  {
    id: 'chrome',
    name: 'Google Chrome',
    winExeNames: ['chrome.exe'],
    winDirs: [
      'Google\\Chrome\\Application\\chrome.exe',
      'Google\\Chrome Beta\\Application\\chrome.exe',
      'Google\\Chrome Dev\\Application\\chrome.exe',
    ],
    macPaths: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    linuxCommands: ['google-chrome', 'google-chrome-stable'],
  },
  {
    id: 'chromium',
    name: 'Chromium',
    winExeNames: ['chromium.exe', 'chrome.exe'],
    winDirs: ['Chromium\\Application\\chrome.exe'],
    macPaths: ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
    linuxCommands: ['chromium', 'chromium-browser'],
  },
  {
    id: '360chromex',
    name: '360 极速浏览器 X',
    winExeNames: ['360chromex.exe'],
    winDirs: ['360ChromeX\\Chrome\\Application\\360ChromeX.exe'],
    linuxCommands: ['browser360-cn-stable'],
  },
  {
    id: '360chrome',
    name: '360 极速浏览器',
    winExeNames: ['360chrome.exe'],
    winDirs: ['360Chrome\\Chrome\\Application\\360chrome.exe'],
  },
  {
    id: '360se',
    name: '360 安全浏览器',
    winExeNames: ['360se.exe', '360se6.exe'],
    winDirs: [
      '360\\360se6\\Application\\360se.exe',
      '360\\360Safe\\360se6\\Application\\360se.exe',
      '360se6\\Application\\360se.exe',
    ],
  },
  {
    id: 'qq',
    name: 'QQ 浏览器',
    winExeNames: ['qqbrowser.exe'],
    winDirs: [
      'Tencent\\QQBrowser\\QQBrowser.exe',
      'Tencent\\QQBrowser\\Application\\QQBrowser.exe',
    ],
    macPaths: ['/Applications/QQBrowser.app/Contents/MacOS/QQBrowser'],
  },
  {
    id: 'sogou',
    name: '搜狗浏览器',
    winExeNames: ['sogouexplorer.exe'],
    winDirs: [
      'SogouExplorer\\SogouExplorer.exe',
      'Sogou\\SogouExplorer\\SogouExplorer.exe',
      'SogouExplorer\\Application\\SogouExplorer.exe',
    ],
  },
  {
    id: 'quark',
    name: '夸克浏览器',
    winExeNames: ['quark.exe'],
    winDirs: [
      'Quark\\Quark.exe',
      'Quark\\Application\\Quark.exe',
      'QuarkPC\\Quark.exe',
      'Quark\\QuarkPC\\Quark.exe',
    ],
    macPaths: ['/Applications/Quark.app/Contents/MacOS/Quark'],
  },
  {
    id: 'qianwen',
    name: '千问',
    winExeNames: ['qianwen.exe', 'new_qianwen.exe', 'qianwen_proxy.exe'],
    winDirs: ['QianwenApp\\qianwen.exe', 'QianwenApp\\Application\\qianwen.exe'],
  },
  {
    id: 'huawei',
    name: '华为浏览器',
    winExeNames: ['huaweibrowser.exe'],
    winDirs: [
      'Huawei\\HuaweiBrowser\\HuaweiBrowser.exe',
      'Huawei\\HuaweiBrowser\\Application\\HuaweiBrowser.exe',
    ],
  },
  {
    id: 'lenovo',
    name: '联想浏览器',
    winExeNames: ['lenovobrowser.exe', 'slbrowser.exe'],
    winDirs: [
      'Lenovo\\LenovoBrowser\\LenovoBrowser.exe',
      'Lenovo\\LenovoBrowser\\Application\\LenovoBrowser.exe',
      'SLBrowser\\SLBrowser.exe',
    ],
  },
  {
    id: 'uc',
    name: 'UC 浏览器',
    winExeNames: ['ucbrowser.exe'],
    winDirs: [
      'UCBrowser\\UCBrowser.exe',
      'UCBrowser\\Application\\UCBrowser.exe',
      'UCBrowser\\Application\\UCBrowserApp.exe',
    ],
  },
  {
    id: '2345',
    name: '2345 加速浏览器',
    winExeNames: ['2345explorer.exe'],
    winDirs: [
      '2345Soft\\2345Explorer\\2345Explorer.exe',
      '2345Explorer\\2345Explorer.exe',
    ],
  },
  {
    id: 'maxthon',
    name: '傲游浏览器',
    winExeNames: ['maxthon.exe'],
    winDirs: [
      'Maxthon\\Maxthon.exe',
      'Maxthon5\\Maxthon.exe',
      'Maxthon\\Application\\Maxthon.exe',
    ],
  },
  {
    id: 'liebao',
    name: '猎豹浏览器',
    winExeNames: ['liebao.exe'],
    winDirs: [
      'liebao\\liebao.exe',
      'Kingsoft\\liebao\\liebao.exe',
      'liebao\\Application\\liebao.exe',
    ],
  },
  {
    id: 'baidu',
    name: '百度浏览器',
    winExeNames: ['baidubrowser.exe'],
    winDirs: [
      'Baidu\\BaiduBrowser\\BaiduBrowser.exe',
      'Baidu\\BaiduBrowser\\Application\\BaiduBrowser.exe',
    ],
  },
  {
    id: '115',
    name: '115 浏览器',
    winExeNames: ['115browser.exe'],
    winDirs: ['115Browser\\115Browser.exe', '115\\115Browser\\115Browser.exe'],
  },
  {
    id: 'brave',
    name: 'Brave',
    winExeNames: ['brave.exe'],
    winDirs: ['BraveSoftware\\Brave-Browser\\Application\\brave.exe'],
    macPaths: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
    linuxCommands: ['brave-browser', 'brave'],
  },
  {
    id: 'vivaldi',
    name: 'Vivaldi',
    winExeNames: ['vivaldi.exe'],
    winDirs: ['Vivaldi\\Application\\vivaldi.exe'],
    macPaths: ['/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'],
    linuxCommands: ['vivaldi', 'vivaldi-stable'],
  },
  {
    id: 'opera',
    name: 'Opera',
    winExeNames: ['opera.exe'],
    winDirs: ['Programs\\Opera\\opera.exe', 'Opera\\opera.exe'],
    macPaths: ['/Applications/Opera.app/Contents/MacOS/Opera'],
    linuxCommands: ['opera'],
  },
  {
    id: 'yandex',
    name: 'Yandex Browser',
    winExeNames: ['browser.exe'],
    winDirs: ['Yandex\\YandexBrowser\\Application\\browser.exe'],
    macPaths: ['/Applications/Yandex.app/Contents/MacOS/Yandex'],
    linuxCommands: ['yandex-browser', 'yandex-browser-stable'],
  },
  {
    id: 'arc',
    name: 'Arc',
    winExeNames: ['arc.exe'],
    winDirs: ['Programs\\Arc\\Arc.exe', 'Arc\\Arc.exe'],
    macPaths: ['/Applications/Arc.app/Contents/MacOS/Arc'],
  },
];

const NON_CHROMIUM_EXES = new Set([
  'firefox.exe',
  'iexplore.exe',
  'waterfox.exe',
  'palemoon.exe',
  'librewolf.exe',
  'tor.exe',
  'seamonkey.exe',
  'netscape.exe',
  'mozilla.exe',
  'k-meleon.exe',
]);

const AMBIGUOUS_EXES = new Set(['chrome.exe', 'browser.exe']);

function safeIsFile(filePath: string): boolean {
  if (!filePath) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function expandEnvVars(value: string, env: NodeJS.ProcessEnv): string {
  let out = value.replace(/%([^%]+)%/g, (match, name: string) => {
    const v = env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()];
    return typeof v === 'string' ? v : match;
  });
  if (out === '~' || out.startsWith('~/') || out.startsWith('~\\')) {
    const home = env.HOME || env.USERPROFILE;
    if (home) out = path.join(home, out.slice(1));
  }
  return stripQuotes(out);
}

function pathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function decodeRegBuffer(buf: Buffer): string {
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

function runReg(args: string[], env: NodeJS.ProcessEnv): string {
  try {
    const buf = execFileSync('reg', ['query', ...args], {
      encoding: 'buffer',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    });
    return decodeRegBuffer(buf);
  } catch {
    return '';
  }
}

function parseCommandExe(raw: string, env: NodeJS.ProcessEnv): string | null {
  const value = raw.trim();
  if (!value) return null;
  let exe: string;
  if (value.startsWith('"')) {
    const end = value.indexOf('"', 1);
    exe = end > 1 ? value.slice(1, end) : value.slice(1);
  } else {
    const m = value.match(/^(.+?\.exe)(?=$|[\s,])/i);
    exe = m ? m[1] : value.split(/\s+/)[0];
  }
  exe = expandEnvVars(exe.trim(), env);
  if (!exe) return null;
  if (!/\.exe$/i.test(exe)) return null;
  return exe;
}

const REG_VALUE_RE = /^\s+(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/;

function isDefaultValueLabel(label: string): boolean {
  const l = label.trim().toLowerCase();
  return l === '(默认)' || l === '(default)' || l === '';
}

function collectRegistryPaths(env: NodeJS.ProcessEnv): {
  appPaths: Map<string, string>;
  startMenu: Map<string, { command?: string; appName?: string }>;
} {
  const appPaths = new Map<string, string>();
  const startMenu = new Map<string, { command?: string; appName?: string }>();

  const appPathRoots = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  ];
  for (const root of appPathRoots) {
    const output = runReg([root, '/s'], env);
    if (!output) continue;
    const rootLower = root.toLowerCase();
    let currentExe = '';
    for (const rawLine of output.split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      if (!/^\s/.test(rawLine)) {
        const line = rawLine.trim();
        if (line.toLowerCase().startsWith(rootLower + '\\')) {
          currentExe = line.slice(root.length + 1).split('\\')[0].toLowerCase();
        } else {
          currentExe = '';
        }
        continue;
      }
      if (!currentExe) continue;
      const m = rawLine.match(REG_VALUE_RE);
      if (!m || !isDefaultValueLabel(m[1])) continue;
      const exe = parseCommandExe(m[2], env);
      if (!exe) continue;
      if (path.basename(exe).toLowerCase() !== currentExe) continue;
      if (!appPaths.has(currentExe)) appPaths.set(currentExe, exe);
    }
  }

  const startRoots = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Clients\\StartMenuInternet',
    'HKEY_CURRENT_USER\\SOFTWARE\\Clients\\StartMenuInternet',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Clients\\StartMenuInternet',
  ];
  for (const root of startRoots) {
    const output = runReg([root, '/s'], env);
    if (!output) continue;
    const rootLower = root.toLowerCase();
    let relative = '';
    for (const rawLine of output.split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      if (!/^\s/.test(rawLine)) {
        const line = rawLine.trim();
        if (line.toLowerCase().startsWith(rootLower + '\\')) {
          relative = line.slice(root.length + 1);
        } else {
          relative = '';
        }
        continue;
      }
      if (!relative) continue;
      const m = rawLine.match(REG_VALUE_RE);
      if (!m) continue;
      const parts = relative.split('\\');
      const subkey = parts[0];
      if (!subkey) continue;
      const lowerParts = parts.map((p) => p.toLowerCase());
      const entry = startMenu.get(subkey) ?? {};
      if (
        lowerParts.length === 4 &&
        lowerParts[1] === 'shell' &&
        lowerParts[2] === 'open' &&
        lowerParts[3] === 'command'
      ) {
        if (isDefaultValueLabel(m[1]) && !entry.command) entry.command = m[2];
      } else if (
        lowerParts.length === 2 &&
        lowerParts[1] === 'capabilities' &&
        m[1].toLowerCase() === 'applicationname' &&
        !entry.appName
      ) {
        entry.appName = m[2];
      }
      startMenu.set(subkey, entry);
    }
  }

  return { appPaths, startMenu };
}

function resolveKnownBrowser(
  exePath: string,
  exeMap: Map<string, KnownBrowser>,
  byId: Map<string, KnownBrowser>,
): KnownBrowser | undefined {
  const base = path.basename(exePath).toLowerCase();
  if (base === 'chrome.exe') {
    if (/[\\/]chromium[\\/]/i.test(exePath)) return byId.get('chromium');
    return byId.get('chrome');
  }
  if (base === 'browser.exe') {
    if (/yandexbrowser|[\\/]yandex[\\/]/i.test(exePath)) return byId.get('yandex');
    return undefined;
  }
  return exeMap.get(base);
}

function windowsBaseDirs(env: NodeJS.ProcessEnv): string[] {
  const bases: Array<string | undefined> = [
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.LOCALAPPDATA,
    env.APPDATA,
  ];
  const local = env.LOCALAPPDATA;
  if (local) bases.push(path.join(local, 'Programs'));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const base of bases) {
    if (!base) continue;
    const key = pathKey(base);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(base);
  }
  return out;
}

function autoDetectWindows(
  env: NodeJS.ProcessEnv,
  warnings: string[],
): { ordered: BrowserCandidate[]; unknown: BrowserCandidate[] } {
  const exeMap = new Map<string, KnownBrowser>();
  const byId = new Map<string, KnownBrowser>();
  for (const browser of KNOWN_BROWSERS) {
    byId.set(browser.id, browser);
    for (const exe of browser.winExeNames) {
      const lower = exe.toLowerCase();
      if (AMBIGUOUS_EXES.has(lower)) continue;
      if (!exeMap.has(lower)) exeMap.set(lower, browser);
    }
  }

  const found = new Map<string, string[]>();
  const addFound = (id: string, exePath: string) => {
    const list = found.get(id) ?? [];
    list.push(exePath);
    found.set(id, list);
  };

  const bases = windowsBaseDirs(env);
  for (const browser of KNOWN_BROWSERS) {
    for (const rel of browser.winDirs) {
      for (const base of bases) {
        const exePath = path.join(base, rel);
        if (safeIsFile(exePath)) addFound(browser.id, path.normalize(exePath));
      }
    }
  }

  let registryData: ReturnType<typeof collectRegistryPaths> = {
    appPaths: new Map(),
    startMenu: new Map(),
  };
  try {
    registryData = collectRegistryPaths(env);
  } catch (err) {
    warnings.push(`读取 Windows 注册表浏览器登记信息失败：${(err as Error).message}`);
  }

  for (const exeRaw of registryData.appPaths.values()) {
    const exePath = parseCommandExe(exeRaw, env);
    if (!exePath || !safeIsFile(exePath)) continue;
    const known = resolveKnownBrowser(exePath, exeMap, byId);
    if (!known) continue;
    if (known.id === 'chrome' && path.basename(exePath).toLowerCase() !== 'chrome.exe') continue;
    addFound(known.id, path.normalize(exePath));
  }

  const unknown: BrowserCandidate[] = [];
  for (const [subkey, entry] of registryData.startMenu) {
    if (!entry.command) continue;
    const exePath = parseCommandExe(entry.command, env);
    if (!exePath || !safeIsFile(exePath)) continue;
    const base = path.basename(exePath).toLowerCase();
    if (NON_CHROMIUM_EXES.has(base)) continue;
    const known = resolveKnownBrowser(exePath, exeMap, byId);
    if (known) {
      addFound(known.id, path.normalize(exePath));
      continue;
    }
    unknown.push({
      id: `registered-${subkey}`,
      name: entry.appName?.trim() || subkey,
      path: path.normalize(exePath),
      source: 'detected',
    });
  }

  const ordered: BrowserCandidate[] = [];
  const seen = new Set<string>();
  const pushCandidate = (c: BrowserCandidate) => {
    const key = pathKey(c.path);
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(c);
  };
  for (const browser of KNOWN_BROWSERS) {
    for (const exePath of found.get(browser.id) ?? []) {
      if (!safeIsFile(exePath)) continue;
      pushCandidate({ id: browser.id, name: browser.name, path: exePath, source: 'detected' });
    }
  }
  for (const candidate of unknown) pushCandidate(candidate);
  return { ordered, unknown };
}

function autoDetectMac(env: NodeJS.ProcessEnv): BrowserCandidate[] {
  const bases = ['/Applications'];
  const home = env.HOME;
  if (home) bases.push(path.join(home, 'Applications'));
  const ordered: BrowserCandidate[] = [];
  const seen = new Set<string>();
  for (const browser of KNOWN_BROWSERS) {
    for (const abs of browser.macPaths ?? []) {
      const appRelative = abs.replace(/^\/Applications\//, '');
      for (const base of bases) {
        const exePath = path.join(base, appRelative);
        if (!safeIsFile(exePath)) continue;
        const key = pathKey(exePath);
        if (seen.has(key)) continue;
        seen.add(key);
        ordered.push({ id: browser.id, name: browser.name, path: exePath, source: 'detected' });
      }
    }
  }
  return ordered;
}

function autoDetectLinux(env: NodeJS.ProcessEnv): BrowserCandidate[] {
  const pathDirs = (env.PATH || '').split(':').filter(Boolean);
  const ordered: BrowserCandidate[] = [];
  const seen = new Set<string>();
  for (const browser of KNOWN_BROWSERS) {
    for (const cmd of browser.linuxCommands ?? []) {
      for (const dir of pathDirs) {
        const exePath = path.join(dir, cmd);
        if (!safeIsFile(exePath)) continue;
        const key = pathKey(exePath);
        if (seen.has(key)) continue;
        seen.add(key);
        ordered.push({ id: browser.id, name: browser.name, path: exePath, source: 'detected' });
      }
    }
  }
  return ordered;
}

function describeCandidate(
  exePath: string,
  source: BrowserSource,
  platform: NodeJS.Platform,
): BrowserCandidate {
  const exeName = path.basename(exePath).replace(/\.exe$/i, '');
  if (platform === 'win32') {
    const byId = new Map(KNOWN_BROWSERS.map((b) => [b.id, b]));
    const exeMap = new Map<string, KnownBrowser>();
    for (const b of KNOWN_BROWSERS) {
      for (const exe of b.winExeNames) {
        const lower = exe.toLowerCase();
        if (AMBIGUOUS_EXES.has(lower)) continue;
        if (!exeMap.has(lower)) exeMap.set(lower, b);
      }
    }
    const known = resolveKnownBrowser(exePath, exeMap, byId);
    if (known) return { id: known.id, name: known.name, path: exePath, source };
  }
  return { id: source === 'custom' ? 'custom' : 'env', name: exeName || '浏览器', path: exePath, source };
}

export function resolveBrowserExecutable(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  const expanded = expandEnvVars(raw, env);
  if (!expanded) return '';
  return path.resolve(expanded);
}

export function detectBrowserCandidates(options: DetectBrowserOptions = {}): DetectBrowserResult {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const warnings: string[] = [];
  const candidates: BrowserCandidate[] = [];
  const seen = new Set<string>();

  const pushExplicit = (rawPath: string | undefined, source: 'env' | 'custom', label: string) => {
    if (!rawPath || !rawPath.trim()) return;
    const exePath = resolveBrowserExecutable(rawPath, env);
    if (!exePath || !safeIsFile(exePath)) {
      warnings.push(`${label}指定的浏览器不存在或不是文件：${stripQuotes(rawPath)}（已继续自动检测其他浏览器）`);
      return;
    }
    const normalized = path.normalize(exePath);
    const key = pathKey(normalized);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(describeCandidate(normalized, source, platform));
  };

  pushExplicit(env.EBOOK_BROWSER_PATH, 'env', '环境变量 EBOOK_BROWSER_PATH ');
  pushExplicit(options.customPath, 'custom', '自定义浏览器路径');

  let auto: BrowserCandidate[] = [];
  if (platform === 'win32') {
    auto = autoDetectWindows(env, warnings).ordered;
  } else if (platform === 'darwin') {
    auto = autoDetectMac(env);
  } else if (platform === 'linux') {
    auto = autoDetectLinux(env);
  }

  for (const candidate of auto) {
    const key = pathKey(candidate.path);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }

  return { candidates, warnings };
}
