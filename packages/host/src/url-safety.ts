import dns from 'node:dns/promises';
import net from 'node:net';
import { ALLOW_PRIVATE } from './config.ts';
import { SourceError } from './errors.ts';

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fe80') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('::ffff:')) return isPrivateIPv4(lower.slice(7));
  return false;
}

export function isPrivateAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isPrivateIPv4(ip);
  if (family === 6) return isPrivateIPv6(ip);
  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export interface UrlSafetyOptions {
  allowPrivate?: boolean;
  requireHttps?: boolean;
}

export async function assertUrlAllowed(raw: string, opts: UrlSafetyOptions = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SourceError('URL_BLOCKED', `无效的 URL：${raw.slice(0, 120)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SourceError('URL_BLOCKED', `只允许 http/https 协议：${url.protocol}`);
  }
  if (opts.requireHttps && url.protocol !== 'https:') {
    throw new SourceError('URL_BLOCKED', '只允许 HTTPS 地址');
  }
  if (url.username || url.password) {
    throw new SourceError('URL_BLOCKED', 'URL 不允许包含用户名或密码');
  }
  const allowPrivate = opts.allowPrivate ?? ALLOW_PRIVATE;
  if (!allowPrivate) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isBlockedHostname(host)) {
      throw new SourceError('URL_BLOCKED', `禁止访问本机或内网主机：${host}`);
    }
    if (net.isIP(host)) {
      if (isPrivateAddress(host)) {
        throw new SourceError('URL_BLOCKED', `禁止访问内网或保留地址：${host}`);
      }
    } else {
      try {
        const records = await dns.lookup(host, { all: true });
        if (records.length > 0 && records.every((r) => isPrivateAddress(r.address))) {
          throw new SourceError('URL_BLOCKED', `目标域名解析到内网或保留地址：${host}`);
        }
      } catch (err) {
        if (err instanceof SourceError) throw err;
        throw new SourceError('NETWORK', `域名解析失败：${host}`);
      }
    }
  }
  return url;
}

export function hostMatchesDomain(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase();
  const dom = domain.toLowerCase().replace(/^\./, '');
  return host === dom || host.endsWith(`.${dom}`);
}

export function isHostInDomains(hostname: string, domains: string[]): boolean {
  return domains.some((d) => hostMatchesDomain(hostname, d));
}

// 在线阅读/打开原网页时允许的域名：manifest.domains + readDomains；readDomains 中的 "*" 表示允许任意公开互联网域名（仍受 SSRF 校验约束）
export function isReadHostAllowed(hostname: string, manifest: { domains?: string[]; readDomains?: string[] }): boolean {
  const readDomains = manifest.readDomains ?? [];
  if (readDomains.some((d) => d.trim() === '*')) return true;
  const domains = [...(manifest.domains ?? []), ...readDomains];
  if (domains.length === 0) return true;
  return isHostInDomains(hostname, domains);
}

export function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function inferDomains(manifest: {
  domains?: string[];
  homepage?: string;
  auth?: { loginUrl?: string; cookieUrl?: string };
}): string[] {
  const domains = new Set<string>();
  for (const d of manifest.domains ?? []) domains.add(d.toLowerCase());
  for (const raw of [manifest.homepage, manifest.auth?.loginUrl, manifest.auth?.cookieUrl]) {
    const host = raw ? hostOf(raw) : '';
    if (host) domains.add(host.replace(/^www\./, ''));
  }
  return [...domains];
}
