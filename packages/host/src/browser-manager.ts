import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import type { SourceManifest } from '../../sdk/src/index.ts';
import { BROWSER_CONFIG_PATH, PROFILE_DIR } from './config.ts';
import { getSourcePolicyOverride, policyForSource } from './policy.ts';
import { SourceError } from './errors.ts';
import { assertUrlAllowed, hostMatchesDomain, isReadHostAllowed } from './url-safety.ts';
import {
  detectBrowserCandidates,
  resolveBrowserExecutable,
  type BrowserCandidate,
  type BrowserSource,
  type DetectBrowserResult,
} from './browser-detect.ts';

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly?: boolean;
  secure?: boolean;
}

export interface BrowserCandidateInfo extends BrowserCandidate {
  failed?: boolean;
}

export interface BrowserAvailability {
  available: boolean;
  channel?: string;
  name?: string;
  path?: string;
  message: string;
  candidates: BrowserCandidateInfo[];
  customPath?: string;
  warnings: string[];
  note?: string;
  lastError?: string;
}

export interface BrowserInfo {
  channel?: string;
  name?: string;
  executablePath: string;
}

export interface BrowserManagerOptions {
  detect?: () => DetectBrowserResult;
  configPath?: string;
}

interface ActiveVisible {
  sourceId: string;
  purpose: 'login' | 'reader';
  context: BrowserContext;
  openedAt: number;
  timer?: NodeJS.Timeout;
}

interface LaunchFailure {
  at: number;
  message: string;
}

const VISIBLE_WINDOW_TTL_MS = 15 * 60 * 1000;
const FAILURE_BACKOFF_MS = 60 * 1000;

function normalizedKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function summarizeLaunchError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:browserType\.\w+:\s*)?/, '').trim())
    .filter(Boolean);
  const text = lines.length > 0 ? lines.join(' ') : '未知错误';
  return text.length > 220 ? `${text.slice(0, 220)}…` : text;
}

export class BrowserManager {
  private activeVisible: ActiveVisible | null = null;
  private profileLocks = new Map<string, Promise<unknown>>();
  private detection: DetectBrowserResult | null = null;
  private customPath: string | null | undefined;
  private configWarning: string | null = null;
  private failures = new Map<string, LaunchFailure>();
  private activePath: string | null = null;
  private lastNote: string | null = null;
  private readonly detectFn?: () => DetectBrowserResult;
  private readonly configPath: string;

  constructor(options: BrowserManagerOptions = {}) {
    this.detectFn = options.detect;
    this.configPath = options.configPath ?? BROWSER_CONFIG_PATH;
  }

  private ensureConfigLoaded(): void {
    if (this.customPath !== undefined) return;
    this.customPath = null;
    this.configWarning = null;
    if (this.detectFn) return;
    try {
      if (!fs.existsSync(this.configPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as { executablePath?: unknown };
      if (typeof raw.executablePath === 'string' && raw.executablePath.trim()) {
        const resolved = resolveBrowserExecutable(raw.executablePath);
        if (resolved) this.customPath = resolved;
      }
    } catch {
      this.configWarning = `自定义浏览器配置文件无法解析，已忽略：${this.configPath}`;
    }
  }

  private getDetection(): DetectBrowserResult {
    if (this.detection) return this.detection;
    this.ensureConfigLoaded();
    let result: DetectBrowserResult;
    if (this.detectFn) {
      result = this.detectFn();
    } else {
      result = detectBrowserCandidates({ customPath: this.customPath ?? undefined });
    }
    const warnings = [...(this.configWarning ? [this.configWarning] : []), ...(result.warnings ?? [])];
    this.detection = {
      candidates: Array.isArray(result.candidates) ? result.candidates : [],
      warnings,
    };
    return this.detection;
  }

  private resetCaches(): void {
    this.detection = null;
    this.failures.clear();
    this.activePath = null;
    this.lastNote = null;
  }

  private isFreshFailure(filePath: string, now: number): boolean {
    const failure = this.failures.get(normalizedKey(filePath));
    return Boolean(failure && now - failure.at < FAILURE_BACKOFF_MS);
  }

  getBrowserInfo(): BrowserInfo | null {
    const avail = this.availability();
    if (!avail.available || !avail.path) return null;
    return { channel: avail.channel, name: avail.name, executablePath: avail.path };
  }

  availability(): BrowserAvailability {
    const detection = this.getDetection();
    const now = Date.now();
    const candidates: BrowserCandidateInfo[] = detection.candidates.map((c) => {
      const failed = this.isFreshFailure(c.path, now) || undefined;
      return { ...c, failed };
    });
    const base = {
      candidates,
      customPath: this.customPath ?? undefined,
      warnings: detection.warnings,
    };
    if (detection.candidates.length === 0) {
      return {
        ...base,
        available: false,
        message:
          '未检测到可用的 Chromium 内核浏览器。规则/插件书源、内置阅读与静态在线阅读不受影响；门户检索、登录窗口和需要脚本渲染的在线阅读会暂时跳过或给出提示。请安装任意 Chromium 内核浏览器（如 Edge、Chrome、360、QQ、搜狗、夸克、千问、2345、UC、傲游、Brave、Vivaldi、Opera 等），或在下方填写浏览器可执行文件路径。',
      };
    }
    const usable = detection.candidates.filter((c) => !this.isFreshFailure(c.path, now));
    if (usable.length === 0) {
      let latest: LaunchFailure | undefined;
      for (const candidate of detection.candidates) {
        const failure = this.failures.get(normalizedKey(candidate.path));
        if (failure && (!latest || failure.at > latest.at)) latest = failure;
      }
      const errMsg = latest?.message || '未知错误';
      const first = detection.candidates[0];
      return {
        ...base,
        available: false,
        channel: first.id,
        name: first.name,
        path: first.path,
        lastError: errMsg,
        message: `已检测到 ${detection.candidates.length} 个浏览器，但启动失败：${errMsg}。规则/插件书源、内置阅读与静态在线阅读仍可正常使用；请尝试修复或安装其他 Chromium 内核浏览器，或在下方修改自定义浏览器路径后点击“重新检测”。`,
      };
    }
    const activeKey = this.activePath ? this.activePath : null;
    const preferred =
      (activeKey ? usable.find((c) => normalizedKey(c.path) === normalizedKey(activeKey)) : undefined) ??
      usable[0];
    const failedCount = detection.candidates.length - usable.length;
    const message =
      failedCount > 0
        ? `浏览器可用：${preferred.name}（已自动回退；另有 ${failedCount} 个候选启动失败）`
        : `浏览器可用：${preferred.name}${detection.candidates.length > 1 ? `（共检测到 ${detection.candidates.length} 个浏览器）` : ''}`;
    return {
      ...base,
      available: true,
      channel: preferred.id,
      name: preferred.name,
      path: preferred.path,
      message,
      note: this.lastNote ?? undefined,
    };
  }

  setCustomPath(raw: string | null | undefined): BrowserAvailability {
    this.ensureConfigLoaded();
    const cleaned = typeof raw === 'string' ? raw.trim().replace(/^["']|["']$/g, '').trim() : '';
    if (!cleaned) {
      try {
        fs.rmSync(this.configPath, { force: true });
      } catch (err) {
        throw new SourceError('NOT_CONFIGURED', `清除自定义浏览器配置失败：${(err as Error).message}`);
      }
      this.customPath = null;
      this.configWarning = null;
      this.resetCaches();
      return this.availability();
    }
    const resolved = resolveBrowserExecutable(cleaned);
    let isFile = false;
    try {
      isFile = Boolean(resolved) && fs.statSync(resolved).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      throw new SourceError(
        'NOT_CONFIGURED',
        `浏览器路径不存在或不是可执行文件：${cleaned}（请填写任意 Chromium 内核浏览器的 .exe 完整路径）`,
      );
    }
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(
        this.configPath,
        `${JSON.stringify({ executablePath: resolved }, null, 2)}\n`,
        'utf8',
      );
    } catch (err) {
      throw new SourceError('NOT_CONFIGURED', `保存浏览器配置失败：${(err as Error).message}`);
    }
    this.customPath = resolved;
    this.configWarning = null;
    this.resetCaches();
    return this.availability();
  }

  refresh(): BrowserAvailability {
    this.customPath = undefined;
    this.configWarning = null;
    this.resetCaches();
    return this.availability();
  }

  private ensureAvailable(): void {
    const avail = this.availability();
    if (!avail.available) throw new SourceError('UNSUPPORTED', avail.message);
  }

  profileDirFor(sourceId: string): string {
    return path.join(PROFILE_DIR, sourceId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  }

  private proxyForSource(sourceId: string, manifestProxy?: 'default' | 'direct'): string {
    const override = getSourcePolicyOverride(sourceId);
    const explicitProxy = Boolean(override && Object.prototype.hasOwnProperty.call(override, 'proxy'));
    if (manifestProxy === 'direct' && !explicitProxy) return '';
    return policyForSource(sourceId).proxy;
  }

  private async launchCandidate(
    candidate: BrowserCandidate,
    profileDir: string,
    headless: boolean,
    proxy: string,
  ): Promise<BrowserContext> {
    const options: Parameters<typeof chromium.launchPersistentContext>[1] = {
      headless,
      locale: 'zh-CN',
      viewport: headless ? { width: 1280, height: 860 } : null,
      acceptDownloads: false,
      timeout: 15000,
      executablePath: candidate.path,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-session-crashed-bubble',
      ],
    };
    if (proxy) options.proxy = { server: proxy };
    return await chromium.launchPersistentContext(profileDir, options);
  }

  private async launch(sourceId: string, headless: boolean, manifestProxy?: 'default' | 'direct'): Promise<BrowserContext> {
    const detection = this.getDetection();
    const candidates = detection.candidates;
    if (candidates.length === 0) {
      throw new SourceError('UNSUPPORTED', this.availability().message);
    }
    const now = Date.now();
    const primary: BrowserCandidate[] = [];
    const secondary: BrowserCandidate[] = [];
    for (const candidate of candidates) {
      if (this.isFreshFailure(candidate.path, now)) secondary.push(candidate);
      else primary.push(candidate);
    }
    if (this.activePath) {
      const activeKey = normalizedKey(this.activePath);
      const idx = primary.findIndex((c) => normalizedKey(c.path) === activeKey);
      if (idx > 0) {
        const [active] = primary.splice(idx, 1);
        primary.unshift(active);
      }
    }
    const order = primary.length > 0 ? [...primary, ...secondary] : [...secondary];
    const profileDir = this.profileDirFor(sourceId);
    const proxy = this.proxyForSource(sourceId, manifestProxy);
    await fs.promises.mkdir(profileDir, { recursive: true });
    const failuresThisRound: Array<{ candidate: BrowserCandidate; message: string }> = [];
    for (const candidate of order) {
      let context: BrowserContext | null = null;
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          context = await this.launchCandidate(candidate, profileDir, headless, proxy);
          break;
        } catch (err) {
          lastError = err;
          const msg = summarizeLaunchError(err);
          // 部分国产浏览器首次初始化配置目录时会自行退出一次，重试一次即可恢复
          if (
            attempt === 0 &&
            /Target page, context or browser has been closed|browser has been closed|crash/i.test(msg)
          ) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            continue;
          }
          break;
        }
      }
      if (context) {
        this.failures.delete(normalizedKey(candidate.path));
        this.activePath = candidate.path;
        this.lastNote =
          failuresThisRound.length > 0
            ? `${failuresThisRound[0].candidate.name} 启动失败，已自动改用 ${candidate.name}`
            : null;
        return context;
      }
      const message = summarizeLaunchError(lastError);
      this.failures.set(normalizedKey(candidate.path), { at: Date.now(), message });
      failuresThisRound.push({ candidate, message });
      if (this.activePath && normalizedKey(this.activePath) === normalizedKey(candidate.path)) {
        this.activePath = null;
      }
      console.warn(`[browser] ${candidate.name}（${candidate.path}）启动失败：${message}`);
    }
    this.activePath = null;
    this.lastNote = null;
    const detail = failuresThisRound.map((f) => `${f.candidate.name}：${f.message}`).join('；');
    throw new SourceError(
      'UNSUPPORTED',
      `浏览器启动失败（已尝试 ${order.length} 个候选）：${detail}。规则/插件书源、内置阅读与静态在线阅读仍可正常使用；请安装或修复任意 Chromium 内核浏览器（Edge、Chrome、360、QQ、搜狗、夸克等），或在「书源与登录」页填写其他浏览器路径后点击“重新检测”。`,
    );
  }

  private async withProfileLock<T>(sourceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.profileLocks.get(sourceId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.profileLocks.set(sourceId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.profileLocks.get(sourceId) === next) this.profileLocks.delete(sourceId);
    }
  }

  private async closeActiveVisible(): Promise<void> {
    const active = this.activeVisible;
    if (!active) return;
    this.activeVisible = null;
    if (active.timer) clearTimeout(active.timer);
    try {
      await active.context.close();
    } catch {
      // ignore
    }
  }

  async closeVisibleWindow(sourceId?: string): Promise<void> {
    const active = this.activeVisible;
    if (!active) return;
    if (sourceId && active.sourceId !== sourceId) return;
    await this.closeActiveVisible();
  }

  loginWindowOpen(sourceId: string): boolean {
    return this.activeVisible?.sourceId === sourceId && this.activeVisible.purpose === 'login';
  }

  activeWindowInfo(): { sourceId: string; purpose: string; openedAt: number } | null {
    if (!this.activeVisible) return null;
    return {
      sourceId: this.activeVisible.sourceId,
      purpose: this.activeVisible.purpose,
      openedAt: this.activeVisible.openedAt,
    };
  }

  async openLogin(manifest: SourceManifest): Promise<{ opened: boolean; message: string }> {
    const loginUrl = manifest.auth?.loginUrl || manifest.homepage;
    if (!loginUrl) throw new SourceError('NOT_CONFIGURED', '该书源未配置登录地址');
    this.ensureAvailable();
    if (this.activeVisible) await this.closeActiveVisible();
    return this.withProfileLock(manifest.id, async () => {
      const context = await this.launch(manifest.id, false, manifest.proxy);
      const page: Page = context.pages()[0] ?? (await context.newPage());
      const active: ActiveVisible = {
        sourceId: manifest.id,
        purpose: 'login',
        context,
        openedAt: Date.now(),
      };
      active.timer = setTimeout(() => {
        if (this.activeVisible === active) void this.closeActiveVisible();
      }, VISIBLE_WINDOW_TTL_MS);
      context.on('close', () => {
        if (this.activeVisible === active) {
          if (active.timer) clearTimeout(active.timer);
          this.activeVisible = null;
        }
      });
      this.activeVisible = active;
      try {
        await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } catch (err) {
        // 保留窗口让用户自行重试导航
        void err;
      }
      return { opened: true, message: '登录窗口已打开，请在弹出的浏览器中完成登录，然后点击“我已完成登录”' };
    });
  }

  async openReader(manifest: SourceManifest, rawUrl: string): Promise<{ opened: boolean; message: string }> {
    const url = new URL(rawUrl);
    if (!isReadHostAllowed(url.hostname, manifest)) {
      throw new SourceError('URL_BLOCKED', '阅读地址不属于该书源声明的站点域名');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new SourceError('URL_BLOCKED', '阅读地址只允许 http/https');
    }
    await assertUrlAllowed(url.href);
    this.ensureAvailable();
    if (this.activeVisible) await this.closeActiveVisible();
    return this.withProfileLock(manifest.id, async () => {
      const context = await this.launch(manifest.id, false, manifest.proxy);
      const page: Page = context.pages()[0] ?? (await context.newPage());
      const active: ActiveVisible = {
        sourceId: manifest.id,
        purpose: 'reader',
        context,
        openedAt: Date.now(),
      };
      context.on('close', () => {
        if (this.activeVisible === active) this.activeVisible = null;
      });
      this.activeVisible = active;
      try {
        await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } catch {
        // 用户可在窗口中重试
      }
      return { opened: true, message: '已打开官方阅读页面' };
    });
  }

  async completeLogin(manifest: SourceManifest): Promise<BrowserCookie[]> {
    const domains =
      manifest.domains && manifest.domains.length > 0
        ? manifest.domains
        : manifest.homepage
          ? [new URL(manifest.homepage).hostname.replace(/^www\./, '')]
          : [];
    let cookies: BrowserCookie[];
    const active = this.activeVisible;
    if (active && active.sourceId === manifest.id && active.purpose === 'login') {
      cookies = (await active.context.cookies()) as BrowserCookie[];
      await this.closeActiveVisible();
    } else {
      this.ensureAvailable();
      cookies = await this.withProfileLock(manifest.id, async () => {
        const context = await this.launch(manifest.id, true, manifest.proxy);
        try {
          return (await context.cookies()) as BrowserCookie[];
        } finally {
          await context.close().catch(() => {});
        }
      });
    }
    if (domains.length === 0) return cookies;
    return cookies.filter((c) => domains.some((d) => hostMatchesDomain(c.domain.replace(/^\./, ''), d)));
  }

  async runHeadless<T>(
    sourceId: string,
    fn: (context: BrowserContext, page: Page) => Promise<T>,
    manifestProxy?: 'default' | 'direct',
  ): Promise<T> {
    const active = this.activeVisible;
    if (active && active.sourceId === sourceId) {
      throw new SourceError('UNSUPPORTED', '该源有浏览器窗口正打开（登录/阅读），请先关闭窗口再搜索');
    }
    this.ensureAvailable();
    return this.withProfileLock(sourceId, async () => {
      const context = await this.launch(sourceId, true, manifestProxy);
      try {
        const page: Page = context.pages()[0] ?? (await context.newPage());
        page.setDefaultTimeout(25000);
        return await fn(context, page);
      } finally {
        await context.close().catch(() => {});
      }
    });
  }

  async dispose(): Promise<void> {
    await this.closeActiveVisible();
  }
}

export type { BrowserSource };
