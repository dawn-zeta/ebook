import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH } from './config.ts';

export type DownloadStatus = 'queued' | 'running' | 'done' | 'error';

export interface DownloadRecord {
  id: string;
  sourceId: string;
  bookId: string;
  title: string;
  authors: string[];
  format: string;
  license: string;
  status: DownloadStatus;
  bytes: number;
  totalBytes: number | null;
  error: string | null;
  filePath: string | null;
  libraryId: string | null;
  directUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ReaderProgress {
  kind?: string;
  location?: string;
  page?: number;
  scrollRatio?: number;
  percent?: number;
  updatedAt?: number;
}

export interface LibraryRecord {
  id: string;
  sourceId: string;
  bookId: string;
  title: string;
  authors: string[];
  cover: string | null;
  format: string;
  license: string | null;
  filePath: string;
  size: number;
  progress: ReaderProgress | null;
  addedAt: number;
  updatedAt: number;
}

export interface CreateDownloadInput {
  id: string;
  sourceId: string;
  bookId: string;
  title: string;
  authors: string[];
  format: string;
  license: string;
  directUrl?: string | null;
}

export interface CreateLibraryInput {
  id: string;
  sourceId: string;
  bookId: string;
  title: string;
  authors: string[];
  cover?: string | null;
  format: string;
  license?: string | null;
  filePath: string;
  size: number;
}

function parseAuthors(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function rowToDownload(row: Record<string, unknown>): DownloadRecord {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    bookId: String(row.book_id),
    title: String(row.title),
    authors: parseAuthors(row.authors),
    format: String(row.format),
    license: String(row.license ?? ''),
    status: String(row.status) as DownloadStatus,
    bytes: Number(row.bytes ?? 0),
    totalBytes: row.total_bytes === null || row.total_bytes === undefined ? null : Number(row.total_bytes),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    filePath: row.file_path === null || row.file_path === undefined ? null : String(row.file_path),
    libraryId: row.library_id === null || row.library_id === undefined ? null : String(row.library_id),
    directUrl: row.direct_url === null || row.direct_url === undefined ? null : String(row.direct_url),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToLibrary(row: Record<string, unknown>): LibraryRecord {
  let progress: ReaderProgress | null = null;
  if (row.progress) {
    try {
      progress = JSON.parse(String(row.progress)) as ReaderProgress;
    } catch {
      progress = null;
    }
  }
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    bookId: String(row.book_id),
    title: String(row.title),
    authors: parseAuthors(row.authors),
    cover: row.cover === null || row.cover === undefined ? null : String(row.cover),
    format: String(row.format),
    license: row.license === null || row.license === undefined ? null : String(row.license),
    filePath: String(row.file_path),
    size: Number(row.size ?? 0),
    progress,
    addedAt: Number(row.added_at),
    updatedAt: Number(row.updated_at),
  };
}

export class AppDb {
  private db: DatabaseSync;

  constructor(dbPath: string = DB_PATH) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS downloads (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        book_id TEXT NOT NULL,
        title TEXT NOT NULL,
        authors TEXT NOT NULL DEFAULT '[]',
        format TEXT NOT NULL,
        license TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER,
        error TEXT,
        file_path TEXT,
        library_id TEXT,
        direct_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS library (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        book_id TEXT NOT NULL,
        title TEXT NOT NULL,
        authors TEXT NOT NULL DEFAULT '[]',
        cover TEXT,
        format TEXT NOT NULL,
        license TEXT,
        file_path TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        progress TEXT,
        added_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const downloadCols = this.db.prepare('PRAGMA table_info(downloads)').all() as Array<{ name?: string }>;
    if (!downloadCols.some((c) => c.name === 'direct_url')) {
      this.db.exec('ALTER TABLE downloads ADD COLUMN direct_url TEXT');
    }
  }

  createDownload(input: CreateDownloadInput): DownloadRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO downloads (id, source_id, book_id, title, authors, format, license, status, bytes, direct_url, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sourceId,
        input.bookId,
        input.title,
        JSON.stringify(input.authors ?? []),
        input.format,
        input.license,
        input.directUrl ?? null,
        now,
        now,
      );
    return this.getDownload(input.id) as DownloadRecord;
  }

  getDownload(id: string): DownloadRecord | null {
    const row = this.db.prepare('SELECT * FROM downloads WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToDownload(row) : null;
  }

  listDownloads(limit = 100): DownloadRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM downloads ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(rowToDownload);
  }

  markDownloadRunning(id: string): void {
    this.db
      .prepare("UPDATE downloads SET status = 'running', bytes = 0, total_bytes = NULL, error = NULL, updated_at = ? WHERE id = ?")
      .run(Date.now(), id);
  }

  updateDownloadProgress(id: string, bytes: number, totalBytes: number | null): void {
    this.db
      .prepare("UPDATE downloads SET bytes = ?, total_bytes = ?, updated_at = ? WHERE id = ? AND status = 'running'")
      .run(bytes, totalBytes, Date.now(), id);
  }

  markDownloadDone(id: string, filePath: string, size: number, libraryId: string): void {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE downloads SET status = 'done', bytes = ?, total_bytes = ?, file_path = ?, library_id = ?, error = NULL, updated_at = ? WHERE id = ?",
      )
      .run(size, size, filePath, libraryId, now, id);
  }

  markDownloadError(id: string, message: string): void {
    this.db
      .prepare("UPDATE downloads SET status = 'error', error = ?, updated_at = ? WHERE id = ?")
      .run(message.slice(0, 1000), Date.now(), id);
  }

  failInterruptedDownloads(message: string): number {
    const res = this.db
      .prepare("UPDATE downloads SET status = 'error', error = ?, updated_at = ? WHERE status IN ('queued', 'running')")
      .run(message, Date.now());
    return Number(res.changes ?? 0);
  }

  clearDownloadHistory(): { cleared: number; active: number } {
    const activeRow = this.db
      .prepare("SELECT COUNT(*) AS n FROM downloads WHERE status IN ('queued', 'running')")
      .get() as { n?: number } | undefined;
    const res = this.db.prepare("DELETE FROM downloads WHERE status IN ('done', 'error')").run();
    return { cleared: Number(res.changes ?? 0), active: Number(activeRow?.n ?? 0) };
  }

  createLibrary(input: CreateLibraryInput): LibraryRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO library (id, source_id, book_id, title, authors, cover, format, license, file_path, size, added_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sourceId,
        input.bookId,
        input.title,
        JSON.stringify(input.authors ?? []),
        input.cover ?? null,
        input.format,
        input.license ?? null,
        input.filePath,
        input.size,
        now,
        now,
      );
    return this.getLibrary(input.id) as LibraryRecord;
  }

  getLibrary(id: string): LibraryRecord | null {
    const row = this.db.prepare('SELECT * FROM library WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToLibrary(row) : null;
  }

  listLibrary(): LibraryRecord[] {
    const rows = this.db.prepare('SELECT * FROM library ORDER BY added_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map(rowToLibrary);
  }

  setProgress(id: string, progress: ReaderProgress): LibraryRecord | null {
    const item = this.getLibrary(id);
    if (!item) return null;
    const payload: ReaderProgress = { ...progress, updatedAt: progress.updatedAt ?? Date.now() };
    this.db
      .prepare('UPDATE library SET progress = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(payload), Date.now(), id);
    return this.getLibrary(id);
  }

  deleteLibrary(id: string): LibraryRecord | null {
    const item = this.getLibrary(id);
    if (!item) return null;
    this.db.prepare('DELETE FROM library WHERE id = ?').run(id);
    return item;
  }

  close(): void {
    this.db.close();
  }
}
