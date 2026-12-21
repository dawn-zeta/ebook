import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { JSONPath } from 'jsonpath-plus';
import type {
  AuthConfig,
  Book,
  BookLink,
  DownloadOption,
  LicenseCode,
  RateLimitConfig,
  SearchPage,
  SearchQuery,
  SessionCheck,
  SourceManifest,
} from '../../sdk/src/index.ts';
import type { HttpClient, SourceProfile } from './http-client.ts';
import { SourceError, toSourceError } from './errors.ts';
import { hostOf } from './url-safety.ts';
import type { SourceRuntime } from './source-types.ts';

export interface RuleSearchSpec {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  mode?: 'json' | 'html';
  list: string;
  total?: string;
  pageSize?: number;
}

export interface RuleTemplates {
  cover?: string;
  detail?: string;
  reader?: string;
}

export interface RuleSpec {
  id: string;
  name: string;
  version: string;
  type: 'rule';
  description?: string;
  homepage?: string;
  license: LicenseCode;
  licenseNote?: string;
  domains?: string[];
  readDomains?: string[];
  category?: 'book' | 'paper';
  rateLimit?: RateLimitConfig;
  headers?: Record<string, string>;
  proxy?: 'default' | 'direct';
  auth?: AuthConfig;
  experimental?: boolean;
  timeoutMs?: number;
  searchPriority?: number;
  defaultEnabled?: boolean;
  search: RuleSearchSpec;
  fields: Record<string, string | string[]>;
  templates?: RuleTemplates;
  downloads?: Record<string, string>;
}

const LICENSES: LicenseCode[] = ['public-domain', 'open-access', 'metadata-only', 'external', 'copyrighted'];

export function validateRuleSpec(raw: unknown): { spec?: RuleSpec; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { errors: ['规则文件必须是 JSON 对象'] };
  const r = raw as Record<string, unknown>;
  for (const key of ['id', 'name', 'version']) {
    if (typeof r[key] !== 'string' || !(r[key] as string).trim()) errors.push(`缺少字段 ${key}`);
  }
  if (r.type !== 'rule') errors.push('type 必须为 "rule"');
  if (typeof r.license !== 'string' || !LICENSES.includes(r.license as LicenseCode)) {
    errors.push(`license 必须是 ${LICENSES.join(' / ')} 之一`);
  }
  const search = r.search as Record<string, unknown> | undefined;
  if (!search || typeof search !== 'object') {
    errors.push('缺少 search 配置');
  } else {
    if (typeof search.url !== 'string' || !search.url.trim()) errors.push('search.url 必须是非空字符串');
    if (typeof search.list !== 'string' || !search.list.trim()) errors.push('search.list 必须是非空字符串');
    if (search.method && search.method !== 'GET' && search.method !== 'POST') errors.push('search.method 只能是 GET 或 POST');
    if (search.mode && search.mode !== 'json' && search.mode !== 'html') errors.push('search.mode 只能是 json 或 html');
  }
  const fields = r.fields as Record<string, unknown> | undefined;
  if (!fields || typeof fields !== 'object') {
    errors.push('缺少 fields 映射');
  } else {
    for (const key of ['id', 'title']) {
      const v = fields[key];
      if (typeof v !== 'string' || !v.trim()) errors.push(`fields.${key} 必须是非空字符串`);
    }
  }
  if (r.downloads && typeof r.downloads !== 'object') errors.push('downloads 必须是对象');
  if (r.templates && typeof r.templates !== 'object') errors.push('templates 必须是对象');
  if (errors.length > 0) return { errors };
  return { spec: raw as RuleSpec, errors: [] };
}

function pickString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const s = pickString(item);
      if (s) return s;
    }
    return '';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.name === 'string') return obj.name;
    if (typeof obj.title === 'string') return obj.title;
    return '';
  }
  return String(value).trim();
}

function pickAuthors(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      const s = pickString(item);
      if (s) out.push(s);
    }
    return out;
  }
  const s = pickString(value);
  if (!s) return [];
  return s
    .split(/\s*[;；]\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function applyTemplate(tpl: string, vars: Record<string, unknown>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = vars[key];
    return v === undefined || v === null ? '' : pickString(v);
  });
}

function fillQueryTemplate(tpl: string, keyword: string, page: number): string {
  return tpl
    .replace(/\{\{\s*keyword\s*\}\}/g, encodeURIComponent(keyword))
    .replace(/\{\{\s*page\s*\}\}/g, String(page));
}

function htmlExtract($: cheerio.CheerioAPI, el: Element, expr: string, baseUrl: string): string {
  let selector = expr;
  let attr: string | undefined;
  const at = expr.lastIndexOf('@');
  if (at >= 0) {
    const maybeAttr = expr.slice(at + 1).trim();
    if (/^[a-zA-Z_][\w:-]*$/.test(maybeAttr)) {
      attr = maybeAttr;
      selector = expr.slice(0, at).trim();
    }
  }
  const scope = selector ? $(el).find(selector).first() : $(el);
  const target = selector ? scope : $(el);
  if (target.length === 0) return '';
  if (attr) {
    const val = target.attr(attr) ?? '';
    if (val && (attr === 'href' || attr === 'src')) {
      try {
        return new URL(val, baseUrl).href;
      } catch {
        return val;
      }
    }
    return val.trim();
  }
  return collapse(target.text());
}

function extractJson(json: unknown, expr: string): unknown {
  try {
    return JSONPath({ path: expr, json: json as object, wrap: false });
  } catch (err) {
    throw new SourceError('PARSE', `JSONPath 表达式无效（${expr}）：${(err as Error).message}`);
  }
}

function buildBook(spec: RuleSpec, rawFields: Record<string, unknown>, sourceId: string): Book | null {
  const id = pickString(rawFields.id);
  const title = pickString(rawFields.title);
  if (!id || !title) return null;
  const license = spec.license;
  const rawCover = rawFields.cover;
  let cover: string | undefined;
  if (spec.templates?.cover) {
    const filled = applyTemplate(spec.templates.cover, { ...rawFields, value: rawCover });
    if (filled && /^https?:\/\//i.test(filled)) cover = filled;
  } else {
    const c = pickString(rawCover);
    if (/^https?:\/\//i.test(c)) cover = c;
  }
  const links: BookLink[] = [];
  if (spec.templates?.detail) {
    const url = applyTemplate(spec.templates.detail, rawFields);
    if (/^https?:\/\//i.test(url)) links.push({ label: '来源页', url });
  }
  let onlineReadUrl: string | undefined;
  if (spec.templates?.reader) {
    const url = applyTemplate(spec.templates.reader, rawFields);
    if (/^https?:\/\//i.test(url)) onlineReadUrl = url;
  }
  const downloads: DownloadOption[] = [];
  if (spec.downloads) {
    for (const [format, tpl] of Object.entries(spec.downloads)) {
      const url = applyTemplate(tpl, rawFields);
      if (/^https?:\/\//i.test(url)) downloads.push({ format, url });
    }
  }
  const book: Book = {
    id: `${sourceId}:${id}`,
    sourceId,
    title,
    authors: pickAuthors(rawFields.authors),
    license,
    licenseNote: spec.licenseNote,
    downloads,
    links,
  };
  if (cover) book.cover = cover;
  const language = pickString(rawFields.language);
  if (language) book.language = language;
  const year = pickString(rawFields.year);
  if (year) book.year = year;
  const desc = pickString(rawFields.description);
  if (desc) book.description = desc.slice(0, 1200);
  if (onlineReadUrl) book.onlineReadUrl = onlineReadUrl;
  book.extra = { ruleId: id };
  return book;
}

export class RuleRuntime implements SourceRuntime {
  manifest: SourceManifest;
  kind = 'rule' as const;
  spec: RuleSpec;
  private http: HttpClient;

  constructor(spec: RuleSpec, http: HttpClient) {
    this.spec = spec;
    this.http = http;
    const searchHost = hostOf(spec.search.url.replace(/\{\{[^}]+\}\}/g, 'x'));
    const domains = spec.domains && spec.domains.length > 0 ? spec.domains : searchHost ? [searchHost.replace(/^www\./, ''), searchHost] : [];
    this.manifest = {
      id: spec.id,
      name: spec.name,
      version: spec.version,
      type: 'rule',
      description: spec.description,
      homepage: spec.homepage,
      license: spec.license,
      licenseNote: spec.licenseNote,
      domains: [...new Set(domains)],
      readDomains: spec.readDomains,
      category: spec.category,
      rateLimit: spec.rateLimit,
      headers: spec.headers,
      proxy: spec.proxy,
      auth: spec.auth,
      experimental: spec.experimental,
      timeoutMs: spec.timeoutMs,
      searchPriority: spec.searchPriority,
      defaultEnabled: spec.defaultEnabled,
    };
  }

  private profile(): SourceProfile {
    return {
      id: this.spec.id,
      rps: this.spec.rateLimit?.rps,
      headers: this.spec.headers,
      proxy: this.spec.proxy,
      auth: this.spec.auth,
    };
  }

  async search(query: SearchQuery): Promise<SearchPage> {
    const page = Math.max(1, Math.floor(query.page || 1));
    const keyword = query.keyword.trim();
    const url = fillQueryTemplate(this.spec.search.url, keyword, page);
    const method = (this.spec.search.method || 'GET').toUpperCase();
    const body = method === 'POST' && this.spec.search.body ? fillQueryTemplate(this.spec.search.body, keyword, page) : undefined;
    const res = await this.http.request(this.profile(), url, {
      method,
      headers: this.spec.search.headers,
      body,
    });
    const contentType = res.headers['content-type'] || '';
    const mode = this.spec.search.mode || (/json/i.test(contentType) ? 'json' : /html/i.test(contentType) ? 'html' : 'json');
    const pageSize = this.spec.search.pageSize ?? 20;
    const books: Book[] = [];
    let total: number | undefined;

    if (mode === 'json') {
      let data: unknown;
      try {
        data = JSON.parse(res.body);
      } catch {
        throw new SourceError('PARSE', '规则书源期望 JSON 响应，但解析失败（可能被验证页拦截或接口变更）');
      }
      const listRaw = extractJson(data, this.spec.search.list);
      const items = Array.isArray(listRaw) ? listRaw : listRaw ? [listRaw] : [];
      if (this.spec.search.total) {
        const t = Number(extractJson(data, this.spec.search.total));
        if (Number.isFinite(t)) total = t;
      }
      for (const item of items) {
        const rawFields: Record<string, unknown> = {};
        for (const [field, expr] of Object.entries(this.spec.fields)) {
          const exprs = Array.isArray(expr) ? expr : [expr];
          let value: unknown;
          for (const e of exprs) {
            const v = e ? extractJson(item, e) : undefined;
            if (v !== undefined && v !== null && pickString(v)) {
              value = v;
              break;
            }
          }
          rawFields[field] = value;
        }
        const book = buildBook(this.spec, rawFields, this.spec.id);
        if (book) books.push(book);
      }
    } else {
      const $ = cheerio.load(res.body);
      let elements: cheerio.Cheerio<AnyNode>;
      try {
        elements = $(this.spec.search.list);
      } catch (err) {
        throw new SourceError('PARSE', `CSS 选择器无效（${this.spec.search.list}）：${(err as Error).message}`);
      }
      const items = elements.toArray();
      for (const el of items) {
        const rawFields: Record<string, unknown> = {};
        for (const [field, expr] of Object.entries(this.spec.fields)) {
          const exprs = Array.isArray(expr) ? expr : [expr];
          let value = '';
          for (const e of exprs) {
            const v = htmlExtract($, el as Element, e, res.url);
            if (v) {
              value = v;
              break;
            }
          }
          rawFields[field] = value;
        }
        const book = buildBook(this.spec, rawFields, this.spec.id);
        if (book) books.push(book);
      }
    }

    let hasMore: boolean;
    if (total !== undefined) hasMore = page * pageSize < total && books.length > 0;
    else hasMore = books.length >= pageSize;
    const result: SearchPage = { books, page, hasMore };
    if (total !== undefined) result.total = total;
    return result;
  }

  async verifySession(): Promise<SessionCheck> {
    const auth = this.spec.auth;
    if (!auth || auth.type === 'none') return { loggedIn: true };
    if (auth.verifyUrl) {
      try {
        const res = await this.http.request(this.profile(), auth.verifyUrl, { cache: false });
        if (auth.verifyContains && !res.body.includes(auth.verifyContains)) {
          return { loggedIn: false, message: '验证页未包含预期登录标识' };
        }
        if (auth.verifyNotContains && res.body.includes(auth.verifyNotContains)) {
          return { loggedIn: false, message: '验证页出现未登录标识' };
        }
        return { loggedIn: true };
      } catch (err) {
        const se = toSourceError(err);
        if (se.code === 'LOGIN_REQUIRED' || se.code === 'VERIFY_REQUIRED') {
          return { loggedIn: false, message: se.message };
        }
        throw se;
      }
    }
    return { loggedIn: false, message: '未配置 verifyUrl，由宿主按必需 Cookie/令牌判断' };
  }
}
