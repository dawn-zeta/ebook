import fs from 'node:fs';
import { POLICY_PATH } from './config.ts';

export interface Policy {
  userAgent: string;
  defaultRps: number;
  requestTimeoutMs: number;
  cacheTtlMs: number;
  maxRetries: number;
  proxy: string;
}

export const DEFAULT_POLICY: Policy = {
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  defaultRps: 1,
  requestTimeoutMs: 15000,
  cacheTtlMs: 10 * 60 * 1000,
  maxRetries: 2,
  proxy: '',
};

let current: Policy | null = null;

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
  fs.writeFileSync(POLICY_PATH, JSON.stringify(merged, null, 2));
  return merged;
}
