import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthConfig, Book, LicenseCode, SearchPage, SessionCheck, SourceManifest, SourceType } from '../../sdk/src/index.ts';
import type { BrowserManager } from './browser-manager.ts';
import { CUSTOM_DIR, DATA_DIR, PLUGIN_DIR, PORTAL_DIR, PORTAL_TIMEOUT_MS, RULE_DIR, SEED_DIR, SOURCE_TIMEOUT_MS, STATE_PATH } from './config.ts';
import {
  CUSTOM_SOURCE_ID_RE,
  PLUGIN_ENTRY_RE,
  validateCustomSource,
  type CustomSourceKind,
  type CustomSourceSpec,
} from './custom-sources.ts';
import { SourceError, toSourceError } from './errors.ts';
import type { HttpClient } from './http-client.ts';
import { ONLINE_READ_TIMEOUT_MS, readOnlinePage, readOnlineViaApi, type OnlineReadResult } from './online-reader.ts';
import {
  clearSourcePolicy,
  getSourcePolicyOverride,
  migrateSourcePolicy,
  policyForSource,
  sourceOperationTimeoutMs,
  type Policy,
} from './policy.ts';
import { PluginRuntime } from './plugin-runner.ts';
import { validatePluginBundle } from './plugin-spec.ts';
import { loadPortalSpecs, PortalRuntime, type PortalSpec } from './portal-source.ts';
import { RuleRuntime, validateRuleSpec, type RuleSpec } from './rule-source.ts';
import type { SessionStore } from './session-store.ts';
import type { SourceRuntime } from './source-types.ts';

const LICENSES: LicenseCode[] = ['public-domain', 'open-access', 'metadata-only', 'external', 'copyrighted'];
const SESSION_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_BOOK_CACHE = 800;
const STATE_VERSION = 2;
const LEGACY_DEFAULT_DISABLED_IDS = new Set([
  'openalex',
  'gutendex',
  'standard-ebooks',
  'wikisource',
  'internet-archive',
  'open-library',
  'oapen',
  'weread',
  'ncpssd',
  'nlc',
  'shlib',
  'ucdrs',
  'zjlib',
]);

export interface SourceSessionStatus {
  hasCookies: boolean;
  cookieCount: number;
  hasToken: boolean;
  loggedIn: boolean;
  message?: string;
  checkedAt?: number;
}

export interface SourcePolicyInfo {
  override: Partial<Policy>;
  effective: Policy;
  manifest: {
    rps?: number;
    timeoutMs?: number;
    proxy?: 'default' | 'direct';
  };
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
  readDomains?: string[];
  category: 'book' | 'paper';
  experimental: boolean;
  enabled: boolean;
  searchPriority: number;
  custom: boolean;
  storage?: string;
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
  policy: SourcePolicyInfo;
}

export interface SourceSearchStatus {
  sourceId: string;
  name: string;
  type: SourceType;
  category: 'book' | 'paper';
  status: 'ok' | 'empty' | 'skipped' | 'login-required' | 'timeout' | 'cooldown' | 'error';
  count: number;
  elapsedMs: number;
  message?: string;
  experimental?: boolean;
  priority: number;
  hasMore?: boolean;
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
  category: 'book' | 'paper';
  experimental?: boolean;
  priority: number;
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

export interface SourceDefinition {
  id: string;
  type: SourceType;
  definition?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  code?: string;
  entry?: string;
}

export interface SourceValidationSummary {
  id: string;
  name: string;
  type: SourceType;
  version: string;
  domains: string[];
}

export interface SourceValidationResult {
  valid: boolean;
  errors: string[];
  summary: SourceValidationSummary | null;
}

export interface SourcePayload {
  definition?: unknown;
  plugin?: { manifest?: unknown; code?: unknown };
}

export interface SourceExportItem {
  id: string;
  type: SourceType;
  enabled: boolean;
  name?: string;
  version?: string;
  definition?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  code?: string;
  entry?: string;
}

export interface SourceExportPackage {
  app: 'ebook-sources';
  version: 1;
  exportedAt: string;
  sources: SourceExportItem[];
  skipped: Array<{ id: string; message: string }>;
}

export interface SourceImportResult {
  total: number;
  imported: number;
  updated: number;
  skipped: number;
  skippedIds: string[];
  failed: Array<{ id: string; message: string }>;
}

interface NormalizedImportedSource {
  declaredId?: string;
  enabled?: boolean;
  payload: SourcePayload;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeImportedSource(raw: unknown): { item?: NormalizedImportedSource; error?: string } {
  if (!isPlainRecord(raw)) return { error: '书源条目必须是 JSON 对象' };
  const declaredId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : undefined;
  if (raw.definition !== undefined) {
    return { item: { declaredId, enabled, payload: { definition: raw.definition } } };
  }
  if (raw.plugin !== undefined) {
    if (!isPlainRecord(raw.plugin)) return { error: 'plugin 字段必须是对象' };
    return { item: { declaredId, enabled, payload: { plugin: { manifest: raw.plugin.manifest, code: raw.plugin.code } } } };
  }
  if (raw.type === 'plugin' && raw.manifest !== undefined && typeof raw.code === 'string') {
    return { item: { declaredId, enabled, payload: { plugin: { manifest: raw.manifest, code: raw.code } } } };
  }
  if (raw.manifest !== undefined && typeof raw.code === 'string' && raw.type === undefined) {
    return { item: { declaredId, enabled, payload: { plugin: { manifest: raw.manifest, code: raw.code } } } };
  }
  if (raw.type === 'rule' || raw.type === 'portal') {
    return { item: { declaredId, enabled, payload: { definition: raw } } };
  }
  return { error: '无法识别的书源格式：支持书源包、书源数组、单书源 JSON 或插件 bundle（manifest + code）' };
}

function extractImportedSources(payload: unknown): { items: unknown[]; error?: string } {
  if (Array.isArray(payload)) return { items: payload };
  if (!isPlainRecord(payload)) return { items: [], error: '书源文件必须是 JSON 对象或数组' };
  if (Array.isArray(payload.sources)) {
    if (typeof payload.app === 'string' && payload.app !== 'ebook-sources') {
      return { items: [], error: `不支持的书源包类型：${payload.app}` };
    }
    return { items: payload.sources };
  }
  return { items: [payload] };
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
  if (!PLUGIN_ENTRY_RE.test(entry) || entry.includes('..')) {
    errors.push('entry 只能是单个文件名（例如 index.ts）');
  } else if (!fs.existsSync(path.resolve(dir, entry))) {
    errors.push(`插件入口不存在：${entry}`);
  }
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
    const stateVersion = this.loadState();
    const migrateLegacyDefaults = stateVersion < STATE_VERSION;
    this.entries = this.discover().map((b) => ({
      id: b.id,
      kind: b.kind,
      file: b.file,
      runtime: b.runtime,
      errors: b.errors,
      enabled:
        migrateLegacyDefaults && !b.custom && LEGACY_DEFAULT_DISABLED_IDS.has(b.id)
          ? true
          : (this.state[b.id]?.enabled ?? (b.runtime?.manifest.defaultEnabled !== false)),
      logs: [],
      custom: b.custom,
    }));
    this.checkDuplicateIds();
    if (migrateLegacyDefaults) this.saveState();
  }

  private priorityOf(manifest: SourceManifest | undefined): number {
    const value = manifest?.searchPriority;
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  private orderedEntries(): SourceEntry[] {
    return this.entries
      .map((entry, index) => ({ entry, index, priority: this.priorityOf(entry.runtime?.manifest) }))
      .sort((a, b) => b.priority - a.priority || a.index - b.index)
      .map((item) => item.entry);
  }

  private loadState(): number {
    try {
      if (fs.existsSync(STATE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) as { version?: number; sources?: SourceState };
        this.state = raw.sources && typeof raw.sources === 'object' ? raw.sources : {};
        return typeof raw.version === 'number' ? raw.version : 0;
      }
    } catch {
      this.state = {};
    }
    return 0;
  }

  private saveState(): void {
    const sources: SourceState = {};
    for (const e of this.entries) sources[e.id] = { enabled: e.enabled };
    this.state = sources;
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify({ version: STATE_VERSION, sources }, null, 2));
  }

  private relToData(file: string): string {
    return path.relative(DATA_DIR, file).split(path.sep).join('/');
  }

  seedAvailable(): boolean {
    return Boolean(SEED_DIR && fs.existsSync(SEED_DIR));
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
        runtime: new PortalRuntime(spec, this.browser, (url, kind, reason) =>
          this.http.noteExternalRisk(spec.id, url, kind, reason),
        ),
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
    return kind === 'rule'
      ? new RuleRuntime(spec as RuleSpec, this.http)
      : new PortalRuntime(spec as PortalSpec, this.browser, (url, riskKind, reason) =>
          this.http.noteExternalRisk(spec.id, url, riskKind, reason),
        );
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
      const override = getSourcePolicyOverride(entry.id) ?? {};
      const manifestPolicy: SourcePolicyInfo['manifest'] = {};
      if (typeof manifest?.rateLimit?.rps === 'number' && manifest.rateLimit.rps > 0) manifestPolicy.rps = manifest.rateLimit.rps;
      if (typeof manifest?.timeoutMs === 'number' && manifest.timeoutMs > 0) manifestPolicy.timeoutMs = manifest.timeoutMs;
      if (manifest?.proxy) manifestPolicy.proxy = manifest.proxy;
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
        readDomains: manifest?.readDomains,
        category: manifest?.category === 'paper' ? 'paper' : 'book',
        experimental: Boolean(manifest?.experimental),
        enabled: entry.enabled,
        searchPriority: this.priorityOf(manifest),
        custom: entry.custom,
        storage: this.relToData(entry.file),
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
        policy: {
          override,
          effective: policyForSource(entry.id),
          manifest: manifestPolicy,
        },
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

  rememberBook(book: Book): void {
    this.cacheBooks([book]);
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
    return this.orderedEntries().map((entry) => ({
      sourceId: entry.id,
      name: entry.runtime?.manifest.name ?? entry.id,
      type: entry.kind,
      category: entry.runtime?.manifest.category === 'paper' ? 'paper' : 'book',
      experimental: Boolean(entry.runtime?.manifest.experimental),
      priority: this.priorityOf(entry.runtime?.manifest),
    }));
  }

  searchEach(keyword: string, page = 1): Array<Promise<SourceSearchOutcome>> {
    const kw = keyword.trim();
    return this.orderedEntries().map((entry) => this.searchEntry(entry, kw, page));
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
    const manifest = entry.runtime?.manifest;
    const base = {
      sourceId: entry.id,
      name,
      type,
      category: manifest?.category === 'paper' ? ('paper' as const) : ('book' as const),
      experimental: Boolean(manifest?.experimental),
      priority: this.priorityOf(manifest),
    };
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
    const runtimeManifest = entry.runtime.manifest;
    const baseTimeoutMs = runtimeManifest.timeoutMs ?? (entry.kind === 'portal' ? PORTAL_TIMEOUT_MS : SOURCE_TIMEOUT_MS);
    const timeoutMs = sourceOperationTimeoutMs(entry.id, baseTimeoutMs);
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
          hasMore: books.length > 0 ? Boolean(res.hasMore) : false,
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

  private buildExportItem(entry: SourceEntry): SourceExportItem {
    const def = this.getSourceDefinition(entry.id);
    const manifest = entry.runtime?.manifest;
    const item: SourceExportItem = { id: entry.id, type: def.type, enabled: entry.enabled };
    if (manifest?.name) item.name = manifest.name;
    if (manifest?.version) item.version = manifest.version;
    if (def.type === 'plugin') {
      item.manifest = def.manifest;
      item.code = def.code;
      if (def.entry) item.entry = def.entry;
    } else {
      item.definition = def.definition;
    }
    return item;
  }

  exportSource(sourceId: string): SourceExportPackage {
    const entry = this.entries.find((e) => e.id === sourceId);
    if (!entry) throw new SourceError('NOT_FOUND', `未找到书源：${sourceId}`);
    return {
      app: 'ebook-sources',
      version: 1,
      exportedAt: new Date().toISOString(),
      sources: [this.buildExportItem(entry)],
      skipped: [],
    };
  }

  exportSources(): SourceExportPackage {
    const sources: SourceExportItem[] = [];
    const skipped: Array<{ id: string; message: string }> = [];
    for (const entry of this.entries) {
      try {
        sources.push(this.buildExportItem(entry));
      } catch (err) {
        skipped.push({ id: entry.id, message: toSourceError(err).message });
      }
    }
    return { app: 'ebook-sources', version: 1, exportedAt: new Date().toISOString(), sources, skipped };
  }

  async importSources(payload: unknown, options: { overwrite?: boolean } = {}): Promise<SourceImportResult> {
    const extracted = extractImportedSources(payload);
    if (extracted.error) throw new SourceError('NOT_CONFIGURED', extracted.error);
    if (extracted.items.length === 0) throw new SourceError('NOT_CONFIGURED', '书源文件中没有可导入的书源');
    if (extracted.items.length > 500) throw new SourceError('NOT_CONFIGURED', '单次最多导入 500 个书源');
    const overwrite = Boolean(options.overwrite);
    const result: SourceImportResult = { total: extracted.items.length, imported: 0, updated: 0, skipped: 0, skippedIds: [], failed: [] };
    for (let i = 0; i < extracted.items.length; i++) {
      const normalized = normalizeImportedSource(extracted.items[i]);
      const fallbackId = normalized.item?.declaredId || `第 ${i + 1} 条`;
      if (!normalized.item) {
        result.failed.push({ id: fallbackId, message: normalized.error || '书源条目无效' });
        continue;
      }
      const { payload: sourcePayload, enabled } = normalized.item;
      let validation: SourceValidationResult;
      try {
        validation = await this.validateSourcePayload(sourcePayload);
      } catch (err) {
        result.failed.push({ id: fallbackId, message: toSourceError(err).message });
        continue;
      }
      if (!validation.valid || !validation.summary) {
        result.failed.push({ id: fallbackId, message: validation.errors.join('；') || '书源定义无效' });
        continue;
      }
      const summary = validation.summary;
      const existing = this.entries.find((e) => e.id === summary.id);
      if (existing && !overwrite) {
        result.skipped++;
        result.skippedIds.push(summary.id);
        continue;
      }
      try {
        if (existing && existing.kind !== summary.type) {
          await this.removeSource(existing.id);
        }
        await this.saveSource(existing ? existing.id : null, sourcePayload);
        if (typeof enabled === 'boolean') this.setEnabled(summary.id, enabled);
        if (existing) result.updated++;
        else result.imported++;
      } catch (err) {
        result.failed.push({ id: summary.id, message: toSourceError(err).message });
      }
    }
    return result;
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

  private async cleanupSourceResidue(sourceId: string): Promise<void> {
    this.clearBookCacheFor(sourceId);
    this.sessions.clear(sourceId);
    this.http.clearCooldown(sourceId);
    try {
      await fs.promises.rm(this.browser.profileDirFor(sourceId), { recursive: true, force: true });
    } catch {
      // 浏览器 profile 可能被短暂占用，忽略清理失败
    }
  }

  private safeUnlink(file: string, baseDir: string): void {
    try {
      const resolved = path.resolve(file);
      const base = `${path.resolve(baseDir)}${path.sep}`;
      if (resolved.startsWith(base) && fs.existsSync(resolved)) fs.unlinkSync(resolved);
    } catch {
      // 旧文件可能已被手动移除
    }
  }

  getSourceDefinition(sourceId: string): SourceDefinition {
    const entry = this.getEntry(sourceId);
    if (entry.kind === 'plugin') {
      const manifestFile = path.join(entry.file, 'manifest.json');
      let manifestRaw: unknown;
      try {
        manifestRaw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as unknown;
      } catch (err) {
        throw new SourceError('NOT_CONFIGURED', `读取插件 manifest.json 失败：${(err as Error).message}`);
      }
      if (!manifestRaw || typeof manifestRaw !== 'object' || Array.isArray(manifestRaw)) {
        throw new SourceError('PARSE', '插件 manifest.json 不是 JSON 对象');
      }
      const manifest = manifestRaw as Record<string, unknown>;
      const entryName =
        typeof manifest.entry === 'string' && manifest.entry.trim() && PLUGIN_ENTRY_RE.test(manifest.entry.trim()) && !manifest.entry.includes('..')
          ? manifest.entry.trim()
          : 'index.ts';
      let code: string;
      try {
        code = fs.readFileSync(path.join(entry.file, entryName), 'utf8');
      } catch (err) {
        throw new SourceError('NOT_CONFIGURED', `读取插件入口文件失败（${entryName}）：${(err as Error).message}`);
      }
      return { id: entry.id, type: 'plugin', manifest, code, entry: entryName };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(entry.file, 'utf8')) as unknown;
    } catch (err) {
      throw new SourceError('NOT_CONFIGURED', `读取书源定义文件失败：${(err as Error).message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new SourceError('PARSE', '书源定义文件不是 JSON 对象');
    }
    return { id: entry.id, type: entry.kind, definition: raw as Record<string, unknown> };
  }

  async validateSourcePayload(payload: SourcePayload): Promise<SourceValidationResult> {
    if (payload.plugin !== undefined) {
      const { manifest, errors } = await validatePluginBundle(payload.plugin?.manifest, payload.plugin?.code);
      if (!manifest) return { valid: false, errors: errors.length > 0 ? errors : ['插件书源定义无效'], summary: null };
      return {
        valid: true,
        errors: [],
        summary: { id: manifest.id, name: manifest.name, type: 'plugin', version: manifest.version, domains: manifest.domains ?? [] },
      };
    }
    const { spec, kind, errors } = validateCustomSource(payload.definition);
    if (!spec || !kind) return { valid: false, errors: errors.length > 0 ? errors : ['书源定义无效'], summary: null };
    return {
      valid: true,
      errors: [],
      summary: { id: spec.id, name: spec.name, type: kind, version: spec.version, domains: spec.domains ?? [] },
    };
  }

  async saveSource(originalId: string | null, payload: SourcePayload): Promise<SourceStatus> {
    if (payload.plugin !== undefined) return this.savePluginSource(originalId, payload.plugin?.manifest, payload.plugin?.code);
    return this.saveJsonSource(originalId, payload.definition);
  }

  private async saveJsonSource(originalId: string | null, rawDefinition: unknown): Promise<SourceStatus> {
    const { spec, kind, errors } = validateCustomSource(rawDefinition);
    if (!spec || !kind) throw new SourceError('NOT_CONFIGURED', errors.join('；') || '书源定义无效');
    const newId = spec.id;
    let old: SourceEntry | undefined;
    if (originalId) {
      old = this.getEntry(originalId);
      if (old.kind === 'plugin') throw new SourceError('UNSUPPORTED', '这是插件书源，请使用插件编辑器修改 manifest 与入口代码');
    }
    const conflict = this.entries.find((e) => e.id === newId && e !== old);
    if (conflict) throw new SourceError('NOT_CONFIGURED', `书源 ID 已存在：${newId}（请更换 id）`);
    let targetFile: string;
    if (old && old.kind === kind && old.id === newId) {
      targetFile = old.file;
    } else if (old && old.custom) {
      targetFile = this.customFileFor(newId);
    } else if (old) {
      targetFile = path.join(kind === 'rule' ? RULE_DIR : PORTAL_DIR, `${newId}.json`);
    } else {
      targetFile = this.customFileFor(newId);
    }
    const oldFile = old ? path.resolve(old.file) : '';
    const targetResolved = path.resolve(targetFile);
    if ((!old || targetResolved !== oldFile) && fs.existsSync(targetFile)) {
      throw new SourceError('NOT_CONFIGURED', `目标书源文件已存在：data/${this.relToData(targetFile)}`);
    }
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const definition = { ...(spec as unknown as Record<string, unknown>) };
    fs.writeFileSync(targetFile, `${JSON.stringify(definition, null, 2)}\n`, 'utf8');
    const runtime = this.buildCustomRuntime(spec, kind);
    if (old) {
      const oldId = old.id;
      const oldKind = old.kind;
      old.runtime?.dispose?.();
      if (targetResolved !== oldFile) this.safeUnlink(old.file, path.dirname(old.file));
      if (targetResolved !== oldFile || oldId !== newId || oldKind !== kind) {
        await this.cleanupSourceResidue(oldId);
      }
      if (oldId !== newId) migrateSourcePolicy(oldId, newId);
      this.clearBookCacheFor(newId);
      old.id = newId;
      old.kind = kind;
      old.file = targetFile;
      old.runtime = runtime;
      old.errors = [];
      old.sessionCache = undefined;
      old.logs = [];
      this.saveState();
      this.recordLog(newId, oldId === newId ? '书源已更新' : `书源已保存并重命名：${oldId} → ${newId}`);
      return this.statusOf(newId);
    }
    fs.mkdirSync(CUSTOM_DIR, { recursive: true });
    this.entries.push({
      id: newId,
      kind,
      file: targetFile,
      runtime,
      errors: [],
      enabled: this.state[newId]?.enabled ?? (runtime.manifest.defaultEnabled !== false),
      logs: [],
      custom: true,
    });
    this.saveState();
    this.recordLog(newId, '已创建书源');
    return this.statusOf(newId);
  }

  private async savePluginSource(originalId: string | null, manifestRaw: unknown, codeRaw: unknown): Promise<SourceStatus> {
    const { manifest, code, entry, errors } = await validatePluginBundle(manifestRaw, codeRaw);
    if (!manifest || code === undefined || !entry) throw new SourceError('NOT_CONFIGURED', errors.join('；') || '插件书源定义无效');
    const newId = manifest.id;
    let old: SourceEntry | undefined;
    if (originalId) {
      old = this.getEntry(originalId);
      if (old.kind !== 'plugin') throw new SourceError('UNSUPPORTED', '这是规则/门户书源，请使用 JSON 编辑器修改');
    }
    const conflict = this.entries.find((e) => e.id === newId && e !== old);
    if (conflict) throw new SourceError('NOT_CONFIGURED', `书源 ID 已存在：${newId}（请更换 id）`);
    const pluginBase = `${path.resolve(PLUGIN_DIR)}${path.sep}`;
    const oldDir = old ? path.resolve(old.file) : '';
    if (old && !oldDir.startsWith(pluginBase)) {
      throw new SourceError('UNSUPPORTED', '原插件目录不在 data/plugins 下，无法保存');
    }
    let oldEntryName = '';
    if (old) {
      try {
        const oldManifest = JSON.parse(fs.readFileSync(path.join(oldDir, 'manifest.json'), 'utf8')) as { entry?: unknown };
        const e =
          typeof oldManifest.entry === 'string' && oldManifest.entry.trim() && PLUGIN_ENTRY_RE.test(oldManifest.entry.trim()) && !oldManifest.entry.includes('..')
            ? oldManifest.entry.trim()
            : 'index.ts';
        oldEntryName = e;
      } catch {
        oldEntryName = '';
      }
    }
    const dirName = old && old.id === newId ? path.basename(oldDir) : newId;
    const targetDir = path.join(PLUGIN_DIR, dirName);
    const targetResolved = path.resolve(targetDir);
    if (!targetResolved.startsWith(pluginBase)) throw new SourceError('NOT_CONFIGURED', '插件目录无效');
    if (old) {
      if (targetResolved !== oldDir && fs.existsSync(targetDir)) {
        throw new SourceError('NOT_CONFIGURED', `插件目录已存在：data/plugins/${dirName}`);
      }
    } else if (fs.existsSync(targetDir)) {
      throw new SourceError('NOT_CONFIGURED', `插件目录已存在：data/plugins/${dirName}（请更换 id 或先删除同名目录）`);
    }
    const entryFile = path.join(targetDir, entry);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.writeFileSync(entryFile, `${code.replace(/(?:\r?\n)+$/, '')}\n`, 'utf8');
    if (old) {
      if (oldEntryName) {
        const oldEntryFile = path.join(oldDir, oldEntryName);
        if (path.resolve(oldEntryFile) !== path.resolve(entryFile)) this.safeUnlink(oldEntryFile, oldDir);
      }
      if (targetResolved !== oldDir) {
        try {
          fs.rmSync(oldDir, { recursive: true, force: true });
        } catch {
          // 旧插件目录清理失败不影响新目录
        }
      }
    }
    const runtime = new PluginRuntime(manifest, targetDir, this.http);
    if (old) {
      const oldId = old.id;
      old.runtime?.dispose?.();
      if (oldId !== newId) await this.cleanupSourceResidue(oldId);
      if (oldId !== newId) migrateSourcePolicy(oldId, newId);
      this.clearBookCacheFor(newId);
      old.id = newId;
      old.kind = 'plugin';
      old.file = targetDir;
      old.runtime = runtime;
      old.errors = [];
      old.sessionCache = undefined;
      old.logs = [];
      this.saveState();
      this.recordLog(newId, oldId === newId ? '插件书源已更新' : `插件书源已保存并重命名：${oldId} → ${newId}`);
      return this.statusOf(newId);
    }
    this.entries.push({
      id: newId,
      kind: 'plugin',
      file: targetDir,
      runtime,
      errors: [],
      enabled: this.state[newId]?.enabled ?? (runtime.manifest.defaultEnabled !== false),
      logs: [],
      custom: false,
    });
    this.saveState();
    this.recordLog(newId, '已创建插件书源');
    return this.statusOf(newId);
  }

  async saveCustomSource(originalId: string | null, rawDefinition: unknown): Promise<SourceStatus> {
    return this.saveSource(originalId, { definition: rawDefinition });
  }

  getCustomSourceDefinition(sourceId: string): { id: string; type: CustomSourceKind; definition: Record<string, unknown> } {
    const def = this.getSourceDefinition(sourceId);
    if (def.type === 'plugin' || !def.definition) {
      throw new SourceError('UNSUPPORTED', '插件书源请使用通用书源接口读取定义');
    }
    return { id: def.id, type: def.type, definition: def.definition };
  }

  async testSource(payload: SourcePayload, keyword: string): Promise<CustomSourceTestResult> {
    const kw = String(keyword ?? '').trim();
    if (!kw) throw new SourceError('NOT_CONFIGURED', '请输入测试搜索关键词');
    if (kw.length > 100) throw new SourceError('NOT_CONFIGURED', '测试关键词过长');
    if (payload.plugin !== undefined) {
      const { manifest, code, entry, errors } = await validatePluginBundle(payload.plugin?.manifest, payload.plugin?.code);
      if (!manifest || code === undefined || !entry) throw new SourceError('NOT_CONFIGURED', errors.join('；') || '插件书源定义无效');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebook-plugin-test-'));
      const runtime = new PluginRuntime(manifest, tmpDir, this.http);
      const timeoutMs = sourceOperationTimeoutMs(manifest.id, manifest.timeoutMs ?? 15000);
      const started = Date.now();
      try {
        fs.writeFileSync(path.join(tmpDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        fs.writeFileSync(path.join(tmpDir, entry), `${code}\n`, 'utf8');
        const res = await withTimeout(runtime.search({ keyword: kw, page: 1 }), timeoutMs, manifest.name);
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
        runtime.dispose();
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // 临时目录清理失败可忽略
        }
      }
    }
    const { spec, kind, errors } = validateCustomSource(payload.definition);
    if (!spec || !kind) throw new SourceError('NOT_CONFIGURED', errors.join('；') || '书源定义无效');
    const runtime = this.buildCustomRuntime(spec, kind);
    const timeoutMs = sourceOperationTimeoutMs(spec.id, spec.timeoutMs ?? (kind === 'portal' ? PORTAL_TIMEOUT_MS : SOURCE_TIMEOUT_MS));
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

  async testCustomSource(rawDefinition: unknown, keyword: string): Promise<CustomSourceTestResult> {
    return this.testSource({ definition: rawDefinition }, keyword);
  }

  async removeSource(sourceId: string): Promise<{ deleted: boolean; id: string }> {
    const entry = this.getEntry(sourceId);
    await this.browser.closeVisibleWindow(sourceId);
    entry.runtime?.dispose?.();
    try {
      const resolved = path.resolve(entry.file);
      const base = `${path.resolve(DATA_DIR)}${path.sep}`;
      if (resolved.startsWith(base)) {
        if (entry.kind === 'plugin') fs.rmSync(resolved, { recursive: true, force: true });
        else if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
      }
    } catch {
      // 文件删除失败不阻塞移除书源
    }
    this.entries = this.entries.filter((e) => e !== entry);
    await this.cleanupSourceResidue(sourceId);
    clearSourcePolicy(sourceId);
    this.http.clearCache(sourceId);
    this.saveState();
    return { deleted: true, id: sourceId };
  }

  async removeCustomSource(sourceId: string): Promise<{ deleted: boolean; id: string }> {
    return this.removeSource(sourceId);
  }

  private reloadAll(): void {
    const enabledById = new Map(this.entries.map((e) => [e.id, e.enabled] as const));
    for (const e of this.entries) e.runtime?.dispose?.();
    this.bookCache.clear();
    const built = this.discover();
    this.entries = built.map((b) => ({
      id: b.id,
      kind: b.kind,
      file: b.file,
      runtime: b.runtime,
      errors: b.errors,
      enabled: enabledById.get(b.id) ?? (this.state[b.id]?.enabled ?? (b.runtime?.manifest.defaultEnabled !== false)),
      logs: [],
      custom: b.custom,
    }));
    this.checkDuplicateIds();
    this.saveState();
  }

  restoreBuiltinSources(): { restored: number } {
    if (!this.seedAvailable()) {
      throw new SourceError('NOT_CONFIGURED', '当前运行方式未提供内置书源种子目录，无法恢复内置书源');
    }
    const copyDir = (src: string, dst: string): void => {
      fs.mkdirSync(dst, { recursive: true });
      for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, ent.name);
        const d = path.join(dst, ent.name);
        if (ent.isDirectory()) copyDir(s, d);
        else if (ent.isFile()) fs.copyFileSync(s, d);
      }
    };
    let restored = 0;
    const seedPlugins = path.join(SEED_DIR, 'plugins');
    if (fs.existsSync(seedPlugins)) {
      for (const ent of fs.readdirSync(seedPlugins, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const target = path.join(PLUGIN_DIR, ent.name);
        fs.rmSync(target, { recursive: true, force: true });
        copyDir(path.join(seedPlugins, ent.name), target);
        restored++;
      }
    }
    for (const [sub, dir] of [['rules', RULE_DIR], ['portals', PORTAL_DIR]] as const) {
      const src = path.join(SEED_DIR, sub);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(dir, { recursive: true });
      for (const name of fs.readdirSync(src).filter((f) => f.endsWith('.json'))) {
        fs.copyFileSync(path.join(src, name), path.join(dir, name));
        restored++;
      }
    }
    this.reloadAll();
    return { restored };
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

  async supportsResolveDownload(sourceId: string): Promise<boolean> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    if (!rt.resolveDownload) return false;
    if (rt.supportsResolveDownload) {
      try {
        return await rt.supportsResolveDownload();
      } catch {
        return false;
      }
    }
    return true;
  }

  async readOnline(sourceId: string, url: string, refresh = false): Promise<OnlineReadResult> {
    const entry = this.getEntry(sourceId);
    const rt = this.requireRuntime(entry);
    let res: OnlineReadResult;
    let useCustom = Boolean(rt.readOnline);
    if (useCustom && rt.supportsReadOnline) {
      try {
        useCustom = await rt.supportsReadOnline();
      } catch (err) {
        this.recordLog(sourceId, `插件阅读能力探测失败，改用通用网页阅读：${toSourceError(err).message}`);
        useCustom = false;
      }
    }
    const readByPage = (): Promise<OnlineReadResult> =>
      withTimeout(
        readOnlinePage({ http: this.http, browser: this.browser }, rt.manifest, url, { refresh }),
        ONLINE_READ_TIMEOUT_MS,
        rt.manifest.name,
      );
    if (useCustom && rt.readOnline) {
      const baseTimeoutMs = Math.max(rt.manifest.timeoutMs ?? 0, ONLINE_READ_TIMEOUT_MS);
      const timeoutMs = sourceOperationTimeoutMs(sourceId, baseTimeoutMs);
      const readOnline = rt.readOnline.bind(rt);
      try {
        res = await withTimeout(
          readOnlineViaApi(rt.manifest, url, (href, force) => readOnline({ url: href, refresh: force }), { refresh }),
          timeoutMs + 5000,
          rt.manifest.name,
        );
      } catch (err) {
        if (toSourceError(err).code !== 'UNSUPPORTED') throw err;
        res = await readByPage();
      }
    } else {
      res = await readByPage();
    }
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
