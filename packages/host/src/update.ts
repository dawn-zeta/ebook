import { APP_VERSION, UPDATE_API_BASE, UPDATE_REPO } from './config.ts';
import { SourceError, toSourceError } from './errors.ts';
import type { HttpClient } from './http-client.ts';

export interface UpdateAsset {
  name: string;
  downloadUrl: string;
  size: number | null;
  sha256: string | null;
}

export interface UpdateInfo {
  repo: string;
  platform: string;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  hasRelease: boolean;
  releaseName: string;
  releaseUrl: string;
  releasePageUrl: string;
  publishedAt: string;
  notes: string;
  asset: UpdateAsset | null;
  checkedAt: number;
  cached: boolean;
}

interface ParsedVersion {
  core: [number, number, number];
  pre: string[];
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_NOTES_LENGTH = 6000;

let cached: { at: number; info: UpdateInfo } | null = null;

function parseVersion(raw: string): ParsedVersion | null {
  const s = raw.trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)],
    pre: m[4] ? m[4].split('.').filter(Boolean) : [],
  };
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] > pb.core[i] ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
    if (nx) return -1;
    if (ny) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function safeHttpUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
  } catch {
    return '';
  }
}

function parseDigestSha256(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^sha256:([0-9a-f]{64})$/i.exec(raw.trim());
  return m ? m[1].toLowerCase() : null;
}

function pickAsset(rawAssets: unknown): UpdateAsset | null {
  if (!Array.isArray(rawAssets)) return null;
  const candidates = rawAssets
    .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object')
    .map((a) => ({
      name: typeof a.name === 'string' ? a.name.trim() : '',
      downloadUrl: safeHttpUrl(a.browser_download_url),
      size: typeof a.size === 'number' && Number.isFinite(a.size) && a.size > 0 ? a.size : null,
      sha256: parseDigestSha256(a.digest),
    }))
    .filter((a) => a.name && a.downloadUrl);
  const chosen =
    candidates.find((a) => /^ebook_.*setup\.exe$/i.test(a.name)) ??
    candidates.find((a) => /setup\.exe$/i.test(a.name)) ??
    candidates.find((a) => /\.exe$/i.test(a.name)) ??
    null;
  return chosen;
}

function cleanNotes(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (text.length <= MAX_NOTES_LENGTH) return text;
  return `${text.slice(0, MAX_NOTES_LENGTH)}\n…`;
}

function releasePageUrl(): string {
  return `https://github.com/${UPDATE_REPO}/releases`;
}

function noReleaseInfo(now: number): UpdateInfo {
  return {
    repo: UPDATE_REPO,
    platform: 'desktop',
    currentVersion: APP_VERSION,
    latestVersion: '',
    updateAvailable: false,
    hasRelease: false,
    releaseName: '',
    releaseUrl: '',
    releasePageUrl: releasePageUrl(),
    publishedAt: '',
    notes: '',
    asset: null,
    checkedAt: now,
    cached: false,
  };
}

export async function checkForUpdate(http: HttpClient, force = false): Promise<UpdateInfo> {
  const now = Date.now();
  if (!force && cached && now - cached.at < CACHE_TTL_MS) {
    return { ...cached.info, cached: true };
  }

  const apiUrl = `${UPDATE_API_BASE}/repos/${UPDATE_REPO}/releases/latest`;
  let body: string;
  try {
    const result = await http.request({ id: 'update-check', rps: 2, proxy: 'default' }, apiUrl, {
      headers: { Accept: 'application/vnd.github+json' },
      timeoutMs: 10_000,
      cache: false,
      maxBytes: 1024 * 1024,
    });
    body = result.body;
  } catch (err) {
    const se = toSourceError(err);
    if (se.code === 'NOT_FOUND') {
      const info = noReleaseInfo(now);
      cached = { at: now, info };
      return info;
    }
    if (se.code === 'RATE_LIMITED' || (se.code === 'FORBIDDEN' && se.status === 403)) {
      throw new SourceError('RATE_LIMITED', 'GitHub API 访问受限（未登录请求可能达到频率限制），请稍后再试');
    }
    if (se.code === 'TIMEOUT') {
      throw new SourceError('TIMEOUT', '检查更新超时，请检查网络连接或「请求策略」中的代理设置');
    }
    throw new SourceError('NETWORK', `检查更新失败：${se.message}`);
  }

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    payload = parsed as Record<string, unknown>;
  } catch {
    throw new SourceError('PARSE', '检查更新失败：GitHub 返回的内容无法解析');
  }

  const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
  const latestVersion = tag.replace(/^v/i, '');
  const pageUrl = releasePageUrl();
  const info: UpdateInfo = {
    repo: UPDATE_REPO,
    platform: 'desktop',
    currentVersion: APP_VERSION,
    latestVersion,
    updateAvailable: latestVersion ? compareVersions(latestVersion, APP_VERSION) > 0 : false,
    hasRelease: true,
    releaseName: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : tag,
    releaseUrl: safeHttpUrl(payload.html_url) || pageUrl,
    releasePageUrl: pageUrl,
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : '',
    notes: cleanNotes(payload.body),
    asset: pickAsset(payload.assets),
    checkedAt: now,
    cached: false,
  };
  cached = { at: now, info };
  return info;
}
