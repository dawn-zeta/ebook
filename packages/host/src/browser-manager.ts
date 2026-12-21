import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import type { SourceManifest } from '../../sdk/src/index.ts';
import { PROFILE_DIR } from './config.ts';
import { loadPolicy } from './policy.ts';
import { SourceError } from './errors.ts';
import { hostMatchesDomain, isHostInDomains } from './url-safety.ts';

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly?: boolean;
  secure?: boolean;
}

interface ActiveVisible {
  sourceId: string;
  purpose: 'login' | 'reader';
  context: BrowserContext;
  openedAt: number;
  timer?: NodeJS.Timeout;
}

const VISIBLE_WINDOW_TTL_MS = 15 * 60 * 1000;

function detectBrowser(): { channel?: string; executablePath?: string } | null {
  const envPath = process.env.EBOOK_BROWSER_PATH;
  if (envPath && fs.existsSync(envPath)) return { executablePath: envPath };
  const candidates: Array<[string, string]> =
    process.platform === 'win32'
      ? [
          ['msedge', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'],
          ['msedge', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'],
          ['chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe'],
          ['chrome', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'],
        ]
      : process.platform === 'darwin'
        ? [
            ['chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
            ['msedge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
          ]
        : [
            ['chrome', '/usr/bin/google-chrome'],
            ['chrome', '/usr/bin/chromium'],
            ['msedge', '/usr/bin/microsoft-edge'],
          ];
  for (const [channel, file] of candidates) {
    if (fs.existsSync(file)) return { channel };
  }
  return null;
}

export class BrowserManager {
  private activeVisible: ActiveVisible | null = null;
  private profileLocks = new Map<string, Promise<unknown>>();
  private browserInfo: { channel?: string; executablePath?: string } | null | undefined;

  getBrowserInfo(): { channel?: string; executablePath?: string } | null {
    if (this.browserInfo === undefined) this.browserInfo = detectBrowser();
    return this.browserInfo;
  }

  availability(): { available: boolean; channel?: string; message: string } {
    const info = this.getBrowserInfo();
    if (!info) {
      return {
        available: false,
        message: '未找到可用的 Edge 或 Chrome 浏览器（可设置环境变量 EBOOK_BROWSER_PATH 指定路径）',
      };
    }
    return { available: true, channel: info.channel, message: '浏览器可用' };
  }

  profileDirFor(sourceId: string): string {
    return path.join(PROFILE_DIR, sourceId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  }

  private async launch(sourceId: string, headless: boolean): Promise<BrowserContext> {
    const info = this.getBrowserInfo();
    if (!info) throw new SourceError('NOT_CONFIGURED', '未找到可用的 Edge 或 Chrome 浏览器');
    const profileDir = this.profileDirFor(sourceId);
    await fs.promises.mkdir(profileDir, { recursive: true });
    const options: Parameters<typeof chromium.launchPersistentContext>[1] = {
      headless,
      locale: 'zh-CN',
      viewport: headless ? { width: 1280, height: 860 } : null,
      acceptDownloads: false,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-session-crashed-bubble',
      ],
    };
    if (info.channel) options.channel = info.channel;
    if (info.executablePath) options.executablePath = info.executablePath;
    const proxy = loadPolicy().proxy;
    if (proxy) options.proxy = { server: proxy };
    try {
      return await chromium.launchPersistentContext(profileDir, options);
    } catch (err) {
      throw new SourceError('NOT_CONFIGURED', `启动浏览器失败：${(err as Error).message}`);
    }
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
    if (this.activeVisible) await this.closeActiveVisible();
    return this.withProfileLock(manifest.id, async () => {
      const context = await this.launch(manifest.id, false);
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
    const domains = manifest.domains ?? [];
    if (domains.length > 0 && !isHostInDomains(url.hostname, domains)) {
      throw new SourceError('URL_BLOCKED', '阅读地址不属于该书源声明的站点域名');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new SourceError('URL_BLOCKED', '阅读地址只允许 http/https');
    }
    if (this.activeVisible) await this.closeActiveVisible();
    return this.withProfileLock(manifest.id, async () => {
      const context = await this.launch(manifest.id, false);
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
      cookies = await this.withProfileLock(manifest.id, async () => {
        const context = await this.launch(manifest.id, true);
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

  async runHeadless<T>(sourceId: string, fn: (context: BrowserContext, page: Page) => Promise<T>): Promise<T> {
    const active = this.activeVisible;
    if (active && active.sourceId === sourceId) {
      throw new SourceError('UNSUPPORTED', '该源有浏览器窗口正打开（登录/阅读），请先关闭窗口再搜索');
    }
    return this.withProfileLock(sourceId, async () => {
      const context = await this.launch(sourceId, true);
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
