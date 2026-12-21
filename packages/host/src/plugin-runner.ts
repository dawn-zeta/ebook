import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ResolvedDownload,
  SearchPage,
  SearchQuery,
  SessionCheck,
  SourceManifest,
  SourceReadInput,
  SourceReadResult,
} from '../../sdk/src/index.ts';
import type { HttpClient, SourceProfile } from './http-client.ts';
import { SourceError, toSourceError, type SourceErrorCode } from './errors.ts';
import { ROOT_DIR } from './config.ts';
import { sourceOperationTimeoutMs } from './policy.ts';
import type { SourceRuntime } from './source-types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(here, 'plugin-worker.ts');

export interface LogEntry {
  at: number;
  level: string;
  message: string;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const ERROR_CODES = new Set<SourceErrorCode>([
  'LOGIN_REQUIRED',
  'VERIFY_REQUIRED',
  'RATE_LIMITED',
  'TIMEOUT',
  'NETWORK',
  'HTTP',
  'PARSE',
  'NOT_FOUND',
  'FORBIDDEN',
  'UNSUPPORTED',
  'URL_BLOCKED',
  'PLUGIN_ERROR',
  'NOT_CONFIGURED',
]);

export class PluginRuntime implements SourceRuntime {
  manifest: SourceManifest;
  kind = 'plugin' as const;
  private pluginDir: string;
  private http: HttpClient;
  private child: ChildProcess | null = null;
  private pending = new Map<number, PendingCall>();
  private seq = 1;
  private startPromise: Promise<void> | null = null;
  private broken = false;
  private readOnlineCapable = false;
  private resolveDownloadCapable = false;
  private logs: LogEntry[] = [];

  constructor(manifest: SourceManifest, pluginDir: string, http: HttpClient) {
    this.manifest = manifest;
    this.pluginDir = pluginDir;
    this.http = http;
  }

  private profile(): SourceProfile {
    return {
      id: this.manifest.id,
      rps: this.manifest.rateLimit?.rps,
      headers: this.manifest.headers,
      proxy: this.manifest.proxy,
      auth: this.manifest.auth,
    };
  }

  pushLog(level: string, message: string): void {
    this.logs.push({ at: Date.now(), level, message: String(message).slice(0, 2000) });
    if (this.logs.length > 100) this.logs.splice(0, this.logs.length - 100);
  }

  getLogs(): LogEntry[] {
    return [...this.logs];
  }

  private spawn(): void {
    const child = fork(WORKER_PATH, [], {
      cwd: ROOT_DIR,
      execArgv: ['--max-old-space-size=256'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot ?? '',
        PATH: process.env.PATH ?? '',
        TEMP: process.env.TEMP ?? '',
        TMP: process.env.TMP ?? '',
      },
    });
    this.child = child;
    this.broken = false;
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.pushLog('stderr', text);
    });
    child.on('message', (raw: unknown) => {
      void this.handleMessage(raw as Record<string, unknown>);
    });
    child.on('exit', (code, signal) => {
      this.child = null;
      this.startPromise = null;
      const err = new SourceError('PLUGIN_ERROR', `插件子进程退出（code=${code ?? '-'}, signal=${signal ?? '-'}）`);
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
        this.pending.delete(id);
      }
    });
    child.on('error', (err) => {
      this.pushLog('error', `插件子进程错误：${err.message}`);
    });
  }

  private async handleMessage(msg: Record<string, unknown>): Promise<void> {
    if (msg.type === 'result') {
      const id = msg.id as number;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (msg.ok) {
        p.resolve(msg.value);
      } else {
        const rawErr = (msg.error ?? {}) as { code?: string; message?: string };
        const code: SourceErrorCode =
          rawErr.code && ERROR_CODES.has(rawErr.code as SourceErrorCode) ? (rawErr.code as SourceErrorCode) : 'PLUGIN_ERROR';
        p.reject(new SourceError(code, rawErr.message || '插件执行失败'));
      }
      return;
    }
    if (msg.type === 'log') {
      this.pushLog(String(msg.level || 'info'), String(msg.message ?? ''));
      return;
    }
    if (msg.type === 'http-request') {
      const id = msg.id as number;
      const method = String(msg.method || 'GET').toUpperCase();
      const url = String(msg.url || '');
      const opts = (msg.opts ?? {}) as { headers?: Record<string, string>; body?: string; timeoutMs?: number; cache?: boolean };
      try {
        if (!['GET', 'POST', 'HEAD'].includes(method)) {
          throw new SourceError('UNSUPPORTED', `插件请求方法不受支持：${method}`);
        }
        const res = await this.http.request(this.profile(), url, {
          method,
          headers: opts.headers,
          body: opts.body,
          timeoutMs: typeof opts.timeoutMs === 'number' ? opts.timeoutMs : undefined,
          cache: opts.cache === false ? false : undefined,
        });
        this.send({ type: 'http-result', id, ok: true, value: { status: res.status, headers: res.headers, body: res.body, url: res.url } });
      } catch (err) {
        const se = toSourceError(err);
        this.send({ type: 'http-result', id, ok: false, error: { code: se.code, message: se.message, status: se.status } });
      }
    }
  }

  private send(message: Record<string, unknown>): void {
    if (this.child?.connected) this.child.send(message);
  }

  private async ensureStarted(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.child && !this.broken) return;
    this.startPromise = (async () => {
      this.spawn();
      const caps = (await this.callRaw('init', { manifest: this.manifest, pluginDir: this.pluginDir }, 10000, 2000)) as
        | { readOnline?: boolean; resolveDownload?: boolean }
        | null;
      this.readOnlineCapable = caps?.readOnline === true;
      this.resolveDownloadCapable = caps?.resolveDownload === true;
    })().catch((err) => {
      this.startPromise = null;
      this.kill();
      throw err;
    });
    return this.startPromise;
  }

  private callRaw(method: string, params: Record<string, unknown>, timeoutMs: number, extraMs = 0): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.child?.connected) {
        reject(new SourceError('PLUGIN_ERROR', '插件子进程未运行'));
        return;
      }
      const id = this.seq++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.broken = true;
        this.kill();
        reject(new SourceError('TIMEOUT', `插件执行超时（${Math.round((timeoutMs + extraMs) / 1000)}s）`));
      }, timeoutMs + extraMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.send({ type: 'call', id, method, params, timeoutMs });
    });
  }

  // 超时后必须立刻杀掉仍处于 asyncify 挂起状态的子进程，否则下一次调用会复用损坏的沙箱。
  private async callWithBudget(method: string, params: Record<string, unknown>, budgetMs: number): Promise<unknown> {
    const deadline = Date.now() + budgetMs;
    await this.ensureStarted();
    const remaining = deadline - Date.now() - 300;
    if (remaining <= 0) {
      this.broken = true;
      this.kill();
      throw new SourceError('TIMEOUT', `插件执行超时（${Math.round(budgetMs / 1000)}s）`);
    }
    return this.callRaw(method, params, remaining);
  }

  async search(query: SearchQuery): Promise<SearchPage> {
    const timeoutMs = sourceOperationTimeoutMs(this.manifest.id, this.manifest.timeoutMs ?? 15000);
    const result = (await this.callWithBudget('search', { keyword: query.keyword, page: query.page }, timeoutMs)) as SearchPage;
    if (!result || !Array.isArray(result.books)) {
      throw new SourceError('PARSE', '插件返回的搜索结果格式不正确');
    }
    return result;
  }

  async supportsReadOnline(): Promise<boolean> {
    await this.ensureStarted();
    return this.readOnlineCapable;
  }

  async readOnline(input: SourceReadInput): Promise<SourceReadResult> {
    const base = Math.max(this.manifest.timeoutMs ?? 0, 45000);
    const timeoutMs = sourceOperationTimeoutMs(this.manifest.id, base);
    return (await this.callWithBudget('readOnline', { url: input.url, refresh: Boolean(input.refresh) }, timeoutMs)) as SourceReadResult;
  }

  async supportsResolveDownload(): Promise<boolean> {
    await this.ensureStarted();
    return this.resolveDownloadCapable;
  }

  async resolveDownload(bookId: string, format: string): Promise<ResolvedDownload> {
    return (await this.callWithBudget('resolveDownload', { bookId, format }, 15000)) as ResolvedDownload;
  }

  async verifySession(): Promise<SessionCheck> {
    try {
      return (await this.callWithBudget('verifySession', {}, 15000)) as SessionCheck;
    } catch (err) {
      const se = toSourceError(err);
      if (se.code === 'PLUGIN_ERROR' && /未实现 verifySession/.test(se.message)) {
        return { loggedIn: false, message: '插件未实现 verifySession' };
      }
      throw se;
    }
  }

  private kill(): void {
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    if (child) {
      try {
        child.removeAllListeners();
        child.on('error', () => undefined);
        child.kill();
      } catch {
        // ignore
      }
    }
    const err = new SourceError('PLUGIN_ERROR', '插件子进程已终止');
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  async reload(): Promise<void> {
    this.kill();
    this.broken = false;
    await this.ensureStarted();
  }

  dispose(): void {
    this.kill();
  }
}
