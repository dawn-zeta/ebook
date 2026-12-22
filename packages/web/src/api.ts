export type LicenseCode = 'public-domain' | 'open-access' | 'metadata-only' | 'external' | 'copyrighted';

export interface DownloadOption {
  format: string;
  label?: string;
  url: string;
}

export interface BookLink {
  label: string;
  url: string;
}

export interface Book {
  id: string;
  sourceId: string;
  title: string;
  authors: string[];
  cover?: string;
  language?: string;
  year?: string;
  description?: string;
  license: LicenseCode;
  licenseNote?: string;
  downloads: DownloadOption[];
  links: BookLink[];
  onlineReadUrl?: string;
  portal?: boolean;
  extra?: Record<string, unknown>;
}

export interface OnlineReadPage {
  sourceId: string;
  sourceName: string;
  url: string;
  requestedUrl: string;
  title: string;
  authors?: string;
  siteName?: string;
  html: string;
  textLength: number;
  mode: 'static' | 'rendered' | 'api';
  prevUrl?: string;
  nextUrl?: string;
  prevLabel?: string;
  nextLabel?: string;
  downloads?: DownloadOption[];
  truncated: boolean;
  fetchedAt: number;
}

export interface SessionInfo {
  hasCookies: boolean;
  cookieCount: number;
  hasToken: boolean;
  loggedIn: boolean;
  message?: string;
  checkedAt?: number;
}

export interface AuthConfig {
  type: 'none' | 'cookie' | 'token' | 'browser-session';
  loginUrl?: string;
  cookieUrl?: string;
  requiredCookies?: string[];
  loginDomains?: string[];
  tokenLabel?: string;
  tokenHint?: string;
  tokenHeader?: string;
  tokenPrefix?: string;
  tokenQueryParam?: string;
  verifyUrl?: string;
  verifyContains?: string;
  verifyNotContains?: string;
}

export type PolicyOverride = Partial<Policy>;

export interface SourcePolicyInfo {
  override: PolicyOverride;
  effective: Policy;
  manifest: { rps?: number; timeoutMs?: number; proxy?: 'default' | 'direct' };
}

export interface SourceStatus {
  id: string;
  name: string;
  version: string;
  type: 'plugin' | 'rule' | 'portal';
  description?: string;
  homepage?: string;
  license: LicenseCode;
  licenseNote?: string;
  domains: string[];
  readDomains?: string[];
  category: 'book' | 'paper';
  experimental: boolean;
  enabled: boolean;
  searchPriority?: number;
  custom: boolean;
  storage?: string;
  requiresBrowser: boolean;
  auth?: AuthConfig;
  canBrowserLogin: boolean;
  canImportCookie: boolean;
  canImportToken: boolean;
  session: SessionInfo;
  loginWindowOpen: boolean;
  activeWindow: { purpose: string; openedAt: number } | null;
  cooldown: { active: boolean; until?: number; reason?: string };
  logs: string[];
  errors: string[];
  policy?: SourcePolicyInfo;
}

export interface CustomSourceValidateResult {
  valid: boolean;
  errors: string[];
  summary: {
    id: string;
    name: string;
    type: 'plugin' | 'rule' | 'portal';
    version: string;
    domains: string[];
  } | null;
}

export interface SourceDefinition {
  id: string;
  type: 'plugin' | 'rule' | 'portal';
  definition?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  code?: string;
  entry?: string;
}

export interface SourceExportItem {
  id: string;
  type: 'plugin' | 'rule' | 'portal';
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

export interface CustomSourceTestResult {
  keyword: string;
  count: number;
  total?: number;
  hasMore: boolean;
  elapsedMs: number;
  books: Book[];
}

export interface BrowserCandidateInfo {
  id: string;
  name: string;
  path: string;
  source: 'env' | 'custom' | 'detected';
  failed?: boolean;
}

export interface BrowserAvailability {
  available: boolean;
  channel?: string;
  name?: string;
  path?: string;
  message: string;
  candidates?: BrowserCandidateInfo[];
  customPath?: string;
  warnings?: string[];
  note?: string;
  lastError?: string;
}

export interface ActiveWindow {
  sourceId: string;
  purpose: string;
  openedAt: number;
}

export interface SourceSearchStatus {
  sourceId: string;
  name: string;
  type: 'plugin' | 'rule' | 'portal';
  category: 'book' | 'paper';
  status: 'ok' | 'empty' | 'skipped' | 'login-required' | 'timeout' | 'cooldown' | 'error';
  count: number;
  elapsedMs: number;
  message?: string;
  experimental?: boolean;
  priority?: number;
  hasMore?: boolean;
}

export interface AggregateSearchResult {
  keyword: string;
  page: number;
  books: Book[];
  sources: SourceSearchStatus[];
}

export interface DownloadRecord {
  id: string;
  sourceId: string;
  bookId: string;
  title: string;
  authors: string[];
  format: string;
  license: LicenseCode;
  status: 'queued' | 'running' | 'done' | 'error';
  bytes: number;
  totalBytes: number | null;
  error: string | null;
  filePath: string | null;
  libraryId: string | null;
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
  license: LicenseCode;
  filePath: string;
  size: number;
  progress: ReaderProgress | null;
  addedAt: number;
  updatedAt: number;
}

export interface Policy {
  userAgent: string;
  defaultRps: number;
  requestTimeoutMs: number;
  cacheTtlMs: number;
  maxRetries: number;
  proxy: string;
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

export interface BackupImportResult {
  policy: boolean;
  sourcePolicies?: boolean;
  statesChanged: number;
  sessionsImported: number;
  progressUpdated: number;
  progressSkipped: number;
  exportedAt: string;
}

export interface UpdateAsset {
  name: string;
  downloadUrl: string;
  size: number | null;
  sha256?: string | null;
}

export type UpdateDownloadStatus = 'idle' | 'downloading' | 'verifying' | 'done' | 'error';

export interface UpdateDownloadState {
  platform?: string;
  status: UpdateDownloadStatus;
  version: string;
  assetName: string;
  bytes: number;
  totalBytes: number | null;
  percent: number;
  error: string | null;
  updatedAt: number;
  downloadedAt: number | null;
}

export interface UpdateInstallResult {
  installing: boolean;
  needsPermission?: boolean;
  message: string;
}

export interface UpdateInfo {
  repo: string;
  platform?: string;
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

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(message: string, code = 'ERROR', status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export async function api<T>(
  path: string,
  opts: { method?: string; body?: unknown; signal?: AbortSignal; keepalive?: boolean } = {},
): Promise<T> {
  const method = opts.method ?? 'GET';
  const init: RequestInit = {
    method,
    headers: {},
    signal: opts.signal,
    keepalive: opts.keepalive,
  };
  if (opts.body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError('无法连接本地服务，请确认宿主进程正在运行', 'NETWORK', 0);
  }
  let payload: any = null;
  const text = await res.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    const errMsg = payload?.error?.message || `请求失败（HTTP ${res.status}）`;
    throw new ApiError(errMsg, payload?.error?.code || 'HTTP_ERROR', res.status);
  }
  return payload as T;
}

export const LICENSE_LABEL: Record<LicenseCode, string> = {
  'public-domain': '公版',
  'open-access': '开放获取',
  'metadata-only': '仅元数据',
  external: '外部 / 官网',
  copyrighted: '受版权保护',
};

export const SOURCE_TYPE_LABEL: Record<string, string> = {
  plugin: '插件',
  rule: '规则',
  portal: '门户',
};

export const SOURCE_CATEGORY_LABEL: Record<string, string> = {
  book: '图书',
  paper: '论文',
};

export function formatBytes(n: number | null | undefined): string {
  if (!n || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatTime(ts: number | string | undefined | null): string {
  if (!ts) return '-';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
