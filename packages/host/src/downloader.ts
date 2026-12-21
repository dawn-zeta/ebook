import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Book } from '../../sdk/src/index.ts';
import { DOWNLOAD_DIR } from './config.ts';
import type { AppDb, DownloadRecord, LibraryRecord } from './db.ts';
import { SourceError, toSourceError } from './errors.ts';
import type { HttpClient, SourceProfile } from './http-client.ts';
import type { BrowserManager } from './browser-manager.ts';
import { buildReadableDocument, type OnlineReadResult } from './online-reader.ts';
import type { SourceRegistry } from './registry.ts';
import { assertUrlAllowed, isReadHostAllowed } from './url-safety.ts';

const FORMAT_EXT: Record<string, string> = {
  epub: 'epub',
  pdf: 'pdf',
  txt: 'txt',
  text: 'txt',
  html: 'html',
  htm: 'html',
  htmlz: 'zip',
  mobi: 'mobi',
  azw3: 'azw3',
  kepub: 'kepub.epub',
  'epub-advanced': 'epub',
  fb2: 'fb2',
  djvu: 'djvu',
  zip: 'zip',
  rtf: 'rtf',
  doc: 'doc',
  docx: 'docx',
};

interface DownloadJob {
  id: string;
  book: Book;
  format: string;
}

function buildDirectBook(input: {
  bookId: string;
  sourceId: string;
  format: string;
  url: string;
  title: string;
  authors: string[];
  filename?: string;
  direct?: boolean;
}): Book {
  const label = input.format === 'pdf' ? 'PDF' : input.format === 'epub' ? 'EPUB' : input.format.toUpperCase();
  const extra: Record<string, unknown> = {};
  if (input.direct !== false) {
    extra.directUrl = input.url;
    if (input.filename) extra.directFilename = input.filename;
  }
  return {
    id: input.bookId,
    sourceId: input.sourceId,
    title: input.title,
    authors: input.authors,
    license: 'open-access',
    downloads: [{ format: input.format, label, url: input.url }],
    links: [],
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

function safeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]/g, '_') || 'source';
}

function sanitizeFilename(input: string, fallbackExt: string): string {
  let name = input.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!name) name = 'download';
  const ext = path.extname(name);
  if (!ext && fallbackExt) name = `${name}.${fallbackExt}`;
  if (name.length > 110) {
    const e = path.extname(name);
    name = name.slice(0, 110 - e.length) + e;
  }
  return name;
}

function uniquePath(dir: string, filename: string): string {
  const base = path.join(dir, filename);
  if (!fs.existsSync(base)) return base;
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  for (let i = 2; i < 100; i++) {
    const candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

export function resolveDownloadFilePath(filePath: string): string {
  const full = path.resolve(DOWNLOAD_DIR, filePath);
  const root = path.resolve(DOWNLOAD_DIR);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new SourceError('FORBIDDEN', '非法的文件路径');
  }
  return full;
}

export class Downloader {
  private db: AppDb;
  private http: HttpClient;
  private registry: SourceRegistry;
  private browser?: BrowserManager;
  private queue: string[] = [];
  private jobs = new Map<string, DownloadJob>();
  private running = 0;
  private readonly concurrency = 2;

  constructor(deps: { db: AppDb; http: HttpClient; registry: SourceRegistry; browser?: BrowserManager }) {
    this.db = deps.db;
    this.http = deps.http;
    this.registry = deps.registry;
    this.browser = deps.browser;
    const interrupted = this.db.failInterruptedDownloads('服务重启导致下载中断，请重新下载');
    if (interrupted > 0) {
      // 仅记录，不抛出
      console.warn(`[downloader] 已标记 ${interrupted} 个因重启中断的下载任务`);
    }
  }

  async enqueue(input: { bookId: string; format: string }): Promise<DownloadRecord> {
    const book = this.registry.getBook(input.bookId);
    if (!book) throw new SourceError('NOT_FOUND', '未找到该图书的搜索缓存，请重新搜索后再下载');
    const format = input.format.trim().toLowerCase();
    if (!format) throw new SourceError('NOT_CONFIGURED', '必须指定下载格式');
    const hasOption = book.downloads.some((d) => d.format.toLowerCase() === format);
    const canResolve = await this.registry.supportsResolveDownload(book.sourceId);
    if (!hasOption && !canResolve) {
      throw new SourceError('NOT_FOUND', `该来源没有提供 ${format} 格式的下载`);
    }
    const active = this.db
      .listDownloads(200)
      .find((d) => d.bookId === book.id && d.format === format && (d.status === 'queued' || d.status === 'running'));
    if (active) return active;
    const id = `dl_${randomUUID().slice(0, 8)}`;
    const directUrl = typeof book.extra?.directUrl === 'string' ? book.extra.directUrl : null;
    const record = this.db.createDownload({
      id,
      sourceId: book.sourceId,
      bookId: book.id,
      title: book.title,
      authors: book.authors,
      format,
      license: book.license,
      directUrl,
    });
    this.jobs.set(id, { id, book, format });
    this.queue.push(id);
    void this.pump();
    return record;
  }

  async enqueueDirect(input: {
    bookId?: string;
    sourceId: string;
    format: string;
    url: string;
    title?: string;
    authors?: string[];
    filename?: string;
  }): Promise<DownloadRecord> {
    const sourceId = input.sourceId.trim();
    if (!sourceId) throw new SourceError('NOT_CONFIGURED', '必须指定下载来源');
    const runtime = this.registry.getRuntime(sourceId);
    const manifest = runtime.manifest;
    const format = input.format.trim().toLowerCase();
    if (!format) throw new SourceError('NOT_CONFIGURED', '必须指定下载格式');
    if (format === 'html' || format === 'htm') {
      throw new SourceError('UNSUPPORTED', '该链接是网页格式，请直接在线阅读或保存原网页');
    }
    if (!FORMAT_EXT[format]) throw new SourceError('UNSUPPORTED', `暂不支持直接下载 ${format} 格式`);
    let parsed: URL;
    try {
      parsed = await assertUrlAllowed(input.url.trim());
    } catch (err) {
      throw toSourceError(err);
    }
    if (!isReadHostAllowed(parsed.hostname, manifest)) {
      throw new SourceError('FORBIDDEN', '下载地址不属于该书源声明的站点域名，已阻止下载');
    }
    const directUrl = parsed.toString();
    const filename = input.filename?.trim() || '';
    const sourceBookId = input.bookId?.trim().slice(0, 200) || '';
    const useResolver = (await this.registry.supportsResolveDownload(sourceId)) && Boolean(sourceBookId);
    const bookId =
      useResolver
        ? sourceBookId
        : `direct_${createHash('sha1').update(`${sourceId}|${format}|${directUrl}`).digest('hex').slice(0, 16)}`;
    const title = input.title?.trim() || (filename ? path.basename(filename) : '') || '未命名文档';
    const authors = (input.authors ?? []).map(String).map((a) => a.trim()).filter(Boolean);
    const book = buildDirectBook({
      bookId,
      sourceId,
      format,
      url: directUrl,
      title,
      authors,
      filename,
      direct: !useResolver,
    });
    this.registry.rememberBook(book);
    return this.enqueue({ bookId, format });
  }

  async saveReadableContent(
    sourceId: string,
    page: OnlineReadResult,
    meta: { bookId?: string; title?: string; authors?: string[] } = {},
  ): Promise<{ download: DownloadRecord; libraryItem: LibraryRecord }> {
    const runtime = this.registry.getRuntime(sourceId);
    const manifest = runtime.manifest;
    const title = (meta.title || page.title || '在线阅读内容').trim().slice(0, 200) || '在线阅读内容';
    let authors = (meta.authors ?? []).map(String).map((a) => a.trim()).filter(Boolean);
    if (authors.length === 0 && page.authors) {
      authors = page.authors
        .split(/\s*[/、;；]\s*/)
        .map((a) => a.trim())
        .filter(Boolean);
    }
    const bookId =
      meta.bookId?.trim().slice(0, 200) ||
      `saved_${createHash('sha1').update(`${sourceId}|${page.url}`).digest('hex').slice(0, 16)}`;
    const html = buildReadableDocument(page);
    const dir = path.join(DOWNLOAD_DIR, safeSegment(sourceId));
    await fs.promises.mkdir(dir, { recursive: true });
    let format = 'pdf';
    let destPath = uniquePath(dir, sanitizeFilename(`${title}.pdf`, 'pdf'));
    let saved = false;
    if (this.browser && this.browser.availability().available) {
      try {
        await this.browser.runHeadless(
          sourceId,
          async (_context, pageHandle) => {
            await pageHandle.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await pageHandle.waitForTimeout(250);
            await pageHandle.emulateMedia({ media: 'print' });
            await pageHandle.pdf({
              path: destPath,
              format: 'A4',
              printBackground: true,
              margin: { top: '16mm', bottom: '16mm', left: '15mm', right: '15mm' },
            });
          },
          manifest.proxy,
        );
        const stat = await fs.promises.stat(destPath);
        if (stat.size > 0) saved = true;
        else await fs.promises.rm(destPath, { force: true });
      } catch (err) {
        await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
        this.registry.recordLog(sourceId, `生成 PDF 失败，已改存 HTML：${toSourceError(err).message}`);
      }
    }
    if (!saved) {
      format = 'html';
      destPath = uniquePath(dir, sanitizeFilename(`${title}.html`, 'html'));
      await fs.promises.writeFile(destPath, html, 'utf8');
    }
    const stat = await fs.promises.stat(destPath);
    if (stat.size <= 0) {
      await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
      throw new SourceError('PARSE', '保存阅读内容失败：生成的文件为空');
    }
    const relative = path.relative(DOWNLOAD_DIR, destPath);
    const id = `dl_${randomUUID().slice(0, 8)}`;
    const libraryId = `lib_${randomUUID().slice(0, 8)}`;
    const license = manifest.license || 'external';
    try {
      this.db.createDownload({
        id,
        sourceId,
        bookId,
        title,
        authors,
        format,
        license,
        directUrl: page.url,
      });
      this.db.markDownloadRunning(id);
      this.db.createLibrary({
        id: libraryId,
        sourceId,
        bookId,
        title,
        authors,
        cover: null,
        format,
        license,
        filePath: relative,
        size: stat.size,
      });
      this.db.markDownloadDone(id, relative, stat.size, libraryId);
    } catch (err) {
      this.db.markDownloadError(id, toSourceError(err).message);
      await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
      throw err;
    }
    this.registry.recordLog(sourceId, `已保存在线阅读内容：《${title}》(${format.toUpperCase()}, ${stat.size} 字节)`);
    return {
      download: this.db.getDownload(id) as DownloadRecord,
      libraryItem: this.db.getLibrary(libraryId) as LibraryRecord,
    };
  }

  private async pump(): Promise<void> {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const id = this.queue.shift() as string;
      this.running++;
      void this.runJob(id).finally(() => {
        this.running--;
        void this.pump();
      });
    }
  }

  private async runJob(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    const { book, format } = job;
    try {
      const runtime = this.registry.getRuntime(book.sourceId);
      const manifest = runtime.manifest;
      this.db.markDownloadRunning(id);
      let url = '';
      let headers: Record<string, string> | undefined;
      let filenameHint = '';
      const option = book.downloads.find((d) => d.format.toLowerCase() === format);
      const directUrl = typeof book.extra?.directUrl === 'string' ? book.extra.directUrl : '';
      const directFilename = typeof book.extra?.directFilename === 'string' ? book.extra.directFilename : '';
      if (directUrl) {
        url = directUrl;
        filenameHint = directFilename;
      } else if (runtime.resolveDownload && (await this.registry.supportsResolveDownload(book.sourceId))) {
        try {
          const resolved = await runtime.resolveDownload(book.id, format);
          if (!resolved || typeof resolved.url !== 'string' || !/^https?:\/\//i.test(resolved.url)) {
            throw new SourceError('PARSE', 'resolveDownload 未返回合法的下载地址');
          }
          url = resolved.url;
          headers = resolved.headers;
          filenameHint = resolved.filename || '';
        } catch (err) {
          const se = toSourceError(err);
          if (!(option && /未实现 resolveDownload/.test(se.message))) throw se;
          url = option.url;
        }
      } else if (option) {
        url = option.url;
      } else {
        throw new SourceError('NOT_FOUND', `该来源没有提供 ${format} 格式的下载`);
      }
      const ext = FORMAT_EXT[format] || format.replace(/[^a-z0-9]/g, '') || 'bin';
      const rawName = filenameHint ? path.basename(filenameHint) : `${book.title}.${ext}`;
      const filename = sanitizeFilename(rawName, ext);
      const dir = path.join(DOWNLOAD_DIR, safeSegment(book.sourceId));
      await fs.promises.mkdir(dir, { recursive: true });
      const destPath = uniquePath(dir, filename);
      const profile: SourceProfile = {
        id: book.sourceId,
        rps: manifest.rateLimit?.rps,
        headers: manifest.headers,
        proxy: manifest.proxy,
        auth: manifest.auth,
      };
      let lastSave = 0;
      const result = await this.http.download(profile, url, destPath, {
        headers,
        timeoutMs: manifest.timeoutMs && manifest.timeoutMs > 60000 ? manifest.timeoutMs : 10 * 60 * 1000,
        onProgress: (received, total) => {
          const now = Date.now();
          if (now - lastSave > 300) {
            lastSave = now;
            this.db.updateDownloadProgress(id, received, total);
          }
        },
      });
      if (result.bytes <= 0) throw new SourceError('PARSE', '下载结果为空文件');
      const relative = path.relative(DOWNLOAD_DIR, destPath);
      const libraryId = `lib_${randomUUID().slice(0, 8)}`;
      this.db.createLibrary({
        id: libraryId,
        sourceId: book.sourceId,
        bookId: book.id,
        title: book.title,
        authors: book.authors,
        cover: book.cover ?? null,
        format,
        license: book.license,
        filePath: relative,
        size: result.bytes,
      });
      this.db.markDownloadDone(id, relative, result.bytes, libraryId);
      this.registry.recordLog(book.sourceId, `下载完成：《${book.title}》(${format}, ${result.bytes} 字节)`);
    } catch (err) {
      const se = toSourceError(err);
      this.db.markDownloadError(id, se.message);
      try {
        this.registry.recordLog(book.sourceId, `下载失败：《${book.title}》${se.message}`);
      } catch {
        // 书源可能已被移除
      }
    } finally {
      this.jobs.delete(id);
    }
  }

  async retry(downloadId: string): Promise<DownloadRecord> {
    const record = this.db.getDownload(downloadId);
    if (!record) throw new SourceError('NOT_FOUND', '未找到下载记录');
    if (record.status !== 'error') throw new SourceError('UNSUPPORTED', '只有失败的下载可以重试');
    if (record.directUrl) {
      const runtime = this.registry.getRuntime(record.sourceId);
      const useResolver =
        (await this.registry.supportsResolveDownload(record.sourceId)) && !record.bookId.startsWith('direct_');
      const book = buildDirectBook({
        bookId: record.bookId,
        sourceId: record.sourceId,
        format: record.format,
        url: record.directUrl,
        title: record.title,
        authors: record.authors,
        direct: !useResolver,
      });
      this.registry.rememberBook(book);
      return this.enqueue({ bookId: record.bookId, format: record.format });
    }
    return this.enqueue({ bookId: record.bookId, format: record.format });
  }
}
