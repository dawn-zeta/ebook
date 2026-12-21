import fs from 'node:fs';
import tls from 'node:tls';
import { LRUCache } from 'lru-cache';
import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher, type Response as UndiciResponse } from 'undici';
import { SocksClient } from 'socks';
import type { AuthConfig } from '../../sdk/src/index.ts';
import { loadPolicy, type Policy } from './policy.ts';
import { SessionStore } from './session-store.ts';
import { assertUrlAllowed } from './url-safety.ts';
import { SourceError, toSourceError } from './errors.ts';

export interface SourceProfile {
  id: string;
  rps?: number;
  headers?: Record<string, string>;
  proxy?: 'default' | 'direct';
  auth?: AuthConfig;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  cache?: boolean;
  maxBytes?: number;
}

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  url: string;
  fromCache: boolean;
}

export interface DownloadOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  onProgress?: (received: number, total: number | null) => void;
}

export interface DownloadResult {
  bytes: number;
  contentType: string;
  finalUrl: string;
}

export interface CooldownState {
  active: boolean;
  until?: number;
  reason?: string;
}

interface StrikeState {
  strikes: number;
  lastAt: number;
  until: number;
  reason: string;
}

const CROSS_ORIGIN_SAFE_HEADERS = new Set([
  'user-agent',
  'accept',
  'accept-language',
  'accept-encoding',
  'range',
  'cache-control',
  'pragma',
]);

const VERIFY_MARKERS = [
  /cf-chl/i,
  /just a moment/i,
  /attention required/i,
  /checking your browser/i,
  /verify you are human/i,
  /captcha/i,
  /人机验证/,
  /安全验证/,
  /滑块验证/,
  /访问过于频繁/,
  /请完成验证/,
];

const LOGIN_MARKERS = [/请先登录/, /请登录后/, /登录后查看/, /login required/i, /请重新登录/];

const COOLDOWN_STEPS_MS = [60_000, 5 * 60_000, 30 * 60_000, 24 * 60 * 60_000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultRps(): number {
  return loadPolicy().defaultRps || 1;
}

function headerRecord(res: UndiciResponse): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function hasMarker(text: string, markers: RegExp[]): boolean {
  const sample = text.slice(0, 20000);
  return markers.some((m) => m.test(sample));
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function buildSocksDispatcher(proxyUrl: string): Dispatcher {
  const u = new URL(proxyUrl);
  return new Agent({
    connect: ((opts: Record<string, unknown>, callback: (err: Error | null, socket?: unknown) => void) => {
      const hostname = String(opts.hostname ?? '');
      const port = Number(opts.port ?? 443);
      const timeout = Number(opts.timeout ?? 10_000);
      SocksClient.createConnection({
        proxy: {
          host: u.hostname,
          port: Number(u.port || 1080),
          type: 5,
          userId: u.username ? decodeURIComponent(u.username) : undefined,
          password: u.password ? decodeURIComponent(u.password) : undefined,
        },
        command: 'connect',
        destination: { host: hostname, port },
        timeout,
      })
        .then(({ socket }) => {
          if (String(opts.protocol) === 'https:') {
            const tlsSocket = tls.connect({
              socket,
              servername: String(opts.servername || hostname),
              rejectUnauthorized: opts.rejectUnauthorized !== false,
              ALPNProtocols: ['http/1.1'],
            });
            tlsSocket.once('secureConnect', () => callback(null, tlsSocket));
            tlsSocket.once('error', (err) => callback(err, undefined));
          } else {
            callback(null, socket);
          }
        })
        .catch((err: Error) => callback(err, undefined));
    }) as never,
  });
}

export class HttpClient {
  private sessions: SessionStore;
  private cache = new LRUCache<string, { expiresAt: number; result: HttpResult }>({ max: 300 });
  private hostLocks = new Map<string, Promise<unknown>>();
  private hostNextAt = new Map<string, number>();
  private strikes = new Map<string, StrikeState>();
  private dispatchers = new Map<string, Dispatcher>();

  constructor(sessions: SessionStore) {
    this.sessions = sessions;
  }

  private async withHostSlot(host: string, rps: number, fn: () => Promise<void>): Promise<void> {
    const prev = this.hostLocks.get(host) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.hostLocks.set(host, next);
    await prev;
    try {
      const now = Date.now();
      const nextAt = this.hostNextAt.get(host) ?? 0;
      const wait = Math.max(0, nextAt - now);
      if (wait > 0) await sleep(wait);
      const interval = (1000 / Math.max(0.05, rps)) * (0.85 + Math.random() * 0.3);
      this.hostNextAt.set(host, Math.max(Date.now(), nextAt) + interval);
      await fn();
    } finally {
      release();
      if (this.hostLocks.get(host) === next) this.hostLocks.delete(host);
    }
  }

  private dispatcherFor(profile: SourceProfile, policy: Policy): Dispatcher | undefined {
    const proxy = profile.proxy === 'direct' ? '' : policy.proxy;
    if (!proxy) return undefined;
    const cached = this.dispatchers.get(proxy);
    if (cached) return cached;
    let dispatcher: Dispatcher;
    if (/^socks(5|5h)?:\/\//i.test(proxy)) {
      dispatcher = buildSocksDispatcher(proxy.replace(/^socks5h:\/\//i, 'socks5://'));
    } else {
      dispatcher = new ProxyAgent(proxy);
    }
    this.dispatchers.set(proxy, dispatcher);
    return dispatcher;
  }

  getCooldown(sourceId: string): CooldownState {
    const st = this.strikes.get(sourceId);
    if (!st) return { active: false };
    if (st.until > Date.now()) return { active: true, until: st.until, reason: st.reason };
    return { active: false };
  }

  clearCooldown(sourceId: string): void {
    this.strikes.delete(sourceId);
  }

  private noteRisk(sourceId: string, kind: 'verify' | 'rate', reason: string, retryAfterMs?: number): number {
    const now = Date.now();
    const prev = this.strikes.get(sourceId);
    let strikes = 1;
    if (prev) {
      if (now - prev.lastAt < 30 * 60_000) strikes = prev.strikes + 1;
    }
    const base = COOLDOWN_STEPS_MS[Math.min(strikes - 1, COOLDOWN_STEPS_MS.length - 1)];
    const duration = Math.max(base, retryAfterMs ?? 0);
    this.strikes.set(sourceId, {
      strikes,
      lastAt: now,
      until: now + duration,
      reason: kind === 'rate' ? `限流冷却中：${reason}` : `触发站点验证/风控，已暂停该源：${reason}`,
    });
    return duration;
  }

  private buildHeaders(
    profile: SourceProfile,
    url: URL,
    initialUrl: URL,
    extra: Record<string, string> | undefined,
    allowCredentials: boolean,
    policy: Policy,
  ): Record<string, string> {
    const base: Record<string, string> = {
      'user-agent': policy.userAgent,
      accept: '*/*',
      ...(profile.headers ?? {}),
      ...(extra ?? {}),
    };
    const isInitialOrigin = url.origin === initialUrl.origin;
    if (!allowCredentials || !isInitialOrigin) {
      const filtered: Record<string, string> = {};
      for (const [k, v] of Object.entries(base)) {
        if (CROSS_ORIGIN_SAFE_HEADERS.has(k.toLowerCase())) filtered[k] = v;
      }
      // 跨域跳转时仍保留显式配置的非敏感请求头
      return filtered;
    }
    const cookies = this.sessions.cookieStringFor(profile.id, url.href);
    if (cookies) base.cookie = cookies;
    if (profile.auth?.type === 'token') {
      const token = this.sessions.getToken(profile.id);
      if (token) {
        const headerName = profile.auth.tokenHeader || 'Authorization';
        const prefix = profile.auth.tokenPrefix ?? 'Bearer ';
        base[headerName] = `${prefix}${token}`;
      }
    }
    return base;
  }

  private applyTokenQuery(profile: SourceProfile, url: URL): void {
    if (profile.auth?.type !== 'token' || !profile.auth.tokenQueryParam) return;
    if (url.searchParams.has(profile.auth.tokenQueryParam)) return;
    const token = this.sessions.getToken(profile.id);
    if (token) url.searchParams.set(profile.auth.tokenQueryParam, token);
  }

  async request(profile: SourceProfile, rawUrl: string, opts: RequestOptions = {}): Promise<HttpResult> {
    const policy = loadPolicy();
    const method = (opts.method || 'GET').toUpperCase();
    const cacheEnabled = method === 'GET' && opts.cache !== false;
    const cacheKey = `${profile.id}|${method}|${rawUrl}|${opts.body ?? ''}`;
    if (cacheEnabled) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) return { ...hit.result, fromCache: true };
    }
    const cooldown = this.getCooldown(profile.id);
    if (cooldown.active) {
      throw new SourceError('VERIFY_REQUIRED', cooldown.reason || '该源处于冷却中', {
        retryAfterMs: (cooldown.until ?? Date.now()) - Date.now(),
      });
    }
    const initialUrl = await assertUrlAllowed(rawUrl);
    const host = initialUrl.hostname;
    const rps = profile.rps ?? defaultRps();
    const timeoutMs = opts.timeoutMs ?? policy.requestTimeoutMs;
    const maxBytes = opts.maxBytes ?? 6 * 1024 * 1024;

    let lastError: SourceError | null = null;
    for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
      try {
        await this.withHostSlot(host, rps, async () => {});
        const result = await this.requestOnce(profile, initialUrl, method, opts, timeoutMs, maxBytes, policy);
        if (cacheEnabled && result.status >= 200 && result.status < 300) {
          this.cache.set(cacheKey, {
            expiresAt: Date.now() + policy.cacheTtlMs,
            result: { ...result, fromCache: false },
          });
        }
        return result;
      } catch (err) {
        const se = toSourceError(err);
        lastError = se;
        const retryable =
          se.code === 'NETWORK' ||
          (se.code === 'HTTP' && se.status !== undefined && [408, 500, 502, 503, 504].includes(se.status));
        if (!retryable || attempt >= policy.maxRetries) throw se;
        const delay = 300 * 2 ** attempt * (0.8 + Math.random() * 0.4);
        await sleep(delay);
      }
    }
    throw lastError ?? new SourceError('NETWORK', '请求失败');
  }

  private async requestOnce(
    profile: SourceProfile,
    initialUrl: URL,
    initialMethod: string,
    opts: RequestOptions,
    timeoutMs: number,
    maxBytes: number,
    policy: Policy,
  ): Promise<HttpResult> {
    let currentUrl = initialUrl;
    let method = initialMethod;
    let body = opts.body;
    let credentialsAllowed = true;
    const maxRedirects = 5;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      await assertUrlAllowed(currentUrl.href);
      const reqUrl = new URL(currentUrl.href);
      if (credentialsAllowed && reqUrl.origin === initialUrl.origin) {
        this.applyTokenQuery(profile, reqUrl);
      }
      const headers = this.buildHeaders(profile, reqUrl, initialUrl, opts.headers, credentialsAllowed, policy);
      const dispatcher = this.dispatcherFor(profile, policy);
      let res: UndiciResponse;
      try {
        res = await undiciFetch(reqUrl.href, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? undefined : body,
          redirect: 'manual',
          dispatcher,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const e = err as Error & { cause?: { code?: string; message?: string } };
        if (e.name === 'TimeoutError' || e.name === 'AbortError') {
          throw new SourceError('TIMEOUT', `请求超时（${Math.round(timeoutMs / 1000)}s）`, {});
        }
        throw new SourceError('NETWORK', `网络错误：${e.cause?.code || e.cause?.message || e.message}`);
      }

      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        const location = res.headers.get('location') as string;
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        if (hop === maxRedirects) throw new SourceError('HTTP', '重定向次数过多', { status: res.status });
        const nextUrl = new URL(location, reqUrl);
        if (!sameOrigin(nextUrl.href, initialUrl.href)) credentialsAllowed = false;
        if ((res.status === 301 || res.status === 302 || res.status === 303) && method === 'POST') {
          method = 'GET';
          body = undefined;
        }
        currentUrl = nextUrl;
        continue;
      }

      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      if (setCookies.length > 0 && sameOrigin(currentUrl.href, initialUrl.href)) {
        this.sessions.setCookiesFromSetCookie(profile.id, currentUrl.href, setCookies);
      }

      const contentType = res.headers.get('content-type') || '';
      const text = await this.readBody(res, maxBytes);
      const isHtml = /text\/html|application\/xhtml/i.test(contentType) || /^\s*<!doctype html/i.test(text.slice(0, 200));

      if (res.status === 429) {
        const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
        const untilMs = this.noteRisk(profile.id, 'rate', 'HTTP 429', retryAfter);
        throw new SourceError('RATE_LIMITED', `请求过于频繁（HTTP 429），冷却 ${Math.round(untilMs / 1000)}s`, {
          status: 429,
          retryAfterMs: untilMs,
        });
      }
      if (res.status === 401) {
        throw new SourceError('LOGIN_REQUIRED', '需要登录或登录已失效（HTTP 401）', { status: 401 });
      }
      if (res.status === 412 || res.status === 403 || res.status === 503) {
        if (isHtml && hasMarker(text, VERIFY_MARKERS)) {
          const untilMs = this.noteRisk(profile.id, 'verify', `HTTP ${res.status} 验证页`);
          throw new SourceError('VERIFY_REQUIRED', `站点要求人机验证（HTTP ${res.status}），请到书源管理页处理`, {
            status: res.status,
            retryAfterMs: untilMs,
          });
        }
        if (res.status === 403) {
          if (profile.auth && profile.auth.type !== 'none') {
            this.noteRisk(profile.id, 'verify', 'HTTP 403');
            throw new SourceError('LOGIN_REQUIRED', '需要登录或无权访问（HTTP 403）', { status: 403 });
          }
          throw new SourceError('FORBIDDEN', '访问被拒绝（HTTP 403）', { status: 403 });
        }
      }
      if (isHtml && hasMarker(text, VERIFY_MARKERS)) {
        const untilMs = this.noteRisk(profile.id, 'verify', '返回验证页');
        throw new SourceError('VERIFY_REQUIRED', '站点返回人机验证页，请到书源管理页处理', { retryAfterMs: untilMs });
      }
      if (isHtml && hasMarker(text, LOGIN_MARKERS) && profile.auth && profile.auth.type !== 'none') {
        throw new SourceError('LOGIN_REQUIRED', '需要登录后才能访问', { status: res.status });
      }
      if (res.status === 404) {
        throw new SourceError('NOT_FOUND', '资源不存在（HTTP 404）', { status: 404 });
      }
      if (res.status < 200 || res.status >= 300) {
        throw new SourceError('HTTP', `目标站点返回 HTTP ${res.status}`, { status: res.status });
      }
      return { status: res.status, headers: headerRecord(res), body: text, url: currentUrl.href, fromCache: false };
    }
    throw new SourceError('HTTP', '重定向次数过多');
  }

  private async readBody(res: UndiciResponse, maxBytes: number): Promise<string> {
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      throw new SourceError('PARSE', `响应体过大（${contentLength} 字节）`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new SourceError('PARSE', '响应体超过大小上限');
    return buf.toString('utf8');
  }

  async download(profile: SourceProfile, rawUrl: string, destPath: string, opts: DownloadOptions = {}): Promise<DownloadResult> {
    const policy = loadPolicy();
    const cooldown = this.getCooldown(profile.id);
    if (cooldown.active) {
      throw new SourceError('VERIFY_REQUIRED', cooldown.reason || '该源处于冷却中', {
        retryAfterMs: (cooldown.until ?? Date.now()) - Date.now(),
      });
    }
    const initialUrl = await assertUrlAllowed(rawUrl);
    const host = initialUrl.hostname;
    const rps = profile.rps ?? defaultRps();
    const timeoutMs = opts.timeoutMs ?? policy.requestTimeoutMs;
    const maxBytes = opts.maxBytes ?? 512 * 1024 * 1024;

    return new Promise<DownloadResult>((resolve, reject) => {
      let settled = false;
      const done = (err: unknown, value?: DownloadResult) => {
        if (settled) return;
        settled = true;
        if (err) reject(toSourceError(err));
        else resolve(value as DownloadResult);
      };
      this.withHostSlot(host, rps, async () => {})
        .then(async () => {
          let currentUrl = initialUrl;
          let credentialsAllowed = true;
          for (let hop = 0; hop <= 5; hop++) {
            const reqUrl = new URL(currentUrl.href);
            if (credentialsAllowed && reqUrl.origin === initialUrl.origin) this.applyTokenQuery(profile, reqUrl);
            const headers = this.buildHeaders(profile, reqUrl, initialUrl, opts.headers, credentialsAllowed, policy);
            const dispatcher = this.dispatcherFor(profile, policy);
            let res: UndiciResponse;
            try {
              res = await undiciFetch(reqUrl.href, {
                method: 'GET',
                headers,
                redirect: 'manual',
                dispatcher,
                signal: AbortSignal.timeout(timeoutMs),
              });
            } catch (err) {
              const e = err as Error & { cause?: { code?: string; message?: string } };
              if (e.name === 'TimeoutError' || e.name === 'AbortError') {
                throw new SourceError('TIMEOUT', '下载请求超时');
              }
              throw new SourceError('NETWORK', `下载连接失败：${e.cause?.code || e.message}`);
            }
            if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
              try {
                await res.body?.cancel();
              } catch {
                // ignore
              }
              if (hop === 5) throw new SourceError('HTTP', '下载重定向次数过多', { status: res.status });
              const nextUrl = new URL(res.headers.get('location') as string, reqUrl);
              if (!sameOrigin(nextUrl.href, initialUrl.href)) credentialsAllowed = false;
              currentUrl = nextUrl;
              continue;
            }
            const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
            if (setCookies.length > 0 && sameOrigin(currentUrl.href, initialUrl.href)) {
              this.sessions.setCookiesFromSetCookie(profile.id, currentUrl.href, setCookies);
            }
            const contentType = res.headers.get('content-type') || '';
            if (res.status === 429) {
              const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
              const untilMs = this.noteRisk(profile.id, 'rate', '下载 HTTP 429', retryAfter);
              throw new SourceError('RATE_LIMITED', `下载被限流（HTTP 429），冷却 ${Math.round(untilMs / 1000)}s`, {
                status: 429,
                retryAfterMs: untilMs,
              });
            }
            if (res.status === 401) throw new SourceError('LOGIN_REQUIRED', '下载需要登录', { status: 401 });
            if (res.status >= 400) {
              throw new SourceError('HTTP', `下载失败：目标站点返回 HTTP ${res.status}`, { status: res.status });
            }
            if (/text\/html/i.test(contentType)) {
              const preview = await res.text().catch(() => '');
              if (hasMarker(preview, VERIFY_MARKERS)) {
                const untilMs = this.noteRisk(profile.id, 'verify', '下载返回验证页');
                throw new SourceError('VERIFY_REQUIRED', '下载被站点验证拦截', { retryAfterMs: untilMs });
              }
              throw new SourceError('PARSE', '下载地址返回了网页而不是电子书文件');
            }
            const totalHeader = Number(res.headers.get('content-length') || 0);
            const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null;
            if (total !== null && total > maxBytes) {
              try {
                await res.body?.cancel();
              } catch {
                // ignore
              }
              throw new SourceError('PARSE', `文件过大（${total} 字节）`);
            }
            const tmpPath = `${destPath}.part`;
            await fs.promises.mkdir(await import('node:path').then((m) => m.dirname(destPath)), { recursive: true });
            const ws = fs.createWriteStream(tmpPath);
            let received = 0;
            let lastReport = 0;
            try {
              if (!res.body) throw new SourceError('NETWORK', '下载响应没有正文');
              for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
                received += chunk.byteLength;
                if (received > maxBytes) throw new SourceError('PARSE', '下载内容超过大小上限');
                if (!ws.write(Buffer.from(chunk))) {
                  await new Promise<void>((r) => ws.once('drain', () => r()));
                }
                if (opts.onProgress && Date.now() - lastReport > 250) {
                  lastReport = Date.now();
                  opts.onProgress(received, total);
                }
              }
              await new Promise<void>((resolveEnd, rejectEnd) => {
                ws.end(() => resolveEnd());
                ws.once('error', rejectEnd);
              });
              await fs.promises.rename(tmpPath, destPath);
              opts.onProgress?.(received, total ?? received);
              done(null, { bytes: received, contentType, finalUrl: currentUrl.href });
              return;
            } catch (err) {
              ws.destroy();
              await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
              throw err;
            }
          }
          throw new SourceError('HTTP', '下载重定向次数过多');
        })
        .catch((err) => done(err));
    });
  }
}
