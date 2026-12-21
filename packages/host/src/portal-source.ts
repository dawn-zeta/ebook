import fs from 'node:fs';
import path from 'node:path';
import type { AuthConfig, Book, LicenseCode, SearchPage, SearchQuery, SessionCheck, SourceManifest } from '../../sdk/src/index.ts';
import type { BrowserManager } from './browser-manager.ts';
import { PORTAL_DIR } from './config.ts';
import { SourceError } from './errors.ts';
import { looksLikeVerificationText } from './http-client.ts';
import { hostOf } from './url-safety.ts';
import type { SourceRuntime } from './source-types.ts';

export interface PortalJsonSpec {
  list: string;
  id?: string;
  title: string;
  author?: string;
  cover?: string;
  url?: string;
  hasMore?: string;
}

export interface PortalSearchSpec {
  url: string;
  waitMs?: number;
  pageSize?: number;
  resultSelector?: string;
  itemSelector?: string;
  titleSelector?: string;
  authorSelector?: string;
  coverSelector?: string;
  bookIdPattern?: string;
  readerUrl?: string;
  json?: PortalJsonSpec;
  queryTemplate?: string;
  nameTemplate?: string;
  webOnly?: boolean;
  searchOnly?: boolean;
  note?: string;
}

export interface PortalSpec {
  id: string;
  name: string;
  version: string;
  type: 'portal';
  description?: string;
  homepage: string;
  license: LicenseCode;
  licenseNote?: string;
  domains?: string[];
  readDomains?: string[];
  category?: 'book' | 'paper';
  experimental?: boolean;
  timeoutMs?: number;
  searchPriority?: number;
  defaultEnabled?: boolean;
  auth: AuthConfig;
  search: PortalSearchSpec;
}

interface RawPortalItem {
  href: string;
  bookId: string;
  title: string;
  author: string;
  cover: string;
}

interface PortalExtractSpec {
  resultSelector: string;
  itemSelector: string;
  titleSelector: string;
  authorSelector: string;
  coverSelector: string;
  bookIdPattern: string;
  json?: PortalJsonSpec;
}

interface ExtractOutcome {
  items: RawPortalItem[];
  finalUrl: string;
  bodyText: string;
  hasMore: boolean;
}

export function validatePortalSpec(raw: unknown): { spec?: PortalSpec; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { errors: ['门户书源必须是 JSON 对象'] };
  const r = raw as Record<string, unknown>;
  for (const key of ['id', 'name', 'version', 'homepage']) {
    if (typeof r[key] !== 'string' || !(r[key] as string).trim()) errors.push(`缺少字段 ${key}`);
  }
  if (r.type !== 'portal') errors.push('type 必须为 "portal"');
  const auth = r.auth as Record<string, unknown> | undefined;
  if (!auth || (auth.type !== 'browser-session' && auth.type !== 'none')) {
    errors.push('门户书源 auth.type 必须为 "browser-session" 或 "none"');
  }
  const search = r.search as Record<string, unknown> | undefined;
  if (!search || typeof search.url !== 'string' || !search.url.trim()) errors.push('search.url 必须是非空字符串');
  if (errors.length > 0) return { errors };
  return { spec: raw as PortalSpec, errors: [] };
}

function fillKeyword(tpl: string, keyword: string, search: PortalSearchSpec, page: number): string {
  const exprKw = keyword.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');
  const offset = Math.max(0, (page - 1) * (search.pageSize ?? 20));
  return tpl
    .replace(/\{\{\s*keyword\s*\}\}/g, encodeURIComponent(keyword))
    .replace(/\{\{\s*page\s*\}\}/g, String(page))
    .replace(/\{\{\s*offset\s*\}\}/g, String(offset))
    .replace(/\{\{\s*queryB64\s*\}\}/g, search.queryTemplate ? encodeURIComponent(b64(search.queryTemplate.replace(/\{keyword\}/g, exprKw))) : '')
    .replace(/\{\{\s*nameB64\s*\}\}/g, search.nameTemplate ? encodeURIComponent(b64(search.nameTemplate.replace(/\{keyword\}/g, exprKw))) : '');
}

function applyReaderTemplate(tpl: string, item: RawPortalItem): string {
  return tpl.replace(/\{(\w+)\}/g, (_, key: string) => {
    if (key === 'bookId') return item.bookId;
    if (key === 'href' || key === 'url') return item.href;
    return '';
  });
}

export class PortalRuntime implements SourceRuntime {
  manifest: SourceManifest;
  kind = 'portal' as const;
  spec: PortalSpec;
  private browser: BrowserManager;
  private onRisk?: (url: string, kind: 'verify' | 'rate', reason: string) => void;

  constructor(
    spec: PortalSpec,
    browser: BrowserManager,
    onRisk?: (url: string, kind: 'verify' | 'rate', reason: string) => void,
  ) {
    this.spec = spec;
    this.browser = browser;
    this.onRisk = onRisk;
    const searchHost = hostOf(spec.search.url.replace(/\{\{[^}]+\}\}/g, 'x'));
    const domains = new Set<string>((spec.domains ?? []).map((d) => d.toLowerCase()));
    for (const raw of [spec.homepage, spec.auth.loginUrl, searchHost]) {
      const host = raw ? hostOf(raw) : '';
      if (host) {
        domains.add(host);
        domains.add(host.replace(/^www\./, ''));
      }
    }
    this.manifest = {
      id: spec.id,
      name: spec.name,
      version: spec.version,
      type: 'portal',
      description: spec.description,
      homepage: spec.homepage,
      license: spec.license,
      licenseNote: spec.licenseNote,
      domains: [...domains],
      readDomains: spec.readDomains,
      category: spec.category,
      auth: spec.auth,
      experimental: spec.experimental,
      timeoutMs: spec.timeoutMs,
      searchPriority: spec.searchPriority,
      defaultEnabled: spec.defaultEnabled,
    };
  }

  async search(query: SearchQuery): Promise<SearchPage> {
    const searchSpec = this.spec.search;
    if (searchSpec.webOnly) {
      throw new SourceError('UNSUPPORTED', searchSpec.note || '该来源仅提供官网登录与阅读入口，请在登录后于官网内检索');
    }
    const keyword = query.keyword.trim();
    const page = Math.max(1, Math.floor(query.page || 1));
    if (page > 1 && !/\{\{\s*(page|offset)\s*\}\}/.test(searchSpec.url)) {
      return { books: [], page, hasMore: false };
    }
    const url = fillKeyword(searchSpec.url, keyword, searchSpec, page);
    const extractSpec: PortalExtractSpec = {
      resultSelector: searchSpec.resultSelector || 'a[href]',
      itemSelector: searchSpec.itemSelector || 'li, [class*="item"], [class*="card"], [class*="book"]',
      titleSelector: searchSpec.titleSelector || '',
      authorSelector: searchSpec.authorSelector || '',
      coverSelector: searchSpec.coverSelector || '',
      bookIdPattern: searchSpec.bookIdPattern || '/web/reader/([A-Za-z0-9_-]+)',
      json: searchSpec.json,
    };
    const outcome = await this.browser.runHeadless<ExtractOutcome>(this.spec.id, async (_context, page) => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(searchSpec.waitMs ?? 2000);
      return page.evaluate((spec: PortalExtractSpec) => {
        if (spec.json && spec.json.list) {
          const rawText = (document.body?.innerText || '').trim();
          try {
            const data = JSON.parse(rawText) as unknown;
            const pick = (obj: unknown, path?: string): unknown => {
              if (!path) return undefined;
              let cur: unknown = obj;
              for (const key of path.split('.')) {
                if (cur === null || cur === undefined) return undefined;
                cur = (cur as Record<string, unknown>)[key];
              }
              return cur;
            };
            const arr = pick(data, spec.json.list);
            const list = Array.isArray(arr) ? arr : [];
            const seen = new Set<string>();
            const items: Array<{ href: string; bookId: string; title: string; author: string; cover: string }> = [];
            for (const it of list) {
              const title = String(pick(it, spec.json.title) ?? '')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 200);
              const bookId = String(pick(it, spec.json.id) ?? '').trim() || String(pick(it, spec.json.url) ?? '').trim();
              if (!title || !bookId || seen.has(bookId)) continue;
              const authorRaw = pick(it, spec.json.author);
              const author = (Array.isArray(authorRaw) ? authorRaw.join('、') : String(authorRaw ?? ''))
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 120);
              let cover = String(pick(it, spec.json.cover) ?? '').trim();
              if (!/^https?:\/\//i.test(cover)) cover = '';
              let href = String(pick(it, spec.json.url) ?? '').trim();
              if (href && !/^https?:\/\//i.test(href)) {
                try {
                  href = new URL(href, location.href).href;
                } catch {
                  href = '';
                }
              }
              if (!href) href = location.href;
              seen.add(bookId);
              items.push({ href, bookId, title, author, cover });
              if (items.length >= 30) break;
            }
            const hasMoreRaw = spec.json.hasMore ? pick(data, spec.json.hasMore) : undefined;
            const hasMore =
              typeof hasMoreRaw === 'boolean'
                ? hasMoreRaw
                : typeof hasMoreRaw === 'number'
                  ? hasMoreRaw !== 0
                  : typeof hasMoreRaw === 'string'
                    ? hasMoreRaw === '1' || hasMoreRaw.toLowerCase() === 'true'
                    : false;
            return { items, finalUrl: location.href, bodyText: rawText.slice(0, 2000), hasMore };
          } catch {
            return { items: [], finalUrl: location.href, bodyText: rawText.slice(0, 2000), hasMore: false };
          }
        }
        const anchors = Array.from(document.querySelectorAll(spec.resultSelector)) as HTMLAnchorElement[];
        const seen = new Set<string>();
        const items: Array<{ href: string; bookId: string; title: string; author: string; cover: string }> = [];
        for (const a of anchors) {
          const href = a.href || '';
          if (!href || href.startsWith('javascript:')) continue;
          let bookId = '';
          try {
            const u = new URL(href);
            const m = (u.pathname + u.search).match(new RegExp(spec.bookIdPattern));
            if (m && m[1]) bookId = m[1];
          } catch {
            // ignore
          }
          if (!bookId) {
            try {
              const u = new URL(href);
              bookId = u.searchParams.get('bookId') || u.searchParams.get('id') || '';
            } catch {
              // ignore
            }
          }
          if (!bookId) bookId = href;
          if (seen.has(bookId)) continue;
          const container = (a.closest(spec.itemSelector) || a.parentElement || a) as HTMLElement;
          const titleEl = spec.titleSelector ? (container.querySelector(spec.titleSelector) as HTMLElement | null) : null;
          const title = (titleEl?.textContent || a.getAttribute('title') || a.textContent || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 200);
          if (!title) continue;
          const authorEl = spec.authorSelector
            ? (container.querySelector(spec.authorSelector) as HTMLElement | null)
            : (container.querySelector('[class*="author"]') as HTMLElement | null);
          const author = (authorEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
          const img = spec.coverSelector
            ? (container.querySelector(spec.coverSelector) as HTMLImageElement | null)
            : (container.querySelector('img') as HTMLImageElement | null);
          const coverRaw = img ? img.currentSrc || img.src || img.getAttribute('data-src') || '' : '';
          const cover = /^https?:\/\//i.test(coverRaw) ? coverRaw : '';
          seen.add(bookId);
          items.push({ href, bookId, title, author, cover });
          if (items.length >= 30) break;
        }
        return {
          items,
          finalUrl: location.href,
          bodyText: (document.body?.innerText || '').slice(0, 2000),
          hasMore: false,
        };
      }, extractSpec);
    });

    if (outcome.items.length === 0) {
      if (looksLikeVerificationText('', outcome.bodyText)) {
        const reason = '门户检索页面要求人机验证';
        this.onRisk?.(outcome.finalUrl || url, 'verify', reason);
        throw new SourceError('VERIFY_REQUIRED', '站点要求人机验证，请稍后再试或直接在浏览器中打开官网页面');
      }
      const looksLogin =
        this.spec.auth?.type !== 'none' &&
        (/login|signin|passport/i.test(outcome.finalUrl) || /登录|扫码/.test(outcome.bodyText));
      if (looksLogin) {
        throw new SourceError('LOGIN_REQUIRED', '需要先登录该站点（请在书源管理页打开登录窗口）');
      }
      return { books: [], page, hasMore: false };
    }

    const books: Book[] = outcome.items.map((item) => {
      const onlineReadUrl = searchSpec.searchOnly
        ? undefined
        : searchSpec.readerUrl
          ? applyReaderTemplate(searchSpec.readerUrl, item)
          : item.href;
      const authors = item.author ? item.author.split(/\s*[\/、,，]\s*/).filter(Boolean) : [];
      const book: Book = {
        id: `${this.spec.id}:${item.bookId}`,
        sourceId: this.spec.id,
        title: item.title,
        authors,
        license: this.spec.license,
        licenseNote: this.spec.licenseNote,
        downloads: [],
        links: [{ label: '打开官网页面', url: item.href }],
        onlineReadUrl,
        portal: true,
        extra: { bookId: item.bookId },
      };
      if (item.cover) book.cover = item.cover;
      return book;
    });
    return { books, page, hasMore: outcome.hasMore && books.length > 0 };
  }

  async verifySession(): Promise<SessionCheck> {
    return { loggedIn: false, message: '门户型书源按必需 Cookie 或已有会话判断' };
  }
}

export function loadPortalSpecs(): Array<{ file: string; spec?: PortalSpec; errors: string[] }> {
  if (!fs.existsSync(PORTAL_DIR)) return [];
  const out: Array<{ file: string; spec?: PortalSpec; errors: string[] }> = [];
  for (const name of fs.readdirSync(PORTAL_DIR).filter((f) => f.endsWith('.json')).sort()) {
    const file = path.join(PORTAL_DIR, name);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { spec, errors } = validatePortalSpec(raw);
      out.push({ file, spec, errors });
    } catch (err) {
      out.push({ file, errors: [`JSON 解析失败：${(err as Error).message}`] });
    }
  }
  return out;
}
