import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BACKUP_DIR, SESSION_DIR } from './config.ts';
import type { LibraryRecord } from './db.ts';
import { SourceError } from './errors.ts';
import type { Policy, PolicyOverride } from './policy.ts';

export interface BackupLibraryItem {
  id: string;
  sourceId: string;
  bookId: string;
  title: string;
  authors: string[];
  format: string;
  progress: LibraryRecord['progress'];
}

export interface BackupSessionEntry {
  jar?: object;
  token?: string;
}

export interface BackupPayload {
  app: 'ebook';
  version: 1;
  exportedAt: string;
  policy: Policy;
  sourcePolicies?: Record<string, PolicyOverride>;
  sources: Record<string, { enabled: boolean }>;
  includesSessions: boolean;
  sessions?: Record<string, BackupSessionEntry>;
  library: BackupLibraryItem[];
}

interface BackupEnvelope {
  format: 'ebook-backup';
  version: 1;
  createdAt: string;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string; ciphertext: string };
}

export interface BackupExportResult {
  file: string;
  relativeFile: string;
  bytes: number;
  createdAt: string;
  encrypted: boolean;
  includesSessions: boolean;
  libraryCount: number;
  sessionCount: number;
}

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

function deriveKey(password: string, salt: Buffer, N: number, r: number, p: number): Buffer {
  return crypto.scryptSync(password, salt, KEY_LEN, { N, r, p, maxmem: 256 * 1024 * 1024 });
}

export function collectSessionsFromDisk(): Record<string, BackupSessionEntry> {
  const out: Record<string, BackupSessionEntry> = {};
  if (!fs.existsSync(SESSION_DIR)) return out;
  for (const name of fs.readdirSync(SESSION_DIR).filter((f) => f.endsWith('.json'))) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(SESSION_DIR, name), 'utf8')) as BackupSessionEntry;
      const id = name.replace(/\.json$/, '');
      const entry: BackupSessionEntry = {};
      if (raw.jar) entry.jar = raw.jar;
      if (typeof raw.token === 'string' && raw.token) entry.token = raw.token;
      if (entry.jar || entry.token) out[id] = entry;
    } catch {
      // 跳过损坏的会话文件
    }
  }
  return out;
}

export function exportBackup(opts: {
  password?: string;
  includeSessions: boolean;
  policy: Policy;
  sourcePolicies?: Record<string, PolicyOverride>;
  states: Record<string, { enabled: boolean }>;
  library: LibraryRecord[];
}): BackupExportResult {
  const password = opts.password ?? '';
  if (password.length > 0 && password.length < 6) {
    throw new SourceError('NOT_CONFIGURED', '备份密码至少需要 6 位（留空则导出未加密备份）');
  }
  const encrypted = password.length > 0;
  const sessions = opts.includeSessions ? collectSessionsFromDisk() : undefined;
  const createdAt = new Date().toISOString();
  const payload: BackupPayload = {
    app: 'ebook',
    version: 1,
    exportedAt: createdAt,
    policy: opts.policy,
    sourcePolicies: opts.sourcePolicies ?? {},
    sources: opts.states,
    includesSessions: opts.includeSessions,
    library: opts.library.map((item) => ({
      id: item.id,
      sourceId: item.sourceId,
      bookId: item.bookId,
      title: item.title,
      authors: item.authors,
      format: item.format,
      progress: item.progress,
    })),
  };
  if (sessions) payload.sessions = sessions;

  let text: string;
  if (encrypted) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = deriveKey(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from('ebook-backup-v1', 'utf8'));
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope: BackupEnvelope = {
      format: 'ebook-backup',
      version: 1,
      createdAt,
      kdf: { name: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString('base64') },
      cipher: {
        name: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      },
    };
    text = JSON.stringify(envelope, null, 2);
  } else {
    // 未设置密码时直接导出明文 JSON，便于查看与手工编辑
    text = JSON.stringify(payload, null, 2);
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = createdAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-').replace('Z', '');
  const baseName = `ebook-backup-${stamp}${opts.includeSessions ? '-with-sessions' : ''}`;
  const fileName = encrypted ? `${baseName}.ebookbak` : `${baseName}-plain.json`;
  const file = path.join(BACKUP_DIR, fileName);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return {
    file,
    relativeFile: path.relative(path.resolve(BACKUP_DIR, '..', '..'), file).replace(/\\/g, '/'),
    bytes: Buffer.byteLength(text, 'utf8'),
    createdAt,
    encrypted,
    includesSessions: opts.includeSessions,
    libraryCount: payload.library.length,
    sessionCount: sessions ? Object.keys(sessions).length : 0,
  };
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 1 && (n & (n - 1)) === 0;
}

function normalizePayload(payload: BackupPayload): BackupPayload {
  if (!payload || typeof payload !== 'object' || payload.app !== 'ebook') {
    throw new SourceError('PARSE', '备份内容格式不正确');
  }
  if (payload.version !== undefined && payload.version !== 1) {
    throw new SourceError('PARSE', `不支持的备份版本：${String(payload.version)}`);
  }
  if (!payload.policy || typeof payload.policy !== 'object') payload.policy = {} as Policy;
  if (!payload.sources || typeof payload.sources !== 'object') payload.sources = {};
  if (!Array.isArray(payload.library)) payload.library = [];
  return payload;
}

function decryptEnvelope(env: Partial<BackupEnvelope>, password: string): BackupPayload {
  if (!password) throw new SourceError('NOT_CONFIGURED', '导入加密备份需要输入备份密码');
  if (env.version !== 1) throw new SourceError('PARSE', `不支持的备份版本：${String(env.version)}`);
  const kdf = env.kdf;
  const cipherInfo = env.cipher;
  if (!kdf || kdf.name !== 'scrypt' || !cipherInfo || cipherInfo.name !== 'aes-256-gcm') {
    throw new SourceError('PARSE', '备份文件的加密参数不受支持');
  }
  const N = Number(kdf.N);
  const r = Number(kdf.r);
  const p = Number(kdf.p);
  if (!isPowerOfTwo(N) || N > 1 << 20 || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) {
    throw new SourceError('PARSE', '备份文件的 KDF 参数超出允许范围');
  }
  let salt: Buffer;
  let iv: Buffer;
  let tag: Buffer;
  let ciphertext: Buffer;
  try {
    salt = Buffer.from(String(kdf.salt), 'base64');
    iv = Buffer.from(String(cipherInfo.iv), 'base64');
    tag = Buffer.from(String(cipherInfo.tag), 'base64');
    ciphertext = Buffer.from(String(cipherInfo.ciphertext), 'base64');
  } catch {
    throw new SourceError('PARSE', '备份文件内容编码无效');
  }
  if (salt.length === 0 || iv.length !== 12 || tag.length !== 16) {
    throw new SourceError('PARSE', '备份文件的加密参数长度无效');
  }
  try {
    const key = deriveKey(password, salt, N, r, p);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from('ebook-backup-v1', 'utf8'));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const payload = JSON.parse(plaintext.toString('utf8')) as BackupPayload;
    return normalizePayload(payload);
  } catch (err) {
    if (err instanceof SourceError) throw err;
    throw new SourceError('PARSE', '解密失败：密码错误或备份文件已损坏');
  }
}

export function parseBackup(raw: unknown, password: string): BackupPayload {
  let obj: unknown;
  try {
    obj = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  } catch (err) {
    throw new SourceError('PARSE', `备份文件解析失败：${(err as Error).message}`);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new SourceError('PARSE', '不是有效的备份文件');
  }
  const env = obj as Partial<BackupEnvelope> & Partial<BackupPayload>;
  if (env.format === 'ebook-backup') {
    return decryptEnvelope(env, password);
  }
  if (env.app === 'ebook') {
    // 明文备份无需密码
    return normalizePayload(env as BackupPayload);
  }
  throw new SourceError('PARSE', '不是 EBook 备份文件（缺少 app 或 format 标识）');
}
