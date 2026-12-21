import os from 'node:os';
import * as esbuild from 'esbuild';
import type { LicenseCode, RateLimitConfig, SourceManifest } from '../../sdk/src/index.ts';
import {
  CUSTOM_SOURCE_ID_RE,
  LICENSES,
  PLUGIN_ENTRY_RE,
  checkAuth,
  checkTimeout,
  isPlainObjectValue,
  isStringArray,
  isStringRecord,
  validReadDomains,
} from './custom-sources.ts';

export interface PluginBundleValidation {
  manifest?: SourceManifest;
  code?: string;
  entry?: string;
  errors: string[];
}

const MAX_CODE_LENGTH = 512 * 1024;
const MAX_MANIFEST_LENGTH = 256 * 1024;

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function checkRateLimit(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (!isPlainObjectValue(value)) {
    errors.push('rateLimit 必须是对象，例如 { "rps": 0.5 }');
    return;
  }
  const rps = value.rps;
  if (rps !== undefined && (typeof rps !== 'number' || !Number.isFinite(rps) || rps <= 0 || rps > 20)) {
    errors.push('rateLimit.rps 必须是 0~20 之间的数字');
  }
  const burst = value.burst;
  if (burst !== undefined && (typeof burst !== 'number' || !Number.isFinite(burst) || burst <= 0)) {
    errors.push('rateLimit.burst 必须是正数');
  }
}

function checkManifest(raw: unknown, errors: string[]): { manifest?: SourceManifest; entry: string } {
  if (!isPlainObjectValue(raw)) {
    errors.push('manifest 必须是 JSON 对象');
    return { entry: 'index.ts' };
  }
  const r = raw;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (!id) errors.push('缺少字段 manifest.id');
  else if (!CUSTOM_SOURCE_ID_RE.test(id)) {
    errors.push('manifest.id 只能包含小写字母、数字、连字符和下划线，以字母或数字开头，最长 48 个字符（例如 my-source）');
  }
  for (const key of ['name', 'version'] as const) {
    if (typeof r[key] !== 'string' || !(r[key] as string).trim()) errors.push(`缺少字段 manifest.${key}`);
  }
  if (r.type !== 'plugin') errors.push('manifest.type 必须为 "plugin"');
  if (typeof r.license !== 'string' || !LICENSES.includes(r.license as LicenseCode)) {
    errors.push(`manifest.license 必须是 ${LICENSES.join(' / ')} 之一`);
  }
  for (const key of ['description', 'licenseNote'] as const) {
    if (r[key] !== undefined && typeof r[key] !== 'string') errors.push(`manifest.${key} 必须是字符串`);
  }
  if (r.homepage !== undefined) {
    if (typeof r.homepage !== 'string') errors.push('manifest.homepage 必须是字符串');
    else if (r.homepage.trim() && !isHttpUrl(r.homepage.trim())) {
      errors.push('manifest.homepage 必须是以 http:// 或 https:// 开头的地址');
    }
  }
  if (r.domains !== undefined && !isStringArray(r.domains)) {
    errors.push('manifest.domains 必须是非空字符串数组，例如 ["example.com"]');
  }
  if (r.readDomains !== undefined && !validReadDomains(r.readDomains)) {
    errors.push('manifest.readDomains 必须是域名数组（例如 ["example.com"]，或 ["*"] 允许任意公开网站）');
  }
  if (r.category !== undefined && r.category !== 'book' && r.category !== 'paper') {
    errors.push('manifest.category 只能是 "book"（图书）或 "paper"（论文）');
  }
  if (r.proxy !== undefined && r.proxy !== 'default' && r.proxy !== 'direct') {
    errors.push('manifest.proxy 只能是 "default" 或 "direct"');
  }
  if (r.headers !== undefined && !isStringRecord(r.headers)) errors.push('manifest.headers 必须是字符串键值对象');
  if (r.experimental !== undefined && typeof r.experimental !== 'boolean') errors.push('manifest.experimental 必须是布尔值');
  let entry = 'index.ts';
  if (r.entry !== undefined) {
    if (typeof r.entry !== 'string' || !r.entry.trim()) errors.push('manifest.entry 必须是非空字符串');
    else if (!PLUGIN_ENTRY_RE.test(r.entry.trim()) || r.entry.includes('..')) {
      errors.push('manifest.entry 只能是单个文件名（字母、数字、下划线、连字符、点），例如 index.ts');
    } else {
      entry = r.entry.trim();
    }
  }
  checkAuth(r.auth, errors);
  checkTimeout(r.timeoutMs, errors);
  checkRateLimit(r.rateLimit, errors);
  if (errors.length > 0) return { entry };
  const manifest: SourceManifest = {
    ...r,
    id,
    name: (r.name as string).trim(),
    version: (r.version as string).trim(),
    type: 'plugin',
    entry,
    license: r.license as LicenseCode,
    rateLimit: r.rateLimit as RateLimitConfig | undefined,
  };
  return { manifest, entry };
}

async function compileCode(code: string, entry: string, errors: string[]): Promise<void> {
  try {
    await esbuild.build({
      stdin: { contents: code, loader: 'ts', sourcefile: entry, resolveDir: os.tmpdir() },
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'neutral',
      target: 'es2022',
      logLevel: 'silent',
    });
  } catch (err) {
    const failures = (err as { errors?: Array<{ text?: string; location?: { line?: number; column?: number } | null }> }).errors;
    if (failures && failures.length > 0) {
      for (const f of failures) {
        const loc = f.location ? `第 ${f.location.line ?? '?'} 行第 ${(f.location.column ?? 0) + 1} 列：` : '';
        errors.push(`插件代码编译失败：${loc}${f.text || '语法错误'}`);
      }
    } else {
      errors.push(`插件代码编译失败：${(err as Error).message || '未知错误'}`);
    }
  }
}

export async function validatePluginBundle(manifestRaw: unknown, codeRaw: unknown): Promise<PluginBundleValidation> {
  const errors: string[] = [];
  const { manifest, entry } = checkManifest(manifestRaw, errors);
  if (typeof codeRaw !== 'string' || !codeRaw.trim()) {
    errors.push('缺少插件入口代码（index.ts）');
  } else if (codeRaw.length > MAX_CODE_LENGTH) {
    errors.push(`插件代码过长（上限 ${Math.round(MAX_CODE_LENGTH / 1024)} KB）`);
  }
  if (manifestRaw && typeof manifestRaw === 'object') {
    try {
      if (JSON.stringify(manifestRaw).length > MAX_MANIFEST_LENGTH) errors.push('manifest 过长（上限 256 KB）');
    } catch {
      errors.push('manifest 无法序列化为 JSON');
    }
  }
  const code = typeof codeRaw === 'string' ? codeRaw : '';
  if (errors.length === 0) await compileCode(code, entry, errors);
  if (errors.length > 0 || !manifest) return { errors: [...new Set(errors)] };
  return { manifest, code, entry, errors: [] };
}
