import fs from 'node:fs';
import path from 'node:path';
import { POLICY_PATH, SOURCE_POLICY_PATH } from './config.ts';
import { SourceError } from './errors.ts';

export interface Policy {
  userAgent: string;
  defaultRps: number;
  requestTimeoutMs: number;
  cacheTtlMs: number;
  maxRetries: number;
  proxy: string;
}

export type PolicyOverride = Partial<Policy>;

export const DEFAULT_POLICY: Policy = {
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  defaultRps: 1,
  requestTimeoutMs: 15000,
  cacheTtlMs: 10 * 60 * 1000,
  maxRetries: 2,
  proxy: '',
};

const PROXY_PATTERN = /^(https?|socks5h?):\/\/[^\s]+$/i;
const PROXY_HINT = '代理格式应类似 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080';
const SOURCE_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/;
const MAX_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

let current: Policy | null = null;
let sourceOverrides: Record<string, PolicyOverride> | null = null;

function parsePolicyNumber(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : Number.NaN;
  if (typeof raw === 'string') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : Number.NaN;
  }
  return Number.NaN;
}

function sanitizeProxyValue(raw: unknown): string {
  if (typeof raw !== 'string') throw new SourceError('NOT_CONFIGURED', '代理必须是字符串');
  const proxy = raw.trim();
  if (proxy && !PROXY_PATTERN.test(proxy)) throw new SourceError('NOT_CONFIGURED', PROXY_HINT);
  return proxy;
}

export function sanitizePolicyPatch(input: Partial<Policy>): Partial<Policy> {
  const patch: Partial<Policy> = {};
  if (typeof input.userAgent === 'string' && input.userAgent.trim()) patch.userAgent = input.userAgent.trim().slice(0, 200);
  if (typeof input.defaultRps === 'number' && Number.isFinite(input.defaultRps) && input.defaultRps > 0 && input.defaultRps <= 20) {
    patch.defaultRps = input.defaultRps;
  }
  if (
    typeof input.requestTimeoutMs === 'number' &&
    Number.isFinite(input.requestTimeoutMs) &&
    input.requestTimeoutMs >= 2000 &&
    input.requestTimeoutMs <= 120000
  ) {
    patch.requestTimeoutMs = Math.floor(input.requestTimeoutMs);
  }
  if (
    typeof input.cacheTtlMs === 'number' &&
    Number.isFinite(input.cacheTtlMs) &&
    input.cacheTtlMs >= 0 &&
    input.cacheTtlMs <= MAX_CACHE_TTL_MS
  ) {
    patch.cacheTtlMs = Math.floor(input.cacheTtlMs);
  }
  if (typeof input.maxRetries === 'number' && Number.isInteger(input.maxRetries) && input.maxRetries >= 0 && input.maxRetries <= 5) {
    patch.maxRetries = input.maxRetries;
  }
  if (typeof input.proxy === 'string') patch.proxy = sanitizeProxyValue(input.proxy);
  return patch;
}

export function sanitizeSourcePolicyInput(input: unknown): PolicyOverride {
  if (input === null || input === undefined) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new SourceError('NOT_CONFIGURED', '书源策略必须是 JSON 对象（传 null 或空对象恢复使用默认策略）');
  }
  const raw = input as Record<string, unknown>;
  const out: PolicyOverride = {};
  if (raw.userAgent !== undefined && raw.userAgent !== null) {
    if (typeof raw.userAgent !== 'string') throw new SourceError('NOT_CONFIGURED', 'User-Agent 必须是字符串');
    const userAgent = raw.userAgent.trim();
    if (userAgent) out.userAgent = userAgent.slice(0, 200);
  }
  const rps = parsePolicyNumber(raw.defaultRps);
  if (rps !== null) {
    if (!Number.isFinite(rps) || rps <= 0 || rps > 20) {
      throw new SourceError('NOT_CONFIGURED', '书源限速需为大于 0 且不超过 20 的数字');
    }
    out.defaultRps = rps;
  }
  const timeoutMs = parsePolicyNumber(raw.requestTimeoutMs);
  if (timeoutMs !== null) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 2000 || timeoutMs > 120000) {
      throw new SourceError('NOT_CONFIGURED', '书源请求超时需为 2000–120000 毫秒之间的数字');
    }
    out.requestTimeoutMs = Math.floor(timeoutMs);
  }
  const cacheTtlMs = parsePolicyNumber(raw.cacheTtlMs);
  if (cacheTtlMs !== null) {
    if (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0 || cacheTtlMs > MAX_CACHE_TTL_MS) {
      throw new SourceError('NOT_CONFIGURED', '书源缓存时间需为 0–86400000 毫秒之间的数字');
    }
    out.cacheTtlMs = Math.floor(cacheTtlMs);
  }
  const maxRetries = parsePolicyNumber(raw.maxRetries);
  if (maxRetries !== null) {
    if (!Number.isFinite(maxRetries) || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
      throw new SourceError('NOT_CONFIGURED', '书源最大重试次数需为 0–5 的整数');
    }
    out.maxRetries = maxRetries;
  }
  if (raw.proxy !== undefined && raw.proxy !== null) out.proxy = sanitizeProxyValue(raw.proxy);
  return out;
}

export function loadPolicy(): Policy {
  if (current) return current;
  let loaded: Partial<Policy> = {};
  try {
    if (fs.existsSync(POLICY_PATH)) {
      loaded = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8')) as Partial<Policy>;
    }
  } catch {
    loaded = {};
  }
  const envProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  current = {
    ...DEFAULT_POLICY,
    ...(envProxy && !loaded.proxy ? { proxy: envProxy } : {}),
    ...loaded,
  };
  return current;
}

export function savePolicy(patch: Partial<Policy>): Policy {
  const merged: Policy = { ...loadPolicy(), ...patch };
  if (typeof merged.defaultRps !== 'number' || merged.defaultRps <= 0) merged.defaultRps = DEFAULT_POLICY.defaultRps;
  if (typeof merged.maxRetries !== 'number' || merged.maxRetries < 0) merged.maxRetries = 0;
  if (typeof merged.requestTimeoutMs !== 'number' || merged.requestTimeoutMs < 1000) {
    merged.requestTimeoutMs = DEFAULT_POLICY.requestTimeoutMs;
  }
  current = merged;
  fs.mkdirSync(path.dirname(POLICY_PATH), { recursive: true });
  fs.writeFileSync(POLICY_PATH, JSON.stringify(merged, null, 2));
  return merged;
}

function loadSourceOverrides(): Record<string, PolicyOverride> {
  if (sourceOverrides) return sourceOverrides;
  const out: Record<string, PolicyOverride> = {};
  try {
    if (fs.existsSync(SOURCE_POLICY_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(SOURCE_POLICY_PATH, 'utf8')) as unknown;
      const rawSources =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as { sources?: unknown }).sources
          : undefined;
      if (rawSources && typeof rawSources === 'object' && !Array.isArray(rawSources)) {
        for (const [id, value] of Object.entries(rawSources as Record<string, unknown>)) {
          if (!SOURCE_ID_PATTERN.test(id)) continue;
          try {
            const clean = sanitizeSourcePolicyInput(value);
            if (Object.keys(clean).length > 0) out[id] = clean;
          } catch {
            // 跳过损坏的单条书源策略，不影响其他书源
          }
        }
      }
    }
  } catch {
    // 文件缺失或损坏时按未设置书源策略处理
  }
  sourceOverrides = out;
  return out;
}

function persistSourceOverrides(): void {
  const map = loadSourceOverrides();
  fs.mkdirSync(path.dirname(SOURCE_POLICY_PATH), { recursive: true });
  fs.writeFileSync(SOURCE_POLICY_PATH, `${JSON.stringify({ version: 1, sources: map }, null, 2)}\n`, 'utf8');
}

export function getSourcePolicyOverride(sourceId: string): PolicyOverride | undefined {
  const item = loadSourceOverrides()[sourceId];
  return item ? { ...item } : undefined;
}

export function loadSourcePolicies(): Record<string, PolicyOverride> {
  const map = loadSourceOverrides();
  const out: Record<string, PolicyOverride> = {};
  for (const [id, item] of Object.entries(map)) out[id] = { ...item };
  return out;
}

export function policyForSource(sourceId: string): Policy {
  const base = loadPolicy();
  const override = loadSourceOverrides()[sourceId];
  return override ? { ...base, ...override } : { ...base };
}

export function saveSourcePolicy(sourceId: string, input: unknown): PolicyOverride | null {
  if (!SOURCE_ID_PATTERN.test(sourceId)) throw new SourceError('NOT_CONFIGURED', '书源 ID 不合法');
  const override = sanitizeSourcePolicyInput(input);
  const map = loadSourceOverrides();
  if (Object.keys(override).length === 0) {
    if (map[sourceId]) {
      delete map[sourceId];
      persistSourceOverrides();
    }
    return null;
  }
  map[sourceId] = override;
  persistSourceOverrides();
  return { ...override };
}

export function clearSourcePolicy(sourceId: string): boolean {
  const map = loadSourceOverrides();
  if (!map[sourceId]) return false;
  delete map[sourceId];
  persistSourceOverrides();
  return true;
}

export function migrateSourcePolicy(fromId: string, toId: string): void {
  if (fromId === toId) return;
  const map = loadSourceOverrides();
  if (!map[fromId]) return;
  map[toId] = map[fromId];
  delete map[fromId];
  persistSourceOverrides();
}

function canonicalOverrides(map: Record<string, PolicyOverride>): string {
  const sorted: Record<string, PolicyOverride> = {};
  for (const id of Object.keys(map).sort()) {
    const item = map[id];
    const ordered: Record<string, unknown> = {};
    for (const key of ['userAgent', 'defaultRps', 'requestTimeoutMs', 'cacheTtlMs', 'maxRetries', 'proxy'] as const) {
      if (Object.prototype.hasOwnProperty.call(item, key)) ordered[key] = item[key];
    }
    sorted[id] = ordered as PolicyOverride;
  }
  return JSON.stringify(sorted);
}

export function replaceSourcePolicies(raw: unknown): { imported: number; changed: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { imported: 0, changed: false };
  const next: Record<string, PolicyOverride> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!SOURCE_ID_PATTERN.test(id)) continue;
    try {
      const clean = sanitizeSourcePolicyInput(value);
      if (Object.keys(clean).length > 0) next[id] = clean;
    } catch {
      // 跳过备份中无效的书源策略项
    }
  }
  const map = loadSourceOverrides();
  const changed = canonicalOverrides(map) !== canonicalOverrides(next);
  if (changed) {
    for (const key of Object.keys(map)) delete map[key];
    Object.assign(map, next);
    persistSourceOverrides();
  }
  return { imported: Object.keys(next).length, changed };
}

export function sourceOperationTimeoutMs(sourceId: string, baseTimeoutMs: number): number {
  const base = Number.isFinite(baseTimeoutMs) && baseTimeoutMs > 0 ? baseTimeoutMs : DEFAULT_POLICY.requestTimeoutMs;
  const overrideTimeout = getSourcePolicyOverride(sourceId)?.requestTimeoutMs;
  if (typeof overrideTimeout === 'number' && overrideTimeout + 5000 > base) return overrideTimeout + 5000;
  return base;
}
