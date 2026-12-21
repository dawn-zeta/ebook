import fs from 'node:fs';
import path from 'node:path';
import type { AuthConfig, Book, LicenseCode, SearchPage, SessionCheck, SourceManifest, SourceType } from '../../sdk/src/index.ts';
import type { BrowserManager } from './browser-manager.ts';
import { CUSTOM_DIR, PLUGIN_DIR, PORTAL_DIR, PORTAL_TIMEOUT_MS, RULE_DIR, SOURCE_TIMEOUT_MS, STATE_PATH } from './config.ts';
import { validateCustomSource, type CustomSourceKind, type CustomSourceSpec } from './custom-sources.ts';
import { SourceError, toSourceError } from './errors.ts';
import type { HttpClient } from './http-client.ts';
import { ONLINE_READ_TIMEOUT_MS, readOnlinePage, type OnlineReadResult } from './online-reader.ts';
import { PluginRuntime } from './plugin-runner.ts';
import { loadPortalSpecs, PortalRuntime, type PortalSpec } from './portal-source.ts';
import { RuleRuntime, validateRuleSpec, type RuleSpec } from './rule-source.ts';
import type { SessionStore } from './session-store.ts';
import type { SourceRuntime } from './source-types.ts';

const LICENSES: LicenseCode[] = ['public-domain', 'open-access', 'metadata-only', 'external', 'copyrighted'];
const SESSION_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_BOOK_CACHE = 800;

export interface SourceSessionStatus {
  hasCookies: boolean;
  cookieCount: number;
  hasToken: boolean;
  loggedIn: boolean;
  message?: string;
  checkedAt?: number;
}

export interface SourceStatus {
  id: string;
  name: string;
  version: string;
  type: SourceType;
  description?: string;
  homepage?: string;
  license: LicenseCode;
  licenseNote?: string;
  domains: string[];
  experimental: boolean;
  enabled: boolean;
  custom: boolean;
  requiresBrowser: boolean;
  auth?: AuthConfig;
  canBrowserLogin: boolean;
  canImportCookie: boolean;
  canImportToken: boolean;
  session: SourceSessionStatus;
  loginWindowOpen: boolean;
  activeWindow: { purpose: string; openedAt: number } | null;
  cooldown: { active: boolean; until?: number; reason?: string };
  logs: string[];
  errors: string[];
  config?: Record<string, { label: string; default?: string }>;
}

export interface SourceSearchStatus {
  sourceId: string;
  name: string;
  type: SourceType;
  status: 'ok' | 'empty' | 'skipped' | 'login-required' | 'timeout' | 'cooldown' | 'error';
  count: number;
  elapsedMs: number;
  message?: string;
  experimental?: boolean;
}

export interface AggregateSearchResult {
  keyword: string;
  page: number;
  books: Book[];
  sources: SourceSearchStatus[];
}

export interface SearchSourceTarget {
  sourceId: string;
  name: string;
  type: SourceType;
  experimental?: boolean;
}

export interface SourceSearchOutcome {
  status: SourceSearchStatus;
  books: Book[];
}

export interface CustomSourceTestResult {
  keyword: string;
  count: number;
  total?: number;
  hasMore: boolean;
  elapsedMs: number;
  books: Book[];
}

interface BuiltSource {
  id: string;
  kind: SourceType;
  file: string;
  runtime: SourceRuntime | null;
  errors: string[];
  custom: boolean;
}

interface SourceEntry {
  id: string;
  kind: SourceType;
  file: string;
  runtime: SourceRuntime | null;
  errors: string[];
  enabled: boolean;
  logs: string[];
  custom: boolean;
  sessionCache?: { at: number; result: SessionCheck };
}

interface SourceState {
  [id: string]: { enabled: boolean };
}

function validatePluginManifest(raw: unknown, dir: string): { manifest?: SourceManifest; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { errors: ['manifest.json 必须是 JSON 对象'] };
  const r = raw as Record<string, unknown>;
  for (const key of ['id', 'name', 'version']) {
    if (typeof r[key] !== 'string' || !(r[key] as string).trim()) errors.push(`缺少字段 ${key}`);
  }
  if (r.type !== 'plugin') errors.push('type 必须为 "plugin"');
  if (typeof r.license !== 'string' || !LICENSES.includes(r.license as LicenseCode)) {
    errors.push(`license 必须是 ${LICENSES.join(' / ')} 之一`);
  }
  const entry = typeof r.entry === 'string' && r.entry.trim() ? r.entry.trim() : 'index.ts';
  if (!fs.existsSync(path.resolve(dir, entry))) errors.push(`插件入口不存在：${entry}`);
  if (errors.length > 0) return { errors };
  return { manifest: raw as SourceManifest, errors: [] };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new SourceError('TIMEOUT', `${label} 超过 ${Math.round(ms / 1000)}s 未返回`));
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function formatLog(message: string): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss} ${message}`;
}

export class SourceRegistry {
  private entries: SourceEntry[] = [];
  private state: SourceState = {};
  private bookCache = new Map<string, Book>();
  private sessions: SessionStore;
  private http: HttpClient;
  private browser: BrowserManager;

  constructor(deps: { sessions: SessionStore; http: HttpClient; browser: BrowserManager }) {
    this.sessions = deps.sessions;
    this.http = deps.http;
    this.browser = deps.browser;
    this.loadState();
    this.entries = this.discover().map((b) => ({
      id: b.id,
      kind: b.kind,
      file: b.file,
      runtime: b.runtime,
      errors: b.errors,
      enabled: this.state[b.id]?.enabled !== false,
      logs: [],
      custom: b.custom,
    }));
    this.checkDuplicateIds();
  }

  private loadState(): void {
    try {
      if (fs.existsSync(STATE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) as { sources?: SourceState };
        this.state = raw.sources && typeof raw.sources === 'object' ? raw.sources : {};
      }
    } catch {
      this.state = {};
    }
  }

  private saveState(): void {
    const sources: SourceState = {};
    for (const e of this.entries) sources[e.id] = { enabled: e.enabled };
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify({ sources }, null, 2));
  }

  private checkDuplicateIds(): void {
    const seen = new Set<string>();
    for (const e of this.entries) {
      if (seen.has(e.id)) {
        e.errors.push(`书源 id 重复：${e.id}`);
        if (e.runtime) {
          e.runtime.dispose?.();
          e.runtime = null;
        }
      }
      seen.add(e.id);
    }
  }

  private discover(): BuiltSource[] {
    return [...this.loadPlugins(), ...this.loadRules(), ...this.loadPortals(), ...this.loadCustomSources()];
  }

  private loadPlugins(): BuiltSource[] {
    if (!fs.existsSync(PLUGIN_DIR)) return [];
    const out: BuiltSource[] = [];
    for (const name of fs.readdirSync(PLUGIN_DIR).sort()) {
      const dir = path.join(PLUGIN_DIR, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      const manifestFile = path.join(dir, 'manifest.json');
      if (!fs.existsSync(manifestFile)) {
        out.push({ id: name, kind: 'plugin', file: dir, runtime: null, errors: ['缺少 manifest.json'], custom: false });
        continue;
      }
      try {
        const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as unknown;
        const { manifest, errors } = validatePluginManifest(raw, dir);
        if (!manifest) {
          out.push({ id: name, kind: 'plugin', file: dir, runtime: null, errors, custom: false });
          continue;
        }
        out.push({
          id: manifest.id,
          kind: 'plugin',
          file: dir,
          runtime: new PluginRuntime(manifest, dir, this.http),
          errors: [],
          custom: false,
        });
      } catch (err) {
        out.push({
          id: name,
          kind: 'plugin',
          file: dir,
          runtime: null,
          errors: [`manifest.json 解析失败：${(err as Error).message}`],
          custom: false,
        });
      }
    }
    return out;
  }

  private loadRules(): BuiltSource[] {
    if (!fs.existsSync(RULE_DIR)) return [];
    const out: BuiltSource[] = [];
    for (const name of fs.readdirSync(RULE_DIR).filter((f) => f.endsWith('.json')).sort()) {
      const file = path.join(RULE_DIR, name);
      const fallbackId = name.replace(/\.json$/, '');
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
        const { spec, errors } = validateRuleSpec(raw);
        if (!spec) {
          out.push({ id: fallbackId, kind: 'rule', file, runtime: null, errors, custom: false });
          continue;
        }
        out.push({ id: spec.id, kind: 'rule', file, runtime: new RuleRuntime(spec, this.http), errors: [], custom: false });
      } catch (err) {
        out.push({ id: fallbackId, kind: 'rule', file, runtime: null, errors: [`JSON 解析失败：${(err as Error).message}`], custom: false });
      }
    }
    return out;
  }

  private loadPortals(): BuiltSource[] {
    return loadPortalSpecs().map(({ file, spec, errors }) => {
      if (!spec) {
        return { id: path.basename(file, '.json'), kind: 'portal' as const, file, runtime: null, errors, custom: false };
      }
      return {
        id: spec.id,
        kind: 'portal' as const,
        file,
        runtime: new PortalRuntime(spec, this.browser),
        errors: [],
        custom: false,
      };
    });
  }

  private loadCustomSources(): BuiltSource[] {
    if (!fs.existsSync(CUSTOM_DIR)) return [];
    const out: BuiltSource[] = [];
    for (const name of fs.readdirSync(CUSTOM_DIR).filter((f) => f.endsWith('.json')).sort()) {
      const file = path.join(CUSTOM_DIR, name);
      const fallbackId = name.replace(/\.json$/, '');
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
        const { spec, kind, errors } = validateCustomSource(raw);
        if (!spec || !kind) {
          const rawType = raw && typeof raw === 'object' ? (raw as { type?: unknown }).type : undefined;
          out.push({ id: fallbackId, kind: rawType === 'portal' ? 'portal' : 'rule', file, runtime: null, errors, custom: true });
          continue;
        }
        out.push({ id: spec.id, kind, file, runtime: this.buildCustomRuntime(spec, kind), errors: [], custom: true });
      } catch (err) {
        out.push({
          id: fallbackId,
          kind: 'rule',
          file,
          runtime: null,
          errors: [`JSON 解析失败：${(err as Error).message}`],
          custom: true,
        });
      }
    }
    return out;
  }

  private buildCustomRuntime(spec: CustomSourceSpec, kind: CustomSourceKind): SourceRuntime {
    return kind === 'rule' ? new RuleRuntime(spec as RuleSpec, this.http) : new PortalRuntime(spec as PortalSpec, this.browser);
  }

  private getEntry(sourceId: string): SourceEntry {
    const entry = this.entries.find((e) => e.id === sourceId);
    if (!entry) throw new SourceError('NOT_FOUND', `未找到书源：${sourceId}`);
    return entry;
  }

  private requireRuntime(entry: SourceEntry): SourceRuntime {
    if (!entry.runtime) throw new SourceError('NOT_CONFIGURED', `书源配置无效：${entry.errors.join('；') || entry.id}`);
    return entry.runtime;
  }

  recordLog(sourceId: string, message: string): void {
    const entry = this.entries.find((e) => e.id === sourceId);
    if (!entry) return;
    entry.logs.push(formatLog(message));
    if (entry.logs.length > 60) entry.logs.splice(0, entry.logs.length - 60);
  }

  private runtimeLogs(entry: SourceEntry): string[] {
    const rt = entry.runtime as (SourceRuntime & { getLogs?: () => Array<{ at: number; level: string; message: string }> }) | null;
    const pluginLogs = rt?.getLogs
      ? rt.getLogs().map((l) => `${new Date(l.at).toLocaleTimeString('zh-CN', { hour12: false })} [${l.level}] ${l.message}`)
      : [];
    return [...entry.logs, ...pluginLogs].slice(-80);
  }

  private sessionStatus(entry: SourceEntry, result: SessionCheck, checkedAt?: number): SourceSessionStatus {
    const cookieNames = this.sessions.cookieNames(entry.id);
    const token = this.sessions.getToken(entry.id);
    return {
      hasCookies: cookieNames.length > 0,
      cookieCount: cookieNames.length,
      hasToken: Boolean(token),
      loggedIn: result.loggedIn,
      message: result.message,
      checkedAt,
    };
  }

  async checkSession(sourceId: string, force = false): Promise<SourceSessionStatus> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    const auth = rt.manifest.auth;
    const now = Date.now();
    if (!auth || auth.type === 'none') {
      return this.sessionStatus(entry, { loggedIn: true, message: '无需登录' });
    }
    if (auth.type === 'browser-session') {
      const required = auth.requiredCookies ?? [];
      if (required.length > 0) {
        const names = new Set(this.sessions.cookieNames(sourceId));
        const missing = required.filter((n) => !names.has(n));
        if (missing.length > 0) {
          return this.sessionStatus(entry, {
            loggedIn: false,
            message: `缺少登录 Cookie：${missing.join('、')}。请点击“打开登录窗口”并完成登录`,
          });
        }
        return this.sessionStatus(entry, { loggedIn: true, message: '已检测到登录 Cookie' });
      }
      if (this.sessions.hasAnySession(sourceId)) {
        return this.sessionStatus(entry, { loggedIn: true, message: '已同步会话 Cookie（实际登录状态以官网页面为准）' });
      }
      return this.sessionStatus(entry, { loggedIn: false, message: '尚未登录，请点击“打开登录窗口”完成登录' });
    }
    if (!force && entry.sessionCache && now - entry.sessionCache.at < SESSION_CACHE_TTL_MS) {
      return this.sessionStatus(entry, entry.sessionCache.result, entry.sessionCache.at);
    }
    const result = await this.computeSession(entry, rt, auth);
    entry.sessionCache = { at: Date.now(), result };
    return this.sessionStatus(entry, result, entry.sessionCache.at);
  }

  private async computeSession(entry: SourceEntry, rt: SourceRuntime, auth: AuthConfig): Promise<SessionCheck> {
    const required = auth.requiredCookies ?? [];
    if (auth.type === 'token') {
      if (!this.sessions.getToken(entry.id)) {
        return { loggedIn: false, message: `尚未导入${auth.tokenLabel || '会话令牌'}` };
      }
    } else if (auth.type === 'cookie') {
      if (required.length > 0) {
        const names = new Set(this.sessions.cookieNames(entry.id));
        const missing = required.filter((n) => !names.has(n));
        if (missing.length > 0) {
          return { loggedIn: false, message: `缺少必需 Cookie：${missing.join('、')}` };
        }
      } else if (!this.sessions.hasAnySession(entry.id)) {
        return { loggedIn: false, message: '尚未导入 Cookie' };
      }
    }
    if (auth.verifyUrl && rt.verifySession) {
      try {
        return await rt.verifySession();
      } catch (err) {
        const se = toSourceError(err);
        return { loggedIn: false, message: se.message };
      }
    }
    if (auth.type === 'token') return { loggedIn: true, message: '已导入令牌（未配置在线校验）' };
    return { loggedIn: true, message: required.length > 0 ? '必需 Cookie 已就绪（未配置在线校验）' : '已导入 Cookie（未配置在线校验）' };
  }

  invalidateSession(sourceId: string): void {
    const entry = this.entries.find((e) => e.id === sourceId);
    if (entry) entry.sessionCache = undefined;
  }

  list(): SourceStatus[] {
    const active = this.browser.activeWindowInfo();
    return this.entries.map((entry) => {
      const rt = entry.runtime;
      const manifest = rt?.manifest;
      const auth = manifest?.auth;
      const cookieNames = this.sessions.cookieNames(entry.id);
      const quick = entry.sessionCache
        ? { at: entry.sessionCache.at, result: entry.sessionCache.result }
        : { at: undefined, result: this.quickSession(entry.id, auth) };
      const status: SourceStatus = {
        id: entry.id,
        name: manifest?.name ?? entry.id,
        version: manifest?.version ?? '-',
        type: entry.kind,
        description: manifest?.description,
        homepage: manifest?.homepage,
        license: manifest?.license ?? 'external',
        licenseNote: manifest?.licenseNote,
        domains: manifest?.domains ?? [],
        experimental: Boolean(manifest?.experimental),
        enabled: entry.enabled,
        custom: entry.custom,
        requiresBrowser: entry.kind === 'portal',
        auth,
        canBrowserLogin: Boolean(manifest?.auth?.loginUrl) && manifest?.auth?.type === 'browser-session',
        canImportCookie: Boolean(auth && (auth.type === 'cookie' || auth.type === 'browser-session')),
        canImportToken: auth?.type === 'token',
        session: {
          hasCookies: cookieNames.length > 0,
          cookieCount: cookieNames.length,
          hasToken: Boolean(this.sessions.getToken(entry.id)),
          loggedIn: quick.result.loggedIn,
          message: quick.result.message,
          checkedAt: quick.at,
        },
        loginWindowOpen: this.browser.loginWindowOpen(entry.id),
        activeWindow: active && active.sourceId === entry.id ? { purpose: active.purpose, openedAt: active.openedAt } : null,
        cooldown: this.http.getCooldown(entry.id),
        logs: this.runtimeLogs(entry),
        errors: entry.errors,
        config: manifest?.config,
      };
      return status;
    });
  }

  private quickSession(sourceId: string, auth: AuthConfig | undefined): SessionCheck {
    if (!auth || auth.type === 'none') return { loggedIn: true, message: '无需登录' };
    if (auth.type === 'browser-session') {
      const required = auth.requiredCookies ?? [];
      const browserReady = this.browser.availability().available;
      const loginHint = browserReady
        ? '请点击“打开登录窗口”并完成登录'
        : '当前未检测到可用浏览器，无法打开登录窗口；请先在“书源与登录”页配置浏览器路径或安装任意 Chromium 内核浏览器';
      if (required.length > 0) {
        const names = new Set(this.sessions.cookieNames(sourceId));
        const missing = required.filter((n) => !names.has(n));
        if (missing.length > 0) {
          return { loggedIn: false, message: `缺少登录 Cookie：${missing.join('、')}。${loginHint}` };
        }
        return { loggedIn: true, message: '已检测到登录 Cookie' };
      }
      if (this.sessions.hasAnySession(sourceId)) {
        return { loggedIn: true, message: '已同步会话 Cookie（实际登录状态以官网页面为准）' };
      }
      return { loggedIn: false, message: `尚未登录，${loginHint}` };
    }
    if (auth.type === 'token') {
      return this.sessions.getToken(sourceId)
        ? { loggedIn: true, message: auth.verifyUrl ? '已导入令牌，待在线校验' : '已导入令牌（未配置在线校验）' }
        : { loggedIn: false, message: `尚未导入${auth.tokenLabel || '会话令牌'}` };
    }
    const required = auth.requiredCookies ?? [];
    if (required.length > 0) {
      const names = new Set(this.sessions.cookieNames(sourceId));
      const missing = required.filter((n) => !names.has(n));
      if (missing.length > 0) return { loggedIn: false, message: `缺少必需 Cookie：${missing.join('、')}` };
      return { loggedIn: true, message: auth.verifyUrl ? '必需 Cookie 已就绪，待在线校验' : '必需 Cookie 已就绪（未配置在线校验）' };
    }
    if (this.sessions.hasAnySession(sourceId)) {
      return { loggedIn: true, message: auth.verifyUrl ? '已导入 Cookie，待在线校验' : '已导入 Cookie（未配置在线校验）' };
    }
    return { loggedIn: false, message: '尚未导入 Cookie' };
  }

  async verifySession(sourceId: string, force = true): Promise<SourceSessionStatus> {
    return this.checkSession(sourceId, force);
  }

  getRuntime(sourceId: string): SourceRuntime {
    const entry = this.getEntry(sourceId);
    return this.requireRuntime(entry);
  }

  getBook(bookId: string): Book | undefined {
    return this.bookCache.get(bookId);
  }

  private cacheBooks(books: Book[]): void {
    for (const b of books) {
      this.bookCache.set(b.id, b);
      if (this.bookCache.size > MAX_BOOK_CACHE) {
        const oldest = this.bookCache.keys().next().value;
        if (oldest !== undefined) this.bookCache.delete(oldest);
      }
    }
  }

  searchTargets(): SearchSourceTarget[] {
    return this.entries.map((entry) => ({
      sourceId: entry.id,
      name: entry.runtime?.manifest.name ?? entry.id,
      type: entry.kind,
      experimental: Boolean(entry.runtime?.manifest.experimental),
    }));
  }

  searchEach(keyword: string, page = 1): Array<Promise<SourceSearchOutcome>> {
    const kw = keyword.trim();
    return this.entries.map((entry) => this.searchEntry(entry, kw, page));
  }

  async search(keyword: string, page = 1): Promise<AggregateSearchResult> {
    const kw = keyword.trim();
    const results = await Promise.all(this.searchEach(kw, page));
    const books: Book[] = [];
    const sources: SourceSearchStatus[] = [];
    for (const r of results) {
      sources.push(r.status);
      books.push(...r.books);
    }
    return { keyword: kw, page, books, sources };
  }

  private async searchEntry(entry: SourceEntry, kw: string, page: number): Promise<SourceSearchOutcome> {
    const name = entry.runtime?.manifest.name ?? entry.id;
    const type = entry.kind;
    const started = Date.now();
    const base = { sourceId: entry.id, name, type, experimental: Boolean(entry.runtime?.manifest.experimental) };
    const fail = (status: SourceSearchStatus['status'], message: string, count = 0): SourceSearchOutcome => ({
      status: { ...base, status, count, elapsedMs: Date.now() - started, message },
      books: [],
    });
    if (!entry.runtime) return fail('error', `书源配置无效：${entry.errors.join('；') || '未知错误'}`);
    if (!entry.enabled) return fail('skipped', '已禁用');
    const cooldown = this.http.getCooldown(entry.id);
    if (cooldown.active) {
      return fail('cooldown', cooldown.reason || '该源处于冷却中，稍后再试');
    }
    if (entry.kind === 'portal') {
      const avail = this.browser.availability();
      if (!avail.available) return fail('skipped', `浏览器不可用：${avail.message}`);
    }
    const manifest = entry.runtime.manifest;
    const timeoutMs = manifest.timeoutMs ?? (entry.kind === 'portal' ? PORTAL_TIMEOUT_MS : SOURCE_TIMEOUT_MS);
    try {
      const res: SearchPage = await withTimeout(entry.runtime.search({ keyword: kw, page }), timeoutMs, name);
      const books = Array.isArray(res.books) ? res.books.filter((b) => b && b.id && b.title) : [];
      this.cacheBooks(books);
      if (books.length > 0) this.recordLog(entry.id, `搜索“${kw}”返回 ${books.length} 条`);
      return {
        status: {
          ...base,
          status: books.length > 0 ? 'ok' : 'empty',
          count: books.length,
          elapsedMs: Date.now() - started,
          message: books.length > 0 ? undefined : '没有匹配结果',
        },
        books,
      };
    } catch (err) {
      const se = toSourceError(err);
      this.recordLog(entry.id, `搜索失败：${se.message}`);
      if (se.code === 'LOGIN_REQUIRED') {
        entry.sessionCache = { at: Date.now(), result: { loggedIn: false, message: se.message } };
        return fail('login-required', se.message);
      }
      if (se.code === 'TIMEOUT') return fail('timeout', se.message);
      if (se.code === 'RATE_LIMITED' || se.code === 'VERIFY_REQUIRED') return fail('cooldown', se.message);
      if (se.code === 'UNSUPPORTED') return fail('skipped', se.message);
      return fail('error', se.message);
    }
  }

  setEnabled(sourceId: string, enabled: boolean): SourceStatus {
    const entry = this.getEntry(sourceId);
    entry.enabled = enabled;
    this.saveState();
    this.recordLog(sourceId, enabled ? '书源已启用' : '书源已禁用');
    return this.statusOf(sourceId);
  }

  exportEnabledStates(): Record<string, { enabled: boolean }> {
    const out: Record<string, { enabled: boolean }> = {};
    for (const e of this.entries) out[e.id] = { enabled: e.enabled };
    return out;
  }

  applyEnabledStates(states: Record<string, { enabled: boolean }>): number {
    let changed = 0;
    for (const e of this.entries) {
      const s = states[e.id];
      if (s && typeof s.enabled === 'boolean' && e.enabled !== s.enabled) {
        e.enabled = s.enabled;
        changed++;
      }
    }
    this.saveState();
    return changed;
  }

  invalidateAllSessions(): void {
    for (const e of this.entries) e.sessionCache = undefined;
  }

  statusOf(sourceId: string): SourceStatus {
    const found = this.list().find((s) => s.id === sourceId);
    if (!found) throw new SourceError('NOT_FOUND', `未找到书源：${sourceId}`);
    return found;
  }

  async reloadSource(sourceId: string): Promise<SourceStatus> {
    const old = this.entries.find((e) => e.id === sourceId);
    if (!old) throw new SourceError('NOT_FOUND', `未找到书源：${sourceId}`);
    const built = this.discover().find((b) => b.id === sourceId);
    old.runtime?.dispose?.();
    if (!built) {
      this.entries = this.entries.filter((e) => e.id !== sourceId);
      for (const key of [...this.bookCache.keys()]) {
        if (this.bookCache.get(key)?.sourceId === sourceId) this.bookCache.delete(key);
      }
      throw new SourceError('NOT_FOUND', `重新加载后未找到书源：${sourceId}`);
    }
    old.runtime = built.runtime;
    old.errors = built.errors;
    old.sessionCache = undefined;
    old.kind = built.kind;
    old.file = built.file;
    old.custom = built.custom;
    old.logs = [];
    this.recordLog(sourceId, '书源已重新加载');
    return this.statusOf(sourceId);
  }

  private clearBookCacheFor(sourceId: string): void {
    for (const key of [...this.bookCache.keys()]) {
      if (this.bookCache.get(key)?.sourceId === sourceId) this.bookCache.delete(key);
    }
  }

  private customFileFor(id: string): string {
    return path.join(CUSTOM_DIR, `${id}.json`);
  }

  async saveCustomSource(originalId: string | null, rawDefinition: unknown): Promise<SourceStatus> {
    const { spec, kind, errors } = validateCustomSource(rawDefinition);
    if (!spec || !kind) throw new SourceError('NOT_CONFIGURED', errors.join('；') || '书源定义无效');
    const newId = spec.id;
    let old: SourceEntry | undefined;
    if (originalId) {
      old = this.getEntry(originalId);
      if (!old.custom) throw new SourceError('UNSUPPORTED', '只能编辑自定义书源');
    }
    const conflict = this.entries.find((e) => e.id === newId && e !== old);
    if (conflict) throw new SourceError('NOT_CONFIGURED', `书源 ID 已存在：${newId}（请更换 id）`);
    const newFile = this.customFileFor(newId);
    const sameFile = Boolean(old && path.resolve(old.file) === path.resolve(newFile));
    if (!sameFile && fs.existsSync(newFile)) {
      throw new SourceError('NOT_CONFIGURED', `自定义书源文件已存在：custom/${newId}.json`);
    }
    fs.mkdirSync(CUSTOM_DIR, { recursive: true });
    const definition = { ...(spec as unknown as Record<string, unknown>) };
    fs.writeFileSync(newFile, `${JSON.stringify(definition, null, 2)}\n`, 'utf8');
    const runtime = this.buildCustomRuntime(spec, kind);
    if (old) {
      const oldId = old.id;
      const oldFile = old.file;
      old.runtime?.dispose?.();
      old.id = newId;
      old.kind = kind;
      old.file = newFile;
      old.runtime = runtime;
      old.errors = [];
      old.custom = true;
      old.sessionCache = undefined;
      this.clearBookCacheFor(newId);
      if (!sameFile) {
        try {
          fs.unlinkSync(oldFile);
        } catch {
          // 旧文件可能已被手动移除
        }
        this.clearBookCacheFor(oldId);
        this.sessions.clear(oldId);
        this.http.clearCooldown(oldId);
        try {
          await fs.promises.rm(this.browser.profileDirFor(oldId), { recursive: true, force: true });
        } catch {
          // 浏览器 profile 可能被短暂占用，忽略清理失败
        }
      }
      this.saveState();
      this.recordLog(newId, oldId === newId ? '自定义书源已更新' : `自定义书源已重命名：${oldId} → ${newId}`);
    } else {
      this.entries.push({
        id: newId,
        kind,
        file: newFile,
        runtime,
        errors: [],
        enabled: this.state[newId]?.enabled !== false,
        logs: [],
        custom: true,
      });
      this.saveState();
      this.recordLog(newId, '已创建自定义书源');
    }
    return this.statusOf(newId);
  }

  getCustomSourceDefinition(sourceId: string): { id: string; type: CustomSourceKind; definition: Record<string, unknown> } {
    const entry = this.getEntry(sourceId);
    if (!entry.custom) throw new SourceError('UNSUPPORTED', '只能编辑自定义书源');
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(entry.file, 'utf8')) as unknown;
    } catch (err) {
      throw new SourceError('NOT_CONFIGURED', `读取自定义书源文件失败：${(err as Error).message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new SourceError('PARSE', '自定义书源文件不是 JSON 对象');
    }
    return { id: entry.id, type: entry.kind === 'portal' ? 'portal' : 'rule', definition: raw as Record<string, unknown> };
  }

  async testCustomSource(rawDefinition: unknown, keyword: string): Promise<CustomSourceTestResult> {
    const { spec, kind, errors } = validateCustomSource(rawDefinition);
    if (!spec || !kind) throw new SourceError('NOT_CONFIGURED', errors.join('；') || '书源定义无效');
    const kw = String(keyword ?? '').trim();
    if (!kw) throw new SourceError('NOT_CONFIGURED', '请输入测试搜索关键词');
    if (kw.length > 100) throw new SourceError('NOT_CONFIGURED', '测试关键词过长');
    const runtime = this.buildCustomRuntime(spec, kind);
    const timeoutMs = spec.timeoutMs ?? (kind === 'portal' ? PORTAL_TIMEOUT_MS : SOURCE_TIMEOUT_MS);
    const started = Date.now();
    try {
      const res = await withTimeout(runtime.search({ keyword: kw, page: 1 }), timeoutMs, spec.name);
      const books = Array.isArray(res.books) ? res.books.filter((b) => b && b.id && b.title) : [];
      const out: CustomSourceTestResult = {
        keyword: kw,
        count: books.length,
        hasMore: Boolean(res.hasMore),
        elapsedMs: Date.now() - started,
        books: books.slice(0, 8),
      };
      if (typeof res.total === 'number') out.total = res.total;
      return out;
    } finally {
      runtime.dispose?.();
    }
  }

  async removeCustomSource(sourceId: string): Promise<{ deleted: boolean; id: string }> {
    const entry = this.getEntry(sourceId);
    if (!entry.custom) throw new SourceError('UNSUPPORTED', '只能删除自定义书源');
    await this.browser.closeVisibleWindow(sourceId);
    entry.runtime?.dispose?.();
    try {
      const resolved = path.resolve(entry.file);
      const base = `${path.resolve(CUSTOM_DIR)}${path.sep}`;
      if (resolved.startsWith(base) && fs.existsSync(resolved)) fs.unlinkSync(resolved);
    } catch {
      // 文件删除失败不阻塞移除书源
    }
    this.entries = this.entries.filter((e) => e !== entry);
    this.clearBookCacheFor(sourceId);
    this.sessions.clear(sourceId);
    this.http.clearCooldown(sourceId);
    try {
      await fs.promises.rm(this.browser.profileDirFor(sourceId), { recursive: true, force: true });
    } catch {
      // 浏览器 profile 可能被短暂占用，忽略清理失败
    }
    this.saveState();
    return { deleted: true, id: sourceId };
  }

  async openLogin(sourceId: string): Promise<{ opened: boolean; message: string }> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    if (rt.manifest.auth?.type !== 'browser-session') {
      throw new SourceError('UNSUPPORTED', '该书源不需要浏览器登录（可使用 Cookie 或令牌导入）');
    }
    const res = await this.browser.openLogin(rt.manifest);
    this.recordLog(sourceId, '已打开登录窗口');
    return res;
  }

  async cancelLogin(sourceId: string): Promise<{ closed: boolean }> {
    this.getEntry(sourceId);
    await this.browser.closeVisibleWindow(sourceId);
    return { closed: true };
  }

  async completeLogin(sourceId: string, verify = true): Promise<{ imported: number; session: SourceSessionStatus }> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    if (rt.manifest.auth?.type !== 'browser-session') {
      throw new SourceError('UNSUPPORTED', '该书源不是浏览器会话登录类型');
    }
    const cookies = await this.browser.completeLogin(rt.manifest);
    const imported = this.sessions.importBrowserCookies(sourceId, cookies);
    this.invalidateSession(sourceId);
    this.recordLog(sourceId, `同步登录 Cookie 完成（${imported} 条）`);
    const session = verify ? await this.verifySession(sourceId, true) : await this.checkSession(sourceId, true);
    return { imported, session };
  }

  async clearSession(sourceId: string): Promise<SourceSessionStatus> {
    const entry = this.getEntry(sourceId);
    await this.browser.closeVisibleWindow(sourceId);
    this.sessions.clear(sourceId);
    this.http.clearCooldown(sourceId);
    try {
      await fs.promises.rm(this.browser.profileDirFor(sourceId), { recursive: true, force: true });
    } catch {
      // 浏览器 profile 可能被短暂占用，忽略清理失败
    }
    entry.sessionCache = undefined;
    this.recordLog(sourceId, '已清除会话与浏览器登录配置');
    return this.checkSession(sourceId, true);
  }

  async importCookie(sourceId: string, raw: string): Promise<{ imported: number; session: SourceSessionStatus }> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    if (!raw || !raw.trim()) throw new SourceError('NOT_CONFIGURED', 'Cookie 内容不能为空');
    const auth = rt.manifest.auth;
    if (!auth || auth.type === 'none' || auth.type === 'token') {
      throw new SourceError('UNSUPPORTED', '该书源不使用 Cookie 认证');
    }
    const base =
      auth.cookieUrl ||
      rt.manifest.homepage ||
      (rt.manifest.domains && rt.manifest.domains.length > 0 ? `https://${rt.manifest.domains[0]}` : '');
    if (!base) throw new SourceError('NOT_CONFIGURED', '该书源没有可用于写入 Cookie 的站点地址');
    const imported = this.sessions.importCookieString(sourceId, base, raw);
    if (imported === 0) throw new SourceError('PARSE', '未能从输入中解析出 Cookie（格式应为 name=value; name2=value2）');
    this.invalidateSession(sourceId);
    this.recordLog(sourceId, `已导入 ${imported} 条 Cookie`);
    const session = await this.checkSession(sourceId, true);
    return { imported, session };
  }

  async setToken(sourceId: string, token: string): Promise<SourceSessionStatus> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    if (rt.manifest.auth?.type !== 'token') throw new SourceError('UNSUPPORTED', '该书源不使用令牌认证');
    const trimmed = token.trim();
    if (!trimmed) throw new SourceError('NOT_CONFIGURED', '令牌不能为空');
    this.sessions.setToken(sourceId, trimmed);
    this.invalidateSession(sourceId);
    this.recordLog(sourceId, '已更新会话令牌');
    return this.checkSession(sourceId, true);
  }

  async clearCooldown(sourceId: string): Promise<SourceStatus> {
    this.getEntry(sourceId);
    this.http.clearCooldown(sourceId);
    this.recordLog(sourceId, '已解除冷却');
    return this.statusOf(sourceId);
  }

  async openReader(sourceId: string, url: string): Promise<{ opened: boolean; message: string }> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    const res = await this.browser.openReader(rt.manifest, url);
    this.recordLog(sourceId, `已打开官方阅读页：${url}`);
    return res;
  }

  async readOnline(sourceId: string, url: string, refresh = false): Promise<OnlineReadResult> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    const res = await withTimeout(
      readOnlinePage({ http: this.http, browser: this.browser }, rt.manifest, url, { refresh }),
      ONLINE_READ_TIMEOUT_MS,
      rt.manifest.name,
    );
    this.recordLog(sourceId, `应用内在线阅读：${res.url}`);
    return res;
  }

  activeWindow(): { sourceId: string; purpose: string; openedAt: number } | null {
    return this.browser.activeWindowInfo();
  }

  async closeVisibleWindow(sourceId?: string): Promise<void> {
    await this.browser.closeVisibleWindow(sourceId);
  }

  dispose(): void {
    for (const e of this.entries) e.runtime?.dispose?.();
  }
}
