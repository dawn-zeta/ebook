import type { LicenseCode } from '../../sdk/src/index.ts';
import { validatePortalSpec, type PortalSpec } from './portal-source.ts';
import { validateRuleSpec, type RuleSpec } from './rule-source.ts';

export type CustomSourceSpec = RuleSpec | PortalSpec;
export type CustomSourceKind = 'rule' | 'portal';

export interface CustomSourceValidation {
  spec?: CustomSourceSpec;
  kind?: CustomSourceKind;
  errors: string[];
}

export const LICENSES: LicenseCode[] = ['public-domain', 'open-access', 'metadata-only', 'external', 'copyrighted'];
export const CUSTOM_SOURCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const PLUGIN_ENTRY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isStringRecord(value: unknown): boolean {
  return isPlainObject(value) && Object.values(value).every((v) => typeof v === 'string');
}

export function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((v) => typeof v === 'string' && v.trim().length > 0);
}

export function validReadDomains(value: unknown): boolean {
  if (!isStringArray(value)) return false;
  return (value as string[]).every((d) => {
    const t = d.trim().toLowerCase();
    return t === '*' || /^\.?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(t);
  });
}

function isHttpUrlTemplate(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^\{[A-Za-z0-9_.-]+\}$/.test(trimmed)) return true;
  const filled = trimmed
    .replace(/\{\{[^{}]*\}\}/g, 'x')
    .replace(/\{[^{}]*\}/g, 'x');
  try {
    const u = new URL(filled);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isPlainObjectValue(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}

export function checkTimeout(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1000 || value > 120000) {
    errors.push('timeoutMs 必须是 1000~120000 之间的数字（毫秒）');
  }
}

export function checkAuth(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    errors.push('auth 必须是对象');
    return;
  }
  if (typeof value.type !== 'string' || !['none', 'cookie', 'token', 'browser-session'].includes(value.type)) {
    errors.push('auth.type 必须是 none / cookie / token / browser-session 之一');
  }
  for (const key of ['loginUrl', 'cookieUrl', 'verifyUrl']) {
    const v = value[key];
    if (v === undefined) continue;
    if (typeof v !== 'string') errors.push(`auth.${key} 必须是字符串`);
    else if (v.trim() && !isHttpUrlTemplate(v)) errors.push(`auth.${key} 必须是 http:// 或 https:// 地址`);
  }
  for (const key of ['requiredCookies', 'loginDomains']) {
    const v = value[key];
    if (v !== undefined && !isStringArray(v)) errors.push(`auth.${key} 必须是字符串数组`);
  }
}

export function validateCustomSource(raw: unknown): CustomSourceValidation {
  if (!isPlainObject(raw)) return { errors: ['书源定义必须是 JSON 对象'] };
  const obj = raw;
  const errors: string[] = [];

  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!id) errors.push('缺少字段 id');
  else if (!CUSTOM_SOURCE_ID_RE.test(id)) {
    errors.push('id 只能包含小写字母、数字、连字符和下划线，以字母或数字开头，最长 48 个字符（例如 my-source）');
  }

  if (obj.domains !== undefined && !isStringArray(obj.domains)) {
    errors.push('domains 必须是非空字符串数组，例如 ["example.com"]');
  }
  if (obj.readDomains !== undefined && !validReadDomains(obj.readDomains)) {
    errors.push('readDomains 必须是域名数组（例如 ["example.com"]，或 ["*"] 允许任意公开网站）');
  }
  if (obj.category !== undefined && obj.category !== 'book' && obj.category !== 'paper') {
    errors.push('category 只能是 "book"（图书）或 "paper"（论文）');
  }
  checkAuth(obj.auth, errors);
  checkTimeout(obj.timeoutMs, errors);

  const type = obj.type;
  if (type !== 'rule' && type !== 'portal') {
    if (type === 'plugin') {
      errors.push('插件书源需要在 data/plugins/<id>/ 目录中编写 TypeScript 代码，本页仅支持 rule（规则）和 portal（门户）两种 JSON 书源');
    } else {
      errors.push('type 必须为 "rule"（规则书源）或 "portal"（门户书源）');
    }
    return { errors: [...new Set(errors)] };
  }

  if (type === 'rule') {
    const { spec, errors: specErrors } = validateRuleSpec(raw);
    errors.push(...specErrors);
    if (obj.headers !== undefined && !isStringRecord(obj.headers)) errors.push('headers 必须是字符串键值对象');
    if (obj.rateLimit !== undefined) {
      if (!isPlainObject(obj.rateLimit)) errors.push('rateLimit 必须是对象，例如 { "rps": 0.5 }');
      else {
        const rps = obj.rateLimit.rps;
        if (rps !== undefined && (typeof rps !== 'number' || !Number.isFinite(rps) || rps <= 0 || rps > 20)) {
          errors.push('rateLimit.rps 必须是 0~20 之间的数字');
        }
      }
    }
    const search = obj.search;
    if (isPlainObject(search)) {
      if (typeof search.url === 'string' && search.url.trim() && !isHttpUrlTemplate(search.url)) {
        errors.push('search.url 必须是以 http:// 或 https:// 开头的地址（可用 {{keyword}}、{{page}} 占位符）');
      }
      if (search.headers !== undefined && !isStringRecord(search.headers)) errors.push('search.headers 必须是字符串键值对象');
      if (search.body !== undefined && typeof search.body !== 'string') errors.push('search.body 必须是字符串');
      if (search.total !== undefined && typeof search.total !== 'string') errors.push('search.total 必须是 JSONPath 字符串');
      if (search.pageSize !== undefined && (typeof search.pageSize !== 'number' || !Number.isFinite(search.pageSize) || search.pageSize <= 0)) {
        errors.push('search.pageSize 必须是正数');
      }
    }
    const fields = obj.fields;
    if (isPlainObject(fields)) {
      for (const [key, value] of Object.entries(fields)) {
        const ok = typeof value === 'string' || (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string'));
        if (!ok) errors.push(`fields.${key} 必须是字符串或非空字符串数组`);
      }
    }
    const templates = obj.templates;
    if (isPlainObject(templates)) {
      for (const key of ['cover', 'detail', 'reader']) {
        const v = templates[key];
        if (v === undefined) continue;
        if (typeof v !== 'string') errors.push(`templates.${key} 必须是字符串`);
        else if (v.trim() && !isHttpUrlTemplate(v)) errors.push(`templates.${key} 必须是 http:// 或 https:// 地址模板`);
      }
    }
    const downloads = obj.downloads;
    if (isPlainObject(downloads)) {
      for (const [fmt, v] of Object.entries(downloads)) {
        if (typeof v !== 'string' || !v.trim() || !isHttpUrlTemplate(v)) {
          errors.push(`downloads.${fmt} 必须是 http:// 或 https:// 地址模板`);
        }
      }
    }
    if (spec && errors.length === 0) {
      const normalized: RuleSpec = { ...spec, id, name: spec.name.trim(), version: spec.version.trim() };
      return { spec: normalized, kind: 'rule', errors: [] };
    }
    return { errors: errors.length > 0 ? [...new Set(errors)] : ['规则书源定义无效'] };
  }

  const { spec, errors: specErrors } = validatePortalSpec(raw);
  errors.push(...specErrors);
  if (typeof obj.license !== 'string' || !LICENSES.includes(obj.license as LicenseCode)) {
    errors.push(`license 必须是 ${LICENSES.join(' / ')} 之一`);
  }
  if (typeof obj.homepage === 'string' && obj.homepage.trim() && !isHttpUrlTemplate(obj.homepage)) {
    errors.push('homepage 必须是以 http:// 或 https:// 开头的地址');
  }
  const search = obj.search;
  if (isPlainObject(search)) {
    if (typeof search.url === 'string' && search.url.trim() && !isHttpUrlTemplate(search.url)) {
      errors.push('search.url 必须是以 http:// 或 https:// 开头的地址（可用 {{keyword}} 占位符）');
    }
    if (search.readerUrl !== undefined) {
      if (typeof search.readerUrl !== 'string' || !search.readerUrl.trim() || !isHttpUrlTemplate(search.readerUrl)) {
        errors.push('search.readerUrl 必须是 http:// 或 https:// 地址模板（可用 {bookId}、{href} 占位符）');
      }
    }
    if (search.waitMs !== undefined && (typeof search.waitMs !== 'number' || !Number.isFinite(search.waitMs) || search.waitMs < 0 || search.waitMs > 60000)) {
      errors.push('search.waitMs 必须在 0~60000 之间（毫秒）');
    }
    for (const key of ['resultSelector', 'itemSelector', 'titleSelector', 'authorSelector', 'coverSelector', 'bookIdPattern', 'queryTemplate', 'nameTemplate', 'note']) {
      if (search[key] !== undefined && typeof search[key] !== 'string') errors.push(`search.${key} 必须是字符串`);
    }
    if (search.json !== undefined) {
      if (!isPlainObject(search.json)) errors.push('search.json 必须是对象');
      else {
        if (typeof search.json.list !== 'string' || !search.json.list.trim()) errors.push('search.json.list 必须是非空字符串');
        if (typeof search.json.title !== 'string' || !search.json.title.trim()) errors.push('search.json.title 必须是非空字符串');
        for (const key of ['id', 'author', 'cover', 'url']) {
          if (search.json[key] !== undefined && typeof search.json[key] !== 'string') errors.push(`search.json.${key} 必须是字符串`);
        }
      }
    }
  }
  if (spec && errors.length === 0) {
    const normalized: PortalSpec = { ...spec, id, name: spec.name.trim(), version: spec.version.trim() };
    return { spec: normalized, kind: 'portal', errors: [] };
  }
  return { errors: errors.length > 0 ? [...new Set(errors)] : ['门户书源定义无效'] };
}
