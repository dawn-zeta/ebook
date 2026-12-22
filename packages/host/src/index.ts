import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { APP_VERSION, BACKUP_DIR, DATA_DIR, DOWNLOAD_DIR, HOST, PORT, ROOT_DIR, WEB_DIST } from './config.ts';
import { AppDb, type ReaderProgress } from './db.ts';
import { SourceError, toSourceError } from './errors.ts';
import { HttpClient } from './http-client.ts';
import { SessionStore } from './session-store.ts';
import { BrowserManager } from './browser-manager.ts';
import { SourceRegistry } from './registry.ts';
import { validateCustomSource } from './custom-sources.ts';
import { Downloader, resolveDownloadFilePath } from './downloader.ts';
import {
  loadPolicy,
  loadSourcePolicies,
  replaceSourcePolicies,
  sanitizePolicyPatch,
  savePolicy,
  saveSourcePolicy,
  type Policy,
} from './policy.ts';
import { exportBackup, parseBackup } from './backup.ts';
import { checkForUpdate } from './update.ts';
import { UpdateUpdater } from './updater.ts';
import { openExternalUrl } from './open-external.ts';

const MIME: Record<string, string> = {
  '.epub': 'application/epub+zip',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.text': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.zip': 'application/zip',
  '.mobi': 'application/x-mobipocket-ebook',
  '.azw3': 'application/vnd.amazon.ebook',
  '.fb2': 'application/xml; charset=utf-8',
  '.rtf': 'application/rtf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function bodyAs<T extends object>(request: FastifyRequest): Partial<T> {
  const b = request.body;
  return b && typeof b === 'object' ? (b as Partial<T>) : {};
}

function parseSearchQuery(query: { q?: string; page?: string }): { keyword: string; page: number } {
  const keyword = String(query.q ?? '').trim();
  if (!keyword) throw new SourceError('NOT_CONFIGURED', '请输入搜索关键词');
  if (keyword.length > 100) throw new SourceError('NOT_CONFIGURED', '搜索关键词过长');
  const page = Math.max(1, Math.min(20, Number.parseInt(String(query.page ?? '1'), 10) || 1));
  return { keyword, page };
}

function errorStatus(code: string): number {
  switch (code) {
    case 'NOT_FOUND':
      return 404;
    case 'FORBIDDEN':
    case 'URL_BLOCKED':
      return 403;
    case 'LOGIN_REQUIRED':
      return 401;
    case 'RATE_LIMITED':
      return 429;
    case 'TIMEOUT':
      return 504;
    case 'PARSE':
      return 422;
    case 'UNSUPPORTED':
    case 'NOT_CONFIGURED':
      return 400;
    case 'NETWORK':
    case 'HTTP':
    case 'PLUGIN_ERROR':
      return 502;
    default:
      return 500;
  }
}

function sanitizeProgress(raw: Partial<ReaderProgress>): ReaderProgress {
  const out: ReaderProgress = {};
  if (typeof raw.kind === 'string') out.kind = raw.kind.slice(0, 20);
  if (typeof raw.location === 'string') out.location = raw.location.slice(0, 4000);
  if (typeof raw.page === 'number' && Number.isFinite(raw.page) && raw.page >= 1) out.page = Math.floor(raw.page);
  if (typeof raw.scrollRatio === 'number' && Number.isFinite(raw.scrollRatio)) {
    out.scrollRatio = Math.min(1, Math.max(0, raw.scrollRatio));
  }
  if (typeof raw.percent === 'number' && Number.isFinite(raw.percent)) {
    out.percent = Math.min(100, Math.max(0, raw.percent));
  }
  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) out.updatedAt = raw.updatedAt;
  return out;
}

async function main(): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const db = new AppDb();
  const sessions = new SessionStore();
  const http = new HttpClient(sessions);
  const browser = new BrowserManager();
  const updater = new UpdateUpdater(http);
  const registry = new SourceRegistry({ sessions, http, browser });
  const downloader = new Downloader({ db, http, registry, browser });

  const app = Fastify({ logger: false, bodyLimit: 5 * 1024 * 1024 });
  const webBuilt = fs.existsSync(path.join(WEB_DIST, 'index.html'));

  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
    const origin = request.headers.origin;
    if (!origin) return;
    try {
      const u = new URL(origin);
      const host = u.hostname;
      if ((u.protocol === 'http:' || u.protocol === 'https:') && (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]')) {
        return;
      }
    } catch {
      // fallthrough
    }
    return reply.code(403).send({ error: { code: 'FORBIDDEN', message: '仅允许来自本机页面的请求' } });
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof SourceError) {
      return reply.code(errorStatus(error.code)).send({ error: { code: error.code, message: error.message } });
    }
    const anyErr = error as { statusCode?: number; message?: string };
    if (typeof anyErr.statusCode === 'number' && anyErr.statusCode >= 400 && anyErr.statusCode < 500) {
      return reply.code(anyErr.statusCode).send({ error: { code: 'BAD_REQUEST', message: anyErr.message || '请求格式不正确' } });
    }
    console.error('[server error]', error);
    return reply.code(500).send({ error: { code: 'INTERNAL', message: anyErr.message || '服务器内部错误' } });
  });

  app.get('/api/health', async () => ({
    ok: true,
    app: 'ebook',
    version: APP_VERSION,
    browser: browser.availability(),
    activeWindow: registry.activeWindow(),
    webBuilt,
  }));

  app.get('/api/update/check', async (request) => {
    const q = request.query as { force?: string };
    const force = q.force === '1' || q.force === 'true';
    const update = await checkForUpdate(http, force);
    updater.remember(update);
    return { update };
  });

  app.get('/api/update/download', async () => ({ download: updater.getState() }));

  app.post('/api/update/download', async () => ({ download: await updater.startDownload() }));

  app.post('/api/update/install', async () => updater.install());

  app.post('/api/system/open-external', async (request) => {
    const body = bodyAs<{ url: string }>(request);
    return { opened: true, url: openExternalUrl(body.url) };
  });

  app.get('/api/sources', async () => ({
    sources: registry.list(),
    browser: browser.availability(),
    activeWindow: registry.activeWindow(),
    seedAvailable: registry.seedAvailable(),
  }));

  app.get('/api/sources/:id/definition', async (request) => {
    const { id } = request.params as { id: string };
    return { source: registry.getSourceDefinition(id) };
  });

  app.post('/api/sources/validate', async (request) => {
    const body = bodyAs<{ definition?: unknown; plugin?: { manifest?: unknown; code?: unknown } }>(request);
    return registry.validateSourcePayload({ definition: body.definition, plugin: body.plugin });
  });

  app.post('/api/sources/test', async (request) => {
    const body = bodyAs<{ definition?: unknown; plugin?: { manifest?: unknown; code?: unknown }; keyword?: string }>(request);
    return registry.testSource({ definition: body.definition, plugin: body.plugin }, String(body.keyword ?? ''));
  });

  app.post('/api/sources/save', async (request) => {
    const body = bodyAs<{ originalId?: string | null; definition?: unknown; plugin?: { manifest?: unknown; code?: unknown } }>(request);
    const originalId = typeof body.originalId === 'string' && body.originalId.trim() ? body.originalId.trim() : null;
    return { source: await registry.saveSource(originalId, { definition: body.definition, plugin: body.plugin }) };
  });

  app.get('/api/sources/export', async () => registry.exportSources());

  app.get('/api/sources/:id/export', async (request) => {
    const { id } = request.params as { id: string };
    return registry.exportSource(id);
  });

  app.post('/api/sources/import', async (request) => {
    const body = bodyAs<{ payload?: unknown; overwrite?: boolean }>(request);
    if (body.payload === undefined || body.payload === null) throw new SourceError('NOT_CONFIGURED', '缺少书源文件内容');
    return registry.importSources(body.payload, { overwrite: Boolean(body.overwrite) });
  });

  app.post('/api/sources/restore-builtin', async () => registry.restoreBuiltinSources());

  app.delete('/api/sources/:id', async (request) => {
    const { id } = request.params as { id: string };
    return registry.removeSource(id);
  });

  app.get('/api/custom-sources', async () => ({
    sources: registry.list().filter((s) => s.custom),
  }));

  app.get('/api/custom-sources/:id', async (request) => {
    const { id } = request.params as { id: string };
    return { source: registry.getCustomSourceDefinition(id) };
  });

  app.post('/api/custom-sources/validate', async (request) => {
    const body = bodyAs<{ definition?: unknown }>(request);
    const result = validateCustomSource(body.definition);
    return {
      valid: result.errors.length === 0,
      errors: result.errors,
      summary: result.spec
        ? {
            id: result.spec.id,
            name: result.spec.name,
            type: result.kind,
            version: result.spec.version,
            domains: result.spec.domains ?? [],
          }
        : null,
    };
  });

  app.post('/api/custom-sources/test', async (request) => {
    const body = bodyAs<{ definition?: unknown; keyword?: string }>(request);
    return registry.testCustomSource(body.definition, String(body.keyword ?? ''));
  });

  app.post('/api/custom-sources', async (request) => {
    const body = bodyAs<{ definition?: unknown; originalId?: string | null }>(request);
    const originalId = typeof body.originalId === 'string' && body.originalId.trim() ? body.originalId.trim() : null;
    return { source: await registry.saveCustomSource(originalId, body.definition) };
  });

  app.delete('/api/custom-sources/:id', async (request) => {
    const { id } = request.params as { id: string };
    return registry.removeCustomSource(id);
  });

  app.post('/api/sources/:id/enable', async (request) => {
    const { id } = request.params as { id: string };
    return { source: registry.setEnabled(id, true) };
  });

  app.post('/api/sources/:id/disable', async (request) => {
    const { id } = request.params as { id: string };
    return { source: registry.setEnabled(id, false) };
  });

  app.post('/api/sources/:id/reload', async (request) => {
    const { id } = request.params as { id: string };
    return { source: await registry.reloadSource(id) };
  });

  app.post('/api/sources/:id/verify-session', async (request) => {
    const { id } = request.params as { id: string };
    return { session: await registry.verifySession(id, true) };
  });

  app.post('/api/sources/:id/cookie', async (request) => {
    const { id } = request.params as { id: string };
    const body = bodyAs<{ cookie: string }>(request);
    const result = await registry.importCookie(id, String(body.cookie ?? ''));
    return result;
  });

  app.post('/api/sources/:id/token', async (request) => {
    const { id } = request.params as { id: string };
    const body = bodyAs<{ token: string }>(request);
    const session = await registry.setToken(id, String(body.token ?? ''));
    return { session };
  });

  app.post('/api/sources/:id/login', async (request) => {
    const { id } = request.params as { id: string };
    const result = await registry.openLogin(id);
    return { ...result, activeWindow: registry.activeWindow() };
  });

  app.post('/api/sources/:id/login/complete', async (request) => {
    const { id } = request.params as { id: string };
    const result = await registry.completeLogin(id);
    return result;
  });

  app.post('/api/sources/:id/login/cancel', async (request) => {
    const { id } = request.params as { id: string };
    const result = await registry.cancelLogin(id);
    return result;
  });

  app.post('/api/sources/:id/clear-session', async (request) => {
    const { id } = request.params as { id: string };
    return { session: await registry.clearSession(id) };
  });

  app.post('/api/sources/:id/clear-cooldown', async (request) => {
    const { id } = request.params as { id: string };
    return { source: await registry.clearCooldown(id) };
  });

  app.post('/api/sources/:id/open-reader', async (request) => {
    const { id } = request.params as { id: string };
    const body = bodyAs<{ url: string }>(request);
    const result = await registry.openReader(id, String(body.url ?? ''));
    return { ...result, activeWindow: registry.activeWindow() };
  });

  app.post('/api/sources/:id/online-read', async (request) => {
    const { id } = request.params as { id: string };
    const body = bodyAs<{ url: string; refresh?: boolean }>(request);
    const page = await registry.readOnline(id, String(body.url ?? ''), Boolean(body.refresh));
    return { page };
  });

  app.post('/api/sources/:id/online-read/download', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = bodyAs<{ url?: string; refresh?: boolean; bookId?: string; title?: string; authors?: string[] }>(request);
    const page = await registry.readOnline(id, String(body.url ?? ''), Boolean(body.refresh));
    const result = await downloader.saveReadableContent(id, page, {
      bookId: typeof body.bookId === 'string' ? body.bookId : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      authors: Array.isArray(body.authors) ? body.authors.map(String) : undefined,
    });
    return reply.code(201).send(result);
  });

  app.get('/api/browser/status', async () => ({ browser: browser.availability() }));

  app.put('/api/browser/config', async (request) => {
    const body = bodyAs<{ executablePath?: unknown }>(request);
    if (typeof body.executablePath !== 'string') {
      throw new SourceError('NOT_CONFIGURED', 'executablePath 必须是字符串（传空字符串可清除自定义路径）');
    }
    return { browser: browser.setCustomPath(body.executablePath) };
  });

  app.post('/api/browser/refresh', async () => ({ browser: browser.refresh() }));

  app.post('/api/browser/close', async () => {
    await registry.closeVisibleWindow();
    return { closed: true, activeWindow: registry.activeWindow() };
  });

  app.get('/api/search', async (request) => {
    const { keyword, page } = parseSearchQuery(request.query as { q?: string; page?: string });
    return registry.search(keyword, page);
  });

  app.get('/api/search/stream', async (request, reply) => {
    const { keyword, page } = parseSearchQuery(request.query as { q?: string; page?: string });
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    raw.on('close', () => {
      closed = true;
    });
    raw.on('error', () => {
      closed = true;
    });
    const send = (event: unknown) => {
      if (closed || raw.writableEnded || raw.destroyed) return;
      raw.write(`${JSON.stringify(event)}\n`);
    };
    try {
      const targets = registry.searchTargets();
      send({ type: 'start', keyword, page, sources: targets });
      const tasks = registry.searchEach(keyword, page);
      await Promise.all(
        tasks.map(async (task, i) => {
          try {
            const outcome = await task;
            send({ type: 'source', ...outcome });
          } catch (err) {
            const target = targets[i];
            const se = toSourceError(err);
            send({
              type: 'source',
              status: {
                sourceId: target.sourceId,
                name: target.name,
                type: target.type,
                category: target.category,
                experimental: target.experimental,
                priority: target.priority,
                status: 'error',
                count: 0,
                elapsedMs: 0,
                message: se.message,
              },
              books: [],
            });
          }
        }),
      );
      send({ type: 'done' });
    } finally {
      if (!closed && !raw.writableEnded) raw.end();
    }
  });

  app.get('/api/downloads', async () => ({ downloads: db.listDownloads(100) }));

  app.delete('/api/downloads', async () => db.clearDownloadHistory());

  app.post('/api/downloads', async (request, reply) => {
    const body = bodyAs<{
      bookId?: string;
      format?: string;
      sourceId?: string;
      url?: string;
      title?: string;
      authors?: string[];
      filename?: string;
    }>(request);
    const bookId = String(body.bookId ?? '');
    const format = String(body.format ?? '');
    const sourceId = String(body.sourceId ?? '');
    const url = String(body.url ?? '');
    let download: Awaited<ReturnType<Downloader['enqueue']>> | null = null;
    if (bookId) {
      const cached = registry.getBook(bookId);
      if (cached) {
        const fmt = format.trim().toLowerCase();
        const hasOption = cached.downloads.some((d) => d.format.toLowerCase() === fmt);
        let canResolve = false;
        try {
          canResolve = await registry.supportsResolveDownload(cached.sourceId);
        } catch {
          canResolve = false;
        }
        if (hasOption || canResolve || !url) {
          download = await downloader.enqueue({ bookId, format });
        }
      }
    }
    if (!download && url) {
      download = await downloader.enqueueDirect({
        bookId: bookId || undefined,
        sourceId,
        format,
        url,
        title: body.title,
        authors: Array.isArray(body.authors) ? body.authors.map(String) : undefined,
        filename: body.filename,
      });
    }
    if (!download) {
      download = await downloader.enqueue({ bookId, format });
    }
    return reply.code(202).send({ download });
  });

  app.post('/api/downloads/:id/retry', async (request) => {
    const { id } = request.params as { id: string };
    const download = await downloader.retry(id);
    return { download };
  });

  app.get('/api/library', async () => ({ items: db.listLibrary(), downloadDir: DOWNLOAD_DIR }));

  app.get('/api/library/:id/file', async (request, reply: FastifyReply) => {
    const { id } = request.params as { id: string };
    const item = db.getLibrary(id);
    if (!item) throw new SourceError('NOT_FOUND', '图书不存在');
    const full = resolveDownloadFilePath(item.filePath);
    if (!fs.existsSync(full)) throw new SourceError('NOT_FOUND', '本地文件不存在或已被移动');
    const stat = await fs.promises.stat(full);
    const ext = path.extname(full).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Content-Type', type);
    reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(path.basename(full))}`);
    reply.header('Cache-Control', 'private, max-age=60');
    const range = request.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (m && (m[1] || m[2])) {
        let start = m[1] ? Number(m[1]) : Number.NaN;
        let end = m[2] ? Number(m[2]) : Number.NaN;
        if (Number.isNaN(start) && !Number.isNaN(end)) {
          start = Math.max(0, stat.size - end);
          end = stat.size - 1;
        } else {
          if (Number.isNaN(start)) start = 0;
          if (Number.isNaN(end) || end >= stat.size) end = stat.size - 1;
        }
        if (start > end || start >= stat.size) {
          reply.code(416).header('Content-Range', `bytes */${stat.size}`);
          return reply.send();
        }
        reply.code(206).header('Content-Range', `bytes ${start}-${end}/${stat.size}`).header('Content-Length', end - start + 1);
        return reply.send(fs.createReadStream(full, { start, end }));
      }
    }
    reply.header('Content-Length', stat.size);
    return reply.send(fs.createReadStream(full));
  });

  app.put('/api/library/:id/progress', async (request) => {
    const { id } = request.params as { id: string };
    const body = bodyAs<ReaderProgress>(request);
    const item = db.setProgress(id, sanitizeProgress(body));
    if (!item) throw new SourceError('NOT_FOUND', '图书不存在');
    return { item };
  });

  app.delete('/api/library/:id', async (request) => {
    const { id } = request.params as { id: string };
    const item = db.getLibrary(id);
    if (!item) throw new SourceError('NOT_FOUND', '图书不存在');
    db.deleteLibrary(id);
    try {
      const full = resolveDownloadFilePath(item.filePath);
      await fs.promises.rm(full, { force: true });
    } catch {
      // 记录已删除，文件清理失败不影响结果
    }
    return { deleted: true };
  });

  app.get('/api/policy', async () => ({ policy: loadPolicy() }));

  app.put('/api/policy', async (request) => {
    const body = bodyAs<Policy>(request);
    const policy = savePolicy(sanitizePolicyPatch(body));
    http.clearCache();
    return { policy };
  });

  app.put('/api/sources/:id/policy', async (request) => {
    const { id } = request.params as { id: string };
    registry.statusOf(id);
    const rawBody = request.body;
    const hasPolicyField =
      Boolean(rawBody) &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      Object.prototype.hasOwnProperty.call(rawBody, 'policy');
    if (!hasPolicyField) {
      throw new SourceError('NOT_CONFIGURED', '缺少 policy 字段（传 null 可恢复使用默认策略）');
    }
    const body = rawBody as { policy?: unknown };
    saveSourcePolicy(id, body.policy ?? null);
    http.clearCache(id);
    return { source: registry.statusOf(id) };
  });

  app.post('/api/backup/export', async (request) => {
    const body = bodyAs<{ password?: string; includeSessions: boolean }>(request);
    const result = exportBackup({
      password: String(body.password ?? ''),
      includeSessions: Boolean(body.includeSessions),
      policy: loadPolicy(),
      sourcePolicies: loadSourcePolicies(),
      states: registry.exportEnabledStates(),
      library: db.listLibrary(),
    });
    return { backup: result };
  });

  app.get('/api/backup/file', async (request, reply) => {
    const q = request.query as { name?: string };
    const name = path.basename(String(q.name ?? ''));
    if (!/^[\w.-]+\.(ebookbak|json)$/.test(name)) throw new SourceError('NOT_CONFIGURED', '备份文件名不合法');
    const full = path.join(BACKUP_DIR, name);
    if (!fs.existsSync(full)) throw new SourceError('NOT_FOUND', '备份文件不存在');
    reply.header('Content-Type', 'application/json; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${name}"`);
    return reply.send(fs.createReadStream(full));
  });

  app.post('/api/backup/import', async (request) => {
    const body = bodyAs<{ backup: unknown; password?: string }>(request);
    if (body.backup === undefined || body.backup === null) throw new SourceError('NOT_CONFIGURED', '缺少备份内容');
    const payload = parseBackup(body.backup, String(body.password ?? ''));
    const policyPatch = sanitizePolicyPatch((payload.policy ?? {}) as Partial<Policy>);
    let defaultPolicyChanged = false;
    if (Object.keys(policyPatch).length > 0) {
      const beforePolicy = loadPolicy();
      const nextPolicy = savePolicy(policyPatch);
      defaultPolicyChanged = JSON.stringify(beforePolicy) !== JSON.stringify(nextPolicy);
    }
    const sourcePolicyResult =
      payload.sourcePolicies !== undefined
        ? replaceSourcePolicies(payload.sourcePolicies)
        : { imported: 0, changed: false };
    if (defaultPolicyChanged || sourcePolicyResult.changed) http.clearCache();
    const statesChanged = registry.applyEnabledStates(payload.sources);
    let sessionsImported = 0;
    if (payload.includesSessions && payload.sessions) {
      for (const [sourceId, entry] of Object.entries(payload.sessions)) {
        if (!/^[a-zA-Z0-9_-]+$/.test(sourceId) || !entry || typeof entry !== 'object') continue;
        sessions.importSerialized(sourceId, entry.jar, entry.token);
        sessionsImported++;
      }
      if (sessionsImported > 0) registry.invalidateAllSessions();
    }
    let progressUpdated = 0;
    let progressSkipped = 0;
    for (const raw of payload.library) {
      if (!raw || typeof raw !== 'object') continue;
      const existing = db.getLibrary(String(raw.id ?? ''));
      if (!existing) {
        progressSkipped++;
        continue;
      }
      if (raw.progress && typeof raw.progress === 'object') {
        const incomingAt = Number(raw.progress.updatedAt ?? 0);
        const existingAt = existing.progress?.updatedAt ?? 0;
        if (incomingAt >= existingAt) {
          db.setProgress(existing.id, sanitizeProgress(raw.progress));
          progressUpdated++;
        }
      }
    }
    return {
      policy: defaultPolicyChanged,
      sourcePolicies: sourcePolicyResult.changed,
      statesChanged,
      sessionsImported,
      progressUpdated,
      progressSkipped,
      exportedAt: payload.exportedAt,
    };
  });

  if (webBuilt) {
    await app.register(fastifyStatic, { root: WEB_DIST, prefix: '/', index: ['index.html'] });
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
    }
    if (request.method === 'GET' && webBuilt) {
      return reply.type('text/html; charset=utf-8').sendFile('index.html');
    }
    if (request.method === 'GET') {
      return reply
        .type('text/html; charset=utf-8')
        .send(
          '<!doctype html><meta charset="utf-8"><title>EBook</title><body style="font-family:system-ui;padding:32px;line-height:1.8"><h2>EBook 前端尚未构建</h2><p>请先在项目根目录执行 <code>npm run build</code>，然后重启宿主；开发时也可运行 <code>npm run dev:web</code> 并访问 Vite 输出的地址。</p></body>',
        );
    }
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '资源不存在' } });
  });

  await app.listen({ port: PORT, host: HOST });
  console.log(`EBook host 已启动：http://${HOST}:${PORT}`);
  console.log(`书源数量：${registry.list().length}，浏览器：${browser.availability().message}`);
  console.log(`项目根目录：${ROOT_DIR}`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await app.close();
    } catch {
      // ignore
    }
    registry.dispose();
    await browser.dispose().catch(() => {});
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  // 桌面壳通过 stdin 管道持有宿主；壳退出或崩溃时管道关闭，触发优雅关闭
  if (process.env.EBOOK_PARENT_PIPE === '1') {
    process.stdin.resume();
    process.stdin.on('end', () => void shutdown());
    process.stdin.on('close', () => void shutdown());
  }
}

main().catch((err) => {
  console.error('EBook host 启动失败：', err);
  process.exit(1);
});
