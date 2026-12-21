import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Book } from '../../sdk/src/index.ts';
import { DOWNLOAD_DIR } from './config.ts';
import type { AppDb, DownloadRecord } from './db.ts';
import { SourceError, toSourceError } from './errors.ts';
import type { HttpClient, SourceProfile } from './http-client.ts';
import type { SourceRegistry } from './registry.ts';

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
  private queue: string[] = [];
  private jobs = new Map<string, DownloadJob>();
  private running = 0;
  private readonly concurrency = 2;

  constructor(deps: { db: AppDb; http: HttpClient; registry: SourceRegistry }) {
    this.db = deps.db;
    this.http = deps.http;
    this.registry = deps.registry;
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
    const runtime = this.registry.getRuntime(book.sourceId);
    if (!hasOption && !runtime.resolveDownload) {
      throw new SourceError('NOT_FOUND', `该来源没有提供 ${format} 格式的下载`);
    }
    const active = this.db
      .listDownloads(200)
      .find((d) => d.bookId === book.id && d.format === format && (d.status === 'queued' || d.status === 'running'));
    if (active) return active;
    const id = `dl_${randomUUID().slice(0, 8)}`;
    const record = this.db.createDownload({
      id,
      sourceId: book.sourceId,
      bookId: book.id,
      title: book.title,
      authors: book.authors,
      format,
      license: book.license,
    });
    this.jobs.set(id, { id, book, format });
    this.queue.push(id);
    void this.pump();
    return record;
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
      if (runtime.resolveDownload) {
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
    return this.enqueue({ bookId: record.bookId, format: record.format });
  }
}
