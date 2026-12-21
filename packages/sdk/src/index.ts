export type LicenseCode =
  | 'public-domain'
  | 'open-access'
  | 'metadata-only'
  | 'external'
  | 'copyrighted';

export type SourceType = 'plugin' | 'rule' | 'portal';

export type SourceCategory = 'book' | 'paper';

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

export interface SearchQuery {
  keyword: string;
  page: number;
}

export interface SearchPage {
  books: Book[];
  page: number;
  hasMore: boolean;
  total?: number;
}

export interface ResolvedDownload {
  url: string;
  filename?: string;
  headers?: Record<string, string>;
}

export interface SessionCheck {
  loggedIn: boolean;
  message?: string;
}

export interface SourceReadInput {
  url: string;
  refresh?: boolean;
}

export interface SourceReadResult {
  url: string;
  title: string;
  authors?: string;
  html: string;
  textLength?: number;
  prevUrl?: string;
  nextUrl?: string;
  prevLabel?: string;
  nextLabel?: string;
  truncated?: boolean;
  downloads?: DownloadOption[];
}

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface HttpResponseLike {
  status: number;
  headers: Record<string, string>;
  body: string;
  url: string;
}

export interface SourceHttp {
  request(method: string, url: string, opts?: HttpRequestOptions): Promise<HttpResponseLike>;
  get(url: string, opts?: HttpRequestOptions): Promise<HttpResponseLike>;
  post(url: string, body?: string, opts?: HttpRequestOptions): Promise<HttpResponseLike>;
  getJson<T = unknown>(url: string, opts?: HttpRequestOptions): Promise<T>;
  getText(url: string, opts?: HttpRequestOptions): Promise<string>;
}

export interface SourceLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SourceContext {
  sourceId: string;
  http: SourceHttp;
  log: SourceLogger;
  config: Record<string, unknown>;
}

export interface BookSource {
  search(query: SearchQuery): Promise<SearchPage>;
  readOnline?(input: SourceReadInput): Promise<SourceReadResult>;
  resolveDownload?(bookId: string, format: string): Promise<ResolvedDownload>;
  verifySession?(): Promise<SessionCheck>;
}

export type SourceFactory = (ctx: SourceContext) => BookSource | Promise<BookSource>;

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

export interface RateLimitConfig {
  rps?: number;
  burst?: number;
}

export interface SourceManifest {
  id: string;
  name: string;
  version: string;
  type: SourceType;
  entry?: string;
  description?: string;
  homepage?: string;
  license: LicenseCode;
  licenseNote?: string;
  domains?: string[];
  readDomains?: string[];
  category?: SourceCategory;
  rateLimit?: RateLimitConfig;
  headers?: Record<string, string>;
  proxy?: 'default' | 'direct';
  auth?: AuthConfig;
  experimental?: boolean;
  timeoutMs?: number;
  searchPriority?: number;
  defaultEnabled?: boolean;
  config?: Record<string, { label: string; default?: string }>;
}
