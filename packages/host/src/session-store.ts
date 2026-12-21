import fs from 'node:fs';
import path from 'node:path';
import { CookieJar } from 'tough-cookie';
import { SESSION_DIR } from './config.ts';

interface SessionFile {
  jar?: object;
  token?: string;
  updatedAt?: string;
}

interface CacheEntry {
  jar: CookieJar;
  token?: string;
}

export class SessionStore {
  private cache = new Map<string, CacheEntry>();

  private filePath(sourceId: string): string {
    return path.join(SESSION_DIR, `${sourceId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  }

  private ensureDir(): void {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
  }

  private load(sourceId: string): CacheEntry {
    const cached = this.cache.get(sourceId);
    if (cached) return cached;
    let entry: CacheEntry = { jar: new CookieJar() };
    const file = this.filePath(sourceId);
    try {
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as SessionFile;
        if (raw.jar) entry.jar = CookieJar.deserializeSync(raw.jar as never);
        if (typeof raw.token === 'string') entry.token = raw.token;
      }
    } catch {
      entry = { jar: new CookieJar() };
    }
    this.cache.set(sourceId, entry);
    return entry;
  }

  private persist(sourceId: string, entry: CacheEntry): void {
    this.ensureDir();
    const payload: SessionFile = {
      jar: entry.jar.serializeSync() as unknown as object,
      token: entry.token,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(this.filePath(sourceId), JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  getCookieJar(sourceId: string): CookieJar {
    return this.load(sourceId).jar;
  }

  save(sourceId: string): void {
    this.persist(sourceId, this.load(sourceId));
  }

  cookieStringFor(sourceId: string, url: string): string {
    try {
      return this.load(sourceId).jar.getCookieStringSync(url);
    } catch {
      return '';
    }
  }

  setCookiesFromSetCookie(sourceId: string, url: string, setCookies: string[]): void {
    if (setCookies.length === 0) return;
    const entry = this.load(sourceId);
    let changed = false;
    for (const sc of setCookies) {
      try {
        entry.jar.setCookieSync(sc, url, { ignoreError: true });
        changed = true;
      } catch {
        // 忽略无法解析的 Set-Cookie
      }
    }
    if (changed) this.persist(sourceId, entry);
  }

  importCookieString(sourceId: string, url: string, raw: string): number {
    const entry = this.load(sourceId);
    let count = 0;
    for (const part of raw.split(';')) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const name = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (!name) continue;
      try {
        entry.jar.setCookieSync(`${name}=${value}; Path=/`, url, { ignoreError: true });
        count++;
      } catch {
        // 跳过非法条目
      }
    }
    if (count > 0) this.persist(sourceId, entry);
    return count;
  }

  importBrowserCookies(
    sourceId: string,
    cookies: Array<{ name: string; value: string; domain: string; path: string; expires: number; httpOnly?: boolean; secure?: boolean }>,
  ): number {
    const entry = this.load(sourceId);
    let count = 0;
    for (const c of cookies) {
      if (!c.name || !c.domain) continue;
      const host = c.domain.replace(/^\./, '');
      const scheme = c.secure ? 'https' : 'http';
      const url = `${scheme}://${host}${c.path || '/'}`;
      const attrs = [`Path=${c.path || '/'}`, `Domain=${c.domain}`];
      if (c.secure) attrs.push('Secure');
      if (c.httpOnly) attrs.push('HttpOnly');
      if (c.expires && c.expires > 0) attrs.push(`Expires=${new Date(c.expires * 1000).toUTCString()}`);
      try {
        entry.jar.setCookieSync(`${c.name}=${c.value}; ${attrs.join('; ')}`, url, { ignoreError: true });
        count++;
      } catch {
        // ignore
      }
    }
    if (count > 0) this.persist(sourceId, entry);
    return count;
  }

  cookieNames(sourceId: string): string[] {
    const entry = this.load(sourceId);
    const names = new Set<string>();
    for (const c of entry.jar.serializeSync().cookies ?? []) {
      if (c.key) names.add(c.key);
    }
    return [...names];
  }

  hasRequiredCookies(sourceId: string, required: string[] | undefined): boolean {
    if (!required || required.length === 0) return false;
    const names = new Set(this.cookieNames(sourceId));
    return required.every((n) => names.has(n));
  }

  getToken(sourceId: string): string | undefined {
    return this.load(sourceId).token;
  }

  setToken(sourceId: string, token: string): void {
    const entry = this.load(sourceId);
    entry.token = token.trim();
    this.persist(sourceId, entry);
  }

  importSerialized(sourceId: string, jar: object | undefined, token?: string): void {
    let parsed = new CookieJar();
    if (jar) {
      try {
        parsed = CookieJar.deserializeSync(jar as never);
      } catch {
        parsed = new CookieJar();
      }
    }
    const entry: CacheEntry = { jar: parsed };
    if (typeof token === 'string' && token.trim()) entry.token = token.trim();
    this.cache.set(sourceId, entry);
    this.persist(sourceId, entry);
  }

  clear(sourceId: string): void {
    this.cache.delete(sourceId);
    const file = this.filePath(sourceId);
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }

  hasAnySession(sourceId: string): boolean {
    const entry = this.load(sourceId);
    const cookies = entry.jar.serializeSync().cookies ?? [];
    return cookies.length > 0 || Boolean(entry.token);
  }
}
