<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import {
  api,
  errorMessage,
  formatTime,
  LICENSE_LABEL,
  SOURCE_CATEGORY_LABEL,
  SOURCE_TYPE_LABEL,
  type ActiveWindow,
  type AuthConfig,
  type BrowserAvailability,
  type BrowserCandidateInfo,
  type CustomSourceTestResult,
  type CustomSourceValidateResult,
  type LicenseCode,
  type SessionInfo,
  type SourceDefinition,
  type SourceExportPackage,
  type SourceImportResult,
  type SourceStatus,
} from '../api';

const RULE_JSON_EXAMPLE = {
  id: 'my-gutendex',
  name: '我的 Gutendex 书源',
  version: '1.0.0',
  type: 'rule',
  description: '示例：古登堡公开 JSON 接口（请按需修改）',
  homepage: 'https://www.gutenberg.org/',
  license: 'public-domain',
  licenseNote: '示例书源，仅检索公开书目',
  domains: ['gutendex.com', 'www.gutenberg.org'],
  rateLimit: { rps: 0.5 },
  auth: { type: 'none' },
  search: {
    url: 'https://gutendex.com/books?search={{keyword}}&page={{page}}',
    mode: 'json',
    list: '$.results[*]',
    total: '$.count',
    pageSize: 32,
  },
  fields: {
    id: '$.id',
    title: '$.title',
    authors: '$.authors',
    language: '$.languages',
  },
  templates: {
    detail: 'https://www.gutenberg.org/ebooks/{id}',
    reader: 'https://www.gutenberg.org/ebooks/{id}',
  },
};

const RULE_HTML_EXAMPLE = {
  id: 'my-html-source',
  name: '我的 HTML 规则书源',
  version: '1.0.0',
  type: 'rule',
  description: '示例：从 HTML 检索页用 CSS 选择器抽取书目（请将地址与选择器改为目标站点）',
  homepage: 'https://example.com/',
  license: 'external',
  domains: ['example.com'],
  rateLimit: { rps: 0.5 },
  auth: { type: 'none' },
  search: {
    url: 'https://example.com/search?q={{keyword}}&page={{page}}',
    mode: 'html',
    list: '.book-item',
    pageSize: 20,
  },
  fields: {
    id: 'a@href',
    title: '.title',
    authors: '.author',
    cover: 'img@src',
  },
  templates: {
    detail: '{id}',
    reader: '{id}',
  },
};

const PORTAL_EXAMPLE = {
  id: 'my-portal-source',
  name: '我的门户书源',
  version: '1.0.0',
  type: 'portal',
  description: '示例：用本机浏览器打开检索页并抽取书目条目（请修改为目标站点）',
  homepage: 'https://example.com/',
  license: 'external',
  domains: ['example.com'],
  experimental: true,
  auth: {
    type: 'browser-session',
    loginUrl: 'https://example.com/',
    requiredCookies: [],
  },
  search: {
    url: 'https://example.com/search?q={{keyword}}',
    waitMs: 2000,
    resultSelector: '.book-item a[href]',
    itemSelector: '.book-item',
    titleSelector: '.title',
    authorSelector: '.author',
    coverSelector: 'img',
    bookIdPattern: '/book/([A-Za-z0-9_-]+)',
    readerUrl: 'https://example.com/read/{bookId}',
  },
};

type EditorTemplateKind = 'rule-json' | 'rule-html' | 'portal' | 'plugin';
type EditorMode = 'json' | 'plugin';

const PLUGIN_MANIFEST_EXAMPLE = {
  id: 'my-plugin-source',
  name: '我的插件书源',
  version: '1.0.0',
  type: 'plugin',
  description: '示例：用 TypeScript 插件调用古登堡公开 JSON 接口（请按需修改）',
  homepage: 'https://www.gutenberg.org/',
  license: 'public-domain',
  licenseNote: '示例插件书源，仅检索公开书目',
  domains: ['gutendex.com', 'www.gutenberg.org'],
  rateLimit: { rps: 0.5 },
  auth: { type: 'none' },
};

const PLUGIN_CODE_EXAMPLE = `export default function createSource(ctx) {
  return {
    async search(query) {
      const keyword = String(query.keyword || '').trim();
      const page = Math.max(1, Math.floor(query.page || 1));
      const url = \`https://gutendex.com/books?search=\${encodeURIComponent(keyword)}&page=\${page}\`;
      ctx.log.info(\`检索 Gutendex：\${keyword}（第 \${page} 页）\`);
      const res = await ctx.http.get(url, { headers: { Accept: 'application/json' } });
      const data = JSON.parse(res.body);
      const books = (data.results || []).map((item) => ({
        id: \`\${ctx.sourceId}:\${item.id}\`,
        sourceId: ctx.sourceId,
        title: String(item.title || ''),
        authors: (item.authors || []).map((a) => a.name).filter(Boolean),
        license: 'public-domain',
        downloads: [],
        links: [{ label: 'Gutenberg 页面', url: \`https://www.gutenberg.org/ebooks/\${item.id}\` }],
      }));
      return { books, page, hasMore: books.length >= 32, total: data.count };
    },
  };
}
`;

interface EditorState {
  open: boolean;
  originalId: string | null;
  originalType: string;
  loadingDefinition: boolean;
  mode: EditorMode;
  text: string;
  baseline: string;
  manifestText: string;
  manifestBaseline: string;
  codeText: string;
  codeBaseline: string;
  entryName: string;
  validating: boolean;
  checkOk: boolean | null;
  checkSummary: string;
  errors: string[];
  testKeyword: string;
  testBusy: boolean;
  testError: string;
  testResult: CustomSourceTestResult | null;
  saving: boolean;
}

function blankEditor(): EditorState {
  return {
    open: false,
    originalId: null,
    originalType: '',
    loadingDefinition: false,
    mode: 'json',
    text: '',
    baseline: '',
    manifestText: '',
    manifestBaseline: '',
    codeText: '',
    codeBaseline: '',
    entryName: 'index.ts',
    validating: false,
    checkOk: null,
    checkSummary: '',
    errors: [],
    testKeyword: '',
    testBusy: false,
    testError: '',
    testResult: null,
    saving: false,
  };
}

const sources = ref<SourceStatus[]>([]);
const seedAvailable = ref(false);
const browser = ref<BrowserAvailability | null>(null);
const browserPathDraft = ref('');
const browserPathTouched = ref(false);
const browserBusy = ref(false);
const browserError = ref('');
const browserNotice = ref('');
const activeWindow = ref<ActiveWindow | null>(null);
const loading = ref(true);
const error = ref('');
const busy = ref<Record<string, boolean>>({});
const messages = ref<Record<string, { kind: 'ok' | 'err'; text: string }>>({});
const cookieDrafts = ref<Record<string, string>>({});
const tokenDrafts = ref<Record<string, string>>({});
const editor = ref<EditorState>(blankEditor());
const editorRef = ref<HTMLElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const packageInputRef = ref<HTMLInputElement | null>(null);
const singleSourceInputRef = ref<HTMLInputElement | null>(null);
const packageOverwrite = ref(true);
const transferNotice = ref<{ kind: 'ok' | 'err'; text: string } | null>(null);
const notice = ref<{ kind: 'ok' | 'err'; text: string } | null>(null);
let timer: number | undefined;
let noticeTimer: number | undefined;

function licenseClass(license: LicenseCode): string {
  switch (license) {
    case 'public-domain':
    case 'open-access':
      return 'badge-ok';
    case 'metadata-only':
      return 'badge-info';
    case 'external':
      return 'badge-warn';
    default:
      return 'badge-err';
  }
}

function authLabel(type: AuthConfig['type'] | undefined): string {
  switch (type) {
    case 'browser-session':
      return '浏览器登录会话';
    case 'cookie':
      return 'Cookie 会话';
    case 'token':
      return '访问令牌';
    default:
      return '无需登录';
  }
}

function sessionText(s: SourceStatus): string {
  if (!s.auth || s.auth.type === 'none') return '无需登录';
  if (s.session.loggedIn) return '已登录';
  if (s.session.hasCookies || s.session.hasToken) return '未验证';
  return '未登录';
}

function sessionClass(s: SourceStatus): string {
  if (!s.auth || s.auth.type === 'none') return 'badge-muted';
  if (s.session.loggedIn) return 'badge-ok';
  if (s.session.hasCookies || s.session.hasToken) return 'badge-warn';
  return 'badge-muted';
}

function hasSourcePolicy(s: SourceStatus): boolean {
  return Boolean(s.policy && Object.keys(s.policy.override ?? {}).length > 0);
}

function sourcePolicySummary(s: SourceStatus): string {
  const override = s.policy?.override ?? {};
  const parts: string[] = [];
  if (typeof override.userAgent === 'string' && override.userAgent) parts.push('自定义 UA');
  if (typeof override.defaultRps === 'number') parts.push(`限速 ${override.defaultRps} 次/秒`);
  if (typeof override.requestTimeoutMs === 'number') parts.push(`单次超时 ${override.requestTimeoutMs} 毫秒`);
  if (typeof override.cacheTtlMs === 'number') parts.push(`缓存 ${override.cacheTtlMs} 毫秒`);
  if (typeof override.maxRetries === 'number') parts.push(`重试 ${override.maxRetries} 次`);
  if (Object.prototype.hasOwnProperty.call(override, 'proxy')) {
    const proxy = override.proxy ?? '';
    parts.push(proxy === '' ? '显式直连（不走默认代理）' : `代理 ${proxy}`);
  }
  return parts.join(' · ');
}

function purposeLabel(purpose: string): string {
  if (purpose === 'login') return '登录窗口';
  if (purpose === 'reader') return '官方阅读窗口';
  return purpose;
}

function isBusy(id: string, action?: string): boolean {
  if (action) return Boolean(busy.value[`${id}:${action}`]);
  return Object.keys(busy.value).some((k) => k.startsWith(`${id}:`) && busy.value[k]);
}

function setMsg(id: string, kind: 'ok' | 'err', text: string) {
  messages.value = { ...messages.value, [id]: { kind, text } };
}

function clearMsg(id: string) {
  if (messages.value[id]) {
    const next = { ...messages.value };
    delete next[id];
    messages.value = next;
  }
}

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const data = await api<{ sources: SourceStatus[]; browser: BrowserAvailability; activeWindow: ActiveWindow | null; seedAvailable?: boolean }>(
      '/api/sources',
    );
    sources.value = data.sources;
    browser.value = data.browser;
    seedAvailable.value = Boolean(data.seedAvailable);
    if (!browserPathTouched.value) browserPathDraft.value = data.browser.customPath || '';
    activeWindow.value = data.activeWindow;
    if (!silent) error.value = '';
  } catch (err) {
    if (!silent) error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function act(id: string, action: string, fn: () => Promise<void>) {
  busy.value = { ...busy.value, [`${id}:${action}`]: true };
  clearMsg(id);
  try {
    await fn();
  } catch (err) {
    setMsg(id, 'err', errorMessage(err));
  } finally {
    const next = { ...busy.value };
    delete next[`${id}:${action}`];
    busy.value = next;
    await load(true);
  }
}

function toggle(s: SourceStatus) {
  void act(s.id, 'toggle', async () => {
    const path = s.enabled ? 'disable' : 'enable';
    await api(`/api/sources/${encodeURIComponent(s.id)}/${path}`, { method: 'POST' });
    setMsg(s.id, 'ok', s.enabled ? '已停用该源' : '已启用该源');
  });
}

function reload(s: SourceStatus) {
  void act(s.id, 'reload', async () => {
    await api(`/api/sources/${encodeURIComponent(s.id)}/reload`, { method: 'POST' });
    setMsg(s.id, 'ok', '已重新加载书源');
  });
}

function verify(s: SourceStatus) {
  void act(s.id, 'verify', async () => {
    const data = await api<{ session: SessionInfo }>(`/api/sources/${encodeURIComponent(s.id)}/verify-session`, { method: 'POST' });
    setMsg(s.id, data.session.loggedIn ? 'ok' : 'err', `${data.session.loggedIn ? '已登录' : '未登录'}${data.session.message ? '：' + data.session.message : ''}`);
  });
}

function openLogin(s: SourceStatus) {
  void act(s.id, 'login', async () => {
    const data = await api<{ opened: boolean; message?: string }>(`/api/sources/${encodeURIComponent(s.id)}/login`, { method: 'POST' });
    setMsg(s.id, data.opened ? 'ok' : 'err', data.message || '已打开登录窗口，请在本机浏览器窗口中自行完成登录。');
  });
}

function completeLogin(s: SourceStatus) {
  void act(s.id, 'complete', async () => {
    const data = await api<{ imported: number; session: SessionInfo }>(`/api/sources/${encodeURIComponent(s.id)}/login/complete`, { method: 'POST' });
    setMsg(s.id, 'ok', `已读取并导入 ${data.imported} 个 Cookie${data.session.message ? '：' + data.session.message : ''}`);
  });
}

function cancelLogin(s: SourceStatus) {
  void act(s.id, 'cancel', async () => {
    await api(`/api/sources/${encodeURIComponent(s.id)}/login/cancel`, { method: 'POST' });
    setMsg(s.id, 'ok', '已关闭登录窗口（不会保存本次登录）');
  });
}

function clearSession(s: SourceStatus) {
  if (!window.confirm(`确定清除「${s.name}」保存在本机的会话（Cookie/令牌）吗？`)) return;
  void act(s.id, 'clear', async () => {
    const data = await api<{ session: SessionInfo }>(`/api/sources/${encodeURIComponent(s.id)}/clear-session`, { method: 'POST' });
    setMsg(s.id, 'ok', data.session.message || '已清除本地会话');
  });
}

function clearCooldown(s: SourceStatus) {
  void act(s.id, 'cooldown', async () => {
    await api(`/api/sources/${encodeURIComponent(s.id)}/clear-cooldown`, { method: 'POST' });
    setMsg(s.id, 'ok', '已解除冷却');
  });
}

function importCookie(s: SourceStatus) {
  const cookie = (cookieDrafts.value[s.id] || '').trim();
  if (!cookie) {
    setMsg(s.id, 'err', '请先粘贴 Cookie 字符串');
    return;
  }
  void act(s.id, 'cookie', async () => {
    const data = await api<{ imported: number; session: SessionInfo }>(`/api/sources/${encodeURIComponent(s.id)}/cookie`, {
      method: 'POST',
      body: { cookie },
    });
    cookieDrafts.value = { ...cookieDrafts.value, [s.id]: '' };
    setMsg(s.id, 'ok', `已导入 ${data.imported} 个 Cookie${data.session.message ? '：' + data.session.message : ''}`);
  });
}

function saveToken(s: SourceStatus) {
  const token = (tokenDrafts.value[s.id] || '').trim();
  if (!token) {
    setMsg(s.id, 'err', '请先填写令牌');
    return;
  }
  void act(s.id, 'token', async () => {
    const data = await api<{ session: SessionInfo }>(`/api/sources/${encodeURIComponent(s.id)}/token`, {
      method: 'POST',
      body: { token },
    });
    tokenDrafts.value = { ...tokenDrafts.value, [s.id]: '' };
    setMsg(s.id, 'ok', data.session.message || '已保存令牌');
  });
}

async function closeVisibleWindow() {
  error.value = '';
  busy.value = { ...busy.value, 'global:close': true };
  try {
    await api('/api/browser/close', { method: 'POST' });
    await load(true);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    const next = { ...busy.value };
    delete next['global:close'];
    busy.value = next;
  }
}

function candidateSourceLabel(source: BrowserCandidateInfo['source']): string {
  if (source === 'env') return '环境变量';
  if (source === 'custom') return '自定义路径';
  return '自动检测';
}

function onBrowserPathInput() {
  browserPathTouched.value = true;
}

function loginDisabledReason(): string {
  if (!browser.value?.available) return browser.value?.message || '未检测到可用浏览器';
  if (activeWindow.value) return '当前已有可见窗口，请先完成或关闭';
  return '';
}

async function saveBrowserPath(clear = false) {
  if (browserBusy.value) return;
  browserBusy.value = true;
  browserError.value = '';
  browserNotice.value = '';
  const raw = clear ? '' : browserPathDraft.value.trim();
  try {
    const data = await api<{ browser: BrowserAvailability }>('/api/browser/config', {
      method: 'PUT',
      body: { executablePath: raw },
    });
    browser.value = data.browser;
    browserPathTouched.value = false;
    browserPathDraft.value = data.browser.customPath || '';
    browserNotice.value = raw ? '已保存自定义浏览器路径并完成检测' : '已清除自定义浏览器路径，恢复自动检测';
  } catch (err) {
    browserError.value = errorMessage(err);
  } finally {
    browserBusy.value = false;
    await load(true);
  }
}

function saveBrowserPathClick() {
  void saveBrowserPath(false);
}

function clearBrowserPath() {
  void saveBrowserPath(true);
}

async function refreshBrowser() {
  if (browserBusy.value) return;
  browserBusy.value = true;
  browserError.value = '';
  browserNotice.value = '';
  try {
    const data = await api<{ browser: BrowserAvailability }>('/api/browser/refresh', { method: 'POST' });
    browser.value = data.browser;
    browserPathTouched.value = false;
    browserPathDraft.value = data.browser.customPath || '';
    browserNotice.value = data.browser.available
      ? `重新检测完成：检测到 ${data.browser.candidates?.length ?? 0} 个浏览器，当前使用 ${data.browser.name || '浏览器'}`
      : '重新检测完成：仍未检测到可用浏览器';
  } catch (err) {
    browserError.value = errorMessage(err);
  } finally {
    browserBusy.value = false;
    await load(true);
  }
}

function showNotice(kind: 'ok' | 'err', text: string) {
  notice.value = { kind, text };
  if (noticeTimer) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    notice.value = null;
  }, 6000);
}

function resetCheck() {
  editor.value.errors = [];
  editor.value.checkOk = null;
  editor.value.checkSummary = '';
  editor.value.testError = '';
  editor.value.testResult = null;
}

async function focusEditor() {
  await nextTick();
  editorRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function openCreate() {
  const next = blankEditor();
  next.open = true;
  next.text = JSON.stringify(RULE_JSON_EXAMPLE, null, 2);
  next.baseline = next.text;
  editor.value = next;
  void focusEditor();
}

function isEditorDirty(): boolean {
  const e = editor.value;
  if (!e.open || e.loadingDefinition) return false;
  if (e.mode === 'plugin') {
    return (e.manifestText.trim() !== '' || e.codeText.trim() !== '') && (e.manifestText !== e.manifestBaseline || e.codeText !== e.codeBaseline);
  }
  return e.text.trim() !== '' && e.text !== e.baseline;
}

function typeLabel(type: string): string {
  return SOURCE_TYPE_LABEL[type] || type || '书源';
}

function startCreate() {
  if (editor.value.open) {
    if (editor.value.originalId) {
      if (!window.confirm('当前正在编辑已有书源，切换为新增将放弃未保存的修改，确定继续吗？')) return;
      openCreate();
    } else {
      void focusEditor();
    }
    return;
  }
  openCreate();
}

function openEdit(s: SourceStatus) {
  const next = blankEditor();
  next.open = true;
  next.originalId = s.id;
  next.originalType = s.type;
  next.loadingDefinition = true;
  editor.value = next;
  clearMsg(s.id);
  void focusEditor();
  void (async () => {
    try {
      const data = await api<{ source: SourceDefinition }>(`/api/sources/${encodeURIComponent(s.id)}/definition`);
      if (!editor.value.open || editor.value.originalId !== s.id) return;
      const def = data.source;
      if (def.type === 'plugin') {
        const manifestText = JSON.stringify(def.manifest ?? {}, null, 2);
        const codeText = def.code ?? '';
        editor.value.mode = 'plugin';
        editor.value.originalType = 'plugin';
        editor.value.manifestText = manifestText;
        editor.value.manifestBaseline = manifestText;
        editor.value.codeText = codeText;
        editor.value.codeBaseline = codeText;
        editor.value.entryName = def.entry || 'index.ts';
      } else {
        const text = JSON.stringify(def.definition ?? {}, null, 2);
        editor.value.mode = 'json';
        editor.value.originalType = def.type;
        editor.value.text = text;
        editor.value.baseline = text;
      }
      editor.value.loadingDefinition = false;
    } catch (err) {
      if (!editor.value.open || editor.value.originalId !== s.id) return;
      editor.value = blankEditor();
      setMsg(s.id, 'err', errorMessage(err));
    }
  })();
}

function closeEditor() {
  if (editor.value.saving) return;
  if (isEditorDirty()) {
    if (!window.confirm('关闭将放弃当前编辑内容，确定关闭吗？')) return;
  }
  editor.value = blankEditor();
}

function parseEditorJson(): { value?: unknown; error?: string } {
  const text = editor.value.text.trim();
  if (!text) return { error: '请填写书源 JSON 定义' };
  try {
    return { value: JSON.parse(text) };
  } catch (err) {
    return { error: `JSON 语法错误：${(err as Error).message}` };
  }
}

function parseEditorPayload(): { payload?: { definition?: unknown; plugin?: { manifest: unknown; code: string } }; error?: string } {
  if (editor.value.mode === 'plugin') {
    const manifestText = editor.value.manifestText.trim();
    if (!manifestText) return { error: '请填写 manifest（JSON）' };
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestText);
    } catch (err) {
      return { error: `manifest JSON 语法错误：${(err as Error).message}` };
    }
    return { payload: { plugin: { manifest, code: editor.value.codeText } } };
  }
  const parsed = parseEditorJson();
  if (parsed.error) return { error: parsed.error };
  return { payload: { definition: parsed.value } };
}

async function validateEditor() {
  resetCheck();
  const parsed = parseEditorPayload();
  if (parsed.error || !parsed.payload) {
    editor.value.errors = [parsed.error || '书源内容为空'];
    editor.value.checkOk = false;
    return;
  }
  editor.value.validating = true;
  try {
    const res = await api<CustomSourceValidateResult>('/api/sources/validate', {
      method: 'POST',
      body: parsed.payload,
    });
    editor.value.errors = res.errors;
    editor.value.checkOk = res.valid;
    if (res.valid && res.summary) {
      const s = res.summary;
      const label = typeLabel(s.type);
      const domainText = s.domains.length ? `，域名：${s.domains.join(', ')}` : '';
      editor.value.checkSummary = `校验通过：${label}书源「${s.name}」（id: ${s.id}${domainText}）`;
    }
  } catch (err) {
    editor.value.errors = [errorMessage(err)];
    editor.value.checkOk = false;
  } finally {
    editor.value.validating = false;
  }
}

async function testEditor() {
  resetCheck();
  const parsed = parseEditorPayload();
  if (parsed.error || !parsed.payload) {
    editor.value.errors = [parsed.error || '书源内容为空'];
    editor.value.checkOk = false;
    return;
  }
  const keyword = editor.value.testKeyword.trim();
  if (!keyword) {
    editor.value.testError = '请先填写测试关键词';
    return;
  }
  editor.value.testBusy = true;
  try {
    const res = await api<CustomSourceTestResult>('/api/sources/test', {
      method: 'POST',
      body: { ...parsed.payload, keyword },
    });
    editor.value.testResult = res;
  } catch (err) {
    editor.value.testError = errorMessage(err);
  } finally {
    editor.value.testBusy = false;
  }
}

async function saveEditor() {
  resetCheck();
  const parsed = parseEditorPayload();
  if (parsed.error || !parsed.payload) {
    editor.value.errors = [parsed.error || '书源内容为空'];
    editor.value.checkOk = false;
    return;
  }
  const originalId = editor.value.originalId;
  editor.value.saving = true;
  try {
    const data = await api<{ source: SourceStatus }>('/api/sources/save', {
      method: 'POST',
      body: { ...parsed.payload, originalId },
    });
    const saved = data.source;
    editor.value = blankEditor();
    if (originalId && originalId !== saved.id) clearMsg(originalId);
    const text = originalId
      ? originalId !== saved.id
        ? `书源已保存并重命名：${originalId} → ${saved.id}`
        : '书源已更新并生效'
      : '书源已创建并生效，可在搜索页使用';
    setMsg(saved.id, 'ok', text);
    showNotice('ok', `书源「${saved.name}」已保存并生效`);
    await load(true);
  } catch (err) {
    editor.value.errors = [errorMessage(err)];
    editor.value.checkOk = false;
  } finally {
    editor.value.saving = false;
  }
}

function formatEditor() {
  resetCheck();
  if (editor.value.mode === 'plugin') {
    const manifestText = editor.value.manifestText.trim();
    if (!manifestText) {
      editor.value.errors = ['请填写 manifest（JSON）'];
      editor.value.checkOk = false;
      return;
    }
    try {
      editor.value.manifestText = JSON.stringify(JSON.parse(manifestText), null, 2);
    } catch (err) {
      editor.value.errors = [`manifest JSON 语法错误：${(err as Error).message}`];
      editor.value.checkOk = false;
    }
    return;
  }
  const parsed = parseEditorJson();
  if (parsed.error) {
    editor.value.errors = [parsed.error];
    editor.value.checkOk = false;
    return;
  }
  editor.value.text = JSON.stringify(parsed.value, null, 2);
}

function applyTemplate(kind: EditorTemplateKind) {
  if (editor.value.originalId) return;
  let mode: EditorMode = 'json';
  let text = '';
  let manifestText = '';
  let codeText = '';
  if (kind === 'plugin') {
    mode = 'plugin';
    manifestText = JSON.stringify(PLUGIN_MANIFEST_EXAMPLE, null, 2);
    codeText = PLUGIN_CODE_EXAMPLE;
  } else {
    const tpl = kind === 'rule-json' ? RULE_JSON_EXAMPLE : kind === 'rule-html' ? RULE_HTML_EXAMPLE : PORTAL_EXAMPLE;
    text = JSON.stringify(tpl, null, 2);
  }
  if (isEditorDirty()) {
    if (!window.confirm('将用示例覆盖当前编辑内容，确定继续吗？')) return;
  }
  editor.value.mode = mode;
  editor.value.originalType = '';
  if (mode === 'plugin') {
    editor.value.manifestText = manifestText;
    editor.value.manifestBaseline = manifestText;
    editor.value.codeText = codeText;
    editor.value.codeBaseline = codeText;
    editor.value.text = '';
    editor.value.baseline = '';
    editor.value.entryName = 'index.ts';
  } else {
    editor.value.text = text;
    editor.value.baseline = text;
    editor.value.manifestText = '';
    editor.value.manifestBaseline = '';
    editor.value.codeText = '';
    editor.value.codeBaseline = '';
  }
  resetCheck();
}

function pickImportFile() {
  fileInputRef.value?.click();
}

async function onImportFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  resetCheck();
  if (file.size > 512 * 1024) {
    editor.value.errors = ['文件过大（上限 512 KB），不像是书源定义文件'];
    editor.value.checkOk = false;
    return;
  }
  try {
    const text = await file.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      editor.value.errors = [`导入文件的 JSON 语法错误：${(err as Error).message}`];
      editor.value.checkOk = false;
      return;
    }
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    if (obj && obj.manifest !== undefined && typeof obj.code === 'string' && (obj.type === 'plugin' || Boolean(obj.manifest && typeof obj.manifest === 'object'))) {
      editor.value.mode = 'plugin';
      editor.value.originalType = 'plugin';
      editor.value.manifestText = JSON.stringify(obj.manifest, null, 2);
      editor.value.codeText = obj.code;
      editor.value.text = '';
      editor.value.baseline = '';
    } else {
      editor.value.mode = 'json';
      editor.value.originalType = '';
      editor.value.text = text;
      editor.value.manifestText = '';
      editor.value.codeText = '';
    }
    await validateEditor();
  } catch (err) {
    resetCheck();
    editor.value.errors = [`读取文件失败：${errorMessage(err)}`];
    editor.value.checkOk = false;
  }
}

function exportEditor() {
  if (editor.value.mode === 'plugin') {
    resetCheck();
    const manifestText = editor.value.manifestText.trim();
    if (!manifestText) {
      editor.value.errors = ['请填写 manifest（JSON）'];
      editor.value.checkOk = false;
      return;
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestText);
    } catch (err) {
      editor.value.errors = [`manifest JSON 语法错误：${(err as Error).message}`];
      editor.value.checkOk = false;
      return;
    }
    const obj = manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? (manifest as { id?: unknown }) : {};
    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const base = /^[a-z0-9][a-z0-9_-]{0,47}$/.test(rawId) ? rawId : 'plugin-source';
    const bundle = { type: 'plugin', manifest, code: editor.value.codeText };
    downloadJson(bundle, base);
    return;
  }
  const parsed = parseEditorJson();
  if (parsed.error) {
    resetCheck();
    editor.value.errors = [parsed.error];
    editor.value.checkOk = false;
    return;
  }
  const obj = parsed.value as { id?: unknown };
  const rawId = typeof obj?.id === 'string' ? obj.id.trim() : '';
  const base = /^[a-z0-9][a-z0-9_-]{0,47}$/.test(rawId) ? rawId : 'custom-source';
  downloadJson(parsed.value, base);
}

function downloadJson(value: unknown, base: string) {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${base}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function removeSource(s: SourceStatus) {
  const extra = s.storage ? `定义文件（data/${s.storage}）` : '定义文件';
  if (!window.confirm(`确定删除书源「${s.name}」吗？将同时删除其${extra}与本地会话、浏览器配置；内置书源可通过「恢复内置书源」找回。`)) return;
  busy.value = { ...busy.value, [`${s.id}:delete`]: true };
  try {
    await api(`/api/sources/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
    if (editor.value.open && editor.value.originalId === s.id) editor.value = blankEditor();
    clearMsg(s.id);
    showNotice('ok', `已删除书源「${s.name}」`);
  } catch (err) {
    setMsg(s.id, 'err', errorMessage(err));
  } finally {
    const next = { ...busy.value };
    delete next[`${s.id}:delete`];
    busy.value = next;
    await load(true);
  }
}

async function restoreBuiltin() {
  if (!window.confirm('确定从安装包恢复内置书源吗？将覆盖同名的内置插件、规则与门户文件（自定义书源不受影响），你此前对内置书源的修改会被还原。')) return;
  notice.value = null;
  busy.value = { ...busy.value, 'global:restore': true };
  try {
    const data = await api<{ restored: number }>('/api/sources/restore-builtin', { method: 'POST' });
    showNotice('ok', `已恢复 ${data.restored} 个内置书源`);
    await load(true);
  } catch (err) {
    showNotice('err', errorMessage(err));
  } finally {
    const next = { ...busy.value };
    delete next['global:restore'];
    busy.value = next;
  }
}

function fileStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function exportSource(s: SourceStatus) {
  void act(s.id, 'export', async () => {
    const data = await api<SourceExportPackage>(`/api/sources/${encodeURIComponent(s.id)}/export`);
    if (!data.sources?.length) throw new Error('没有可导出的书源内容');
    const safeId = (data.sources[0].id || s.id).replace(/[^a-zA-Z0-9_-]/g, '_') || 'source';
    const base = `ebook-source-${safeId}-${fileStamp()}`;
    downloadJson(data, base);
    setMsg(s.id, 'ok', `已导出单个书源「${s.name}」：${base}.json（含启停状态，不含登录会话、Cookie 与令牌）`);
  });
}

async function exportSources() {
  transferNotice.value = null;
  busy.value = { ...busy.value, 'global:export': true };
  try {
    const data = await api<SourceExportPackage>('/api/sources/export');
    if (!data.sources?.length) {
      transferNotice.value = { kind: 'err', text: '当前没有可导出的书源' };
      return;
    }
    downloadJson(data, `ebook-sources-${fileStamp()}`);
    const skipped = data.skipped?.length ?? 0;
    transferNotice.value = {
      kind: skipped > 0 ? 'err' : 'ok',
      text: `已一键导出全部 ${data.sources.length} 个书源${skipped > 0 ? `，另有 ${skipped} 个书源读取失败未导出：${data.skipped.slice(0, 5).map((s) => s.id).join('、')}${skipped > 5 ? ' 等' : ''}` : ''}`,
    };
  } catch (err) {
    transferNotice.value = { kind: 'err', text: `导出失败：${errorMessage(err)}` };
  } finally {
    const next = { ...busy.value };
    delete next['global:export'];
    busy.value = next;
  }
}

function isImporting(): boolean {
  return Boolean(busy.value['global:import-all'] || busy.value['global:import-single']);
}

function countImportSources(parsed: unknown): { count?: number; error?: string } {
  if (Array.isArray(parsed)) return { count: parsed.length };
  if (!parsed || typeof parsed !== 'object') return { error: '书源文件必须是 JSON 对象或数组' };
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.sources)) {
    if (typeof obj.app === 'string' && obj.app !== 'ebook-sources') return { error: `不支持的书源包类型：${obj.app}` };
    return { count: obj.sources.length };
  }
  return { count: 1 };
}

async function importSourceFile(file: File, singleOnly: boolean) {
  transferNotice.value = null;
  if (file.size > 4 * 1024 * 1024) {
    transferNotice.value = { kind: 'err', text: '文件过大（上限 4 MB）' };
    return;
  }
  const overwrite = packageOverwrite.value;
  const busyKey = singleOnly ? 'global:import-single' : 'global:import-all';
  const modeText = singleOnly ? '单个书源' : '书源文件';
  try {
    const text = await file.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      transferNotice.value = { kind: 'err', text: `导入文件的 JSON 语法错误：${(err as Error).message}` };
      return;
    }
    if (singleOnly) {
      const inspected = countImportSources(parsed);
      if (inspected.error) {
        transferNotice.value = { kind: 'err', text: inspected.error };
        return;
      }
      if (inspected.count === 0) {
        transferNotice.value = { kind: 'err', text: '书源文件中没有可导入的书源' };
        return;
      }
      if ((inspected.count ?? 0) > 1) {
        transferNotice.value = {
          kind: 'err',
          text: `该文件包含 ${inspected.count} 个书源；「导入单个书源」只接受单个书源，导入全部请点「一键导入全部书源」`,
        };
        return;
      }
    }
    if (!window.confirm(`确定导入${modeText}「${file.name}」吗？${overwrite ? '同名书源会被覆盖。' : '同名书源将跳过。'}书源文件不包含登录会话、Cookie 与令牌。`)) return;
    busy.value = { ...busy.value, [busyKey]: true };
    const data = await api<SourceImportResult>('/api/sources/import', {
      method: 'POST',
      body: { payload: parsed, overwrite },
    });
    const summary = `新增 ${data.imported} 个，覆盖 ${data.updated} 个，跳过 ${data.skipped} 个，失败 ${data.failed.length} 个`;
    const skippedText = data.skippedIds.length
      ? `（同名已存在：${data.skippedIds.slice(0, 8).join('、')}${data.skippedIds.length > 8 ? ' 等' : ''}）`
      : '';
    const failedText = data.failed.length
      ? `；失败详情：${data.failed.slice(0, 5).map((f) => `${f.id}（${f.message}）`).join('；')}${data.failed.length > 5 ? ' 等' : ''}`
      : '';
    transferNotice.value = {
      kind: data.failed.length ? 'err' : 'ok',
      text: `${singleOnly ? '单个书源导入完成' : '书源批量导入完成'}：${summary}${skippedText}${failedText}`,
    };
    await load(true);
  } catch (err) {
    transferNotice.value = { kind: 'err', text: `导入失败：${errorMessage(err)}` };
  } finally {
    const next = { ...busy.value };
    delete next[busyKey];
    busy.value = next;
  }
}

function pickPackageFile() {
  packageInputRef.value?.click();
}

function pickSingleSourceFile() {
  singleSourceInputRef.value?.click();
}

async function onImportPackageFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) await importSourceFile(file, false);
}

async function onImportSingleFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) await importSourceFile(file, true);
}

onMounted(() => {
  void load();
  timer = window.setInterval(() => {
    void load(true);
  }, 4000);
});

onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer);
  if (noticeTimer) window.clearTimeout(noticeTimer);
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>书源与登录</h1>
        <div class="sub">管理插件、规则与门户书源：所有书源均可在本页直接编辑、替换、删除或导出/导入，保存后立即生效；登录为可选能力，请仅在你本人的账户下于官方页面完成登录，本软件不索要也不代输账号密码、验证码或扫码内容。</div>
      </div>
      <div class="row">
        <span v-if="browser" class="small">
          <span class="badge" :class="browser.available ? 'badge-ok' : 'badge-warn'">
            {{ browser.available ? `浏览器可用${browser.name ? '（' + browser.name + '）' : ''}` : '未检测到可用浏览器' }}
          </span>
        </span>
        <button v-if="seedAvailable" class="btn" :disabled="busy['global:restore']" @click="restoreBuiltin">
          {{ busy['global:restore'] ? '恢复中…' : '恢复内置书源' }}
        </button>
        <button class="btn btn-primary" @click="startCreate">{{ editor.open && !editor.originalId ? '正在新增…' : '新增书源' }}</button>
        <button class="btn" @click="load()">刷新</button>
      </div>
    </div>

    <section class="card transfer-card">
      <div class="row-between transfer-row">
        <div class="transfer-info">
          <h2 class="browser-title">书源导出 / 导入</h2>
          <div class="small muted">
            单个书源：在下方书源卡片点「导出」保存为单个 JSON 文件，或点「导入单个书源」选择单个书源 / 插件 bundle 新增或覆盖。
            全部书源：点「一键导出全部书源」打包全部书源的规则/门户 JSON、插件 manifest 与入口代码以及启停状态；点「一键导入全部书源」选择导出的书源包或书源数组一键恢复。登录会话、Cookie、令牌不会包含在导出文件中。
          </div>
        </div>
        <div class="row transfer-actions">
          <input ref="packageInputRef" type="file" accept=".json,application/json" class="hidden-file" @change="onImportPackageFile" />
          <input ref="singleSourceInputRef" type="file" accept=".json,application/json" class="hidden-file" @change="onImportSingleFile" />
          <label class="small transfer-check">
            <input v-model="packageOverwrite" type="checkbox" :disabled="isImporting() || Boolean(busy['global:export'])" />
            覆盖同名书源
          </label>
          <button class="btn btn-sm" :disabled="Boolean(busy['global:export']) || isImporting()" @click="exportSources">
            {{ busy['global:export'] ? '导出中…' : '一键导出全部书源' }}
          </button>
          <button class="btn btn-sm" :disabled="isImporting() || Boolean(busy['global:export'])" @click="pickSingleSourceFile">
            {{ busy['global:import-single'] ? '导入中…' : '导入单个书源' }}
          </button>
          <button class="btn btn-sm btn-primary" :disabled="isImporting() || Boolean(busy['global:export'])" @click="pickPackageFile">
            {{ busy['global:import-all'] ? '导入中…' : '一键导入全部书源' }}
          </button>
        </div>
      </div>
      <div v-if="transferNotice" class="banner row-between" :class="transferNotice.kind === 'ok' ? 'ok-box' : 'error-box'">
        <span>{{ transferNotice.text }}</span>
        <button class="btn btn-sm" @click="transferNotice = null">关闭</button>
      </div>
    </section>

    <section v-if="browser" class="card browser-card">
      <div class="row-between">
        <div class="row">
          <h2 class="browser-title">浏览器</h2>
          <span class="badge" :class="browser.available ? 'badge-ok' : 'badge-warn'">{{ browser.available ? '可用' : '不可用' }}</span>
          <span v-if="browser.name" class="small"><strong>{{ browser.name }}</strong></span>
          <span v-if="browser.path" class="small mono muted browser-active-path" :title="browser.path">{{ browser.path }}</span>
        </div>
        <button class="btn btn-sm" :disabled="browserBusy" @click="refreshBrowser">{{ browserBusy ? '检测中…' : '重新检测' }}</button>
      </div>
      <div class="small muted browser-intro">
        自动识别本机任意 Chromium 内核浏览器（Edge、Chrome、Chromium、360、QQ、搜狗、夸克、千问、2345、UC、傲游、猎豹、华为、联想、百度、115、Brave、Vivaldi、Opera 等），不要求必须安装 Edge 或 Chrome。
        未检测到浏览器时，规则/插件书源、内置阅读与静态在线阅读仍可正常使用；门户检索、登录窗口和需要脚本渲染的在线页面会跳过或给出明确提示。
      </div>
      <div v-if="!browser.available" class="warn-box small">{{ browser.message }}</div>
      <div v-if="browser.note" class="warn-box small">{{ browser.note }}</div>
      <div v-if="browser.candidates?.length" class="browser-candidates">
        <div class="label">已检测到的浏览器（按尝试顺序）</div>
        <div v-for="c in browser.candidates" :key="c.path" class="browser-candidate small">
          <span class="badge" :class="c.failed ? 'badge-err' : 'badge-ok'">{{ c.failed ? '启动失败' : '已就绪' }}</span>
          <strong>{{ c.name }}</strong>
          <span class="badge badge-muted">{{ candidateSourceLabel(c.source) }}</span>
          <span class="mono muted browser-candidate-path" :title="c.path">{{ c.path }}</span>
        </div>
      </div>
      <div v-for="(w, i) in browser.warnings || []" :key="i" class="warn-box small">{{ w }}</div>
      <div class="browser-config">
        <label class="label" for="browser-custom-path">自定义浏览器路径（可选，留空则自动检测）</label>
        <div class="row browser-config-row">
          <input
            id="browser-custom-path"
            v-model="browserPathDraft"
            class="input browser-path-input"
            type="text"
            placeholder="例如 C:\Program Files\QianwenApp\qianwen.exe（任意 Chromium 内核浏览器）"
            @input="onBrowserPathInput"
            @keyup.enter="saveBrowserPathClick"
          />
          <button class="btn btn-sm btn-primary" :disabled="browserBusy" @click="saveBrowserPathClick">{{ browserBusy ? '检测中…' : '保存并检测' }}</button>
          <button v-if="browser.customPath || browserPathDraft" class="btn btn-sm" :disabled="browserBusy" @click="clearBrowserPath">清除自定义</button>
        </div>
        <div v-if="browserError" class="error-box small">{{ browserError }}</div>
        <div v-if="browserNotice" class="ok-box small">{{ browserNotice }}</div>
      </div>
    </section>

    <div v-if="activeWindow" class="info-box banner row-between">
      <span>
        当前可见浏览器窗口：<strong>{{ activeWindow.sourceId }}</strong> · {{ purposeLabel(activeWindow.purpose) }} · 打开于 {{ formatTime(activeWindow.openedAt) }}。
        同一时间仅允许一个可见窗口，登录窗口 15 分钟后自动关闭。
      </span>
      <button class="btn btn-sm" :disabled="busy['global:close']" @click="closeVisibleWindow">关闭可见窗口</button>
    </div>

    <div v-if="error" class="error-box banner">{{ error }}</div>

    <div v-if="notice" class="banner row-between" :class="notice.kind === 'ok' ? 'ok-box' : 'error-box'">
      <span>{{ notice.text }}</span>
      <button class="btn btn-sm" @click="notice = null">关闭</button>
    </div>

    <section v-if="editor.open" ref="editorRef" class="card editor-card">
      <div class="row-between">
        <div class="row">
          <h2 class="editor-title">
            {{ editor.originalId ? `编辑${typeLabel(editor.originalType)}书源：${editor.originalId}` : editor.mode === 'plugin' ? '新增插件书源' : '新增书源' }}
          </h2>
          <span class="badge" :class="editor.originalId ? 'badge-purple' : 'badge-ok'">{{ editor.originalId ? '编辑已有' : '新建' }}</span>
          <span v-if="editor.mode === 'plugin'" class="badge badge-info">插件 · TypeScript</span>
        </div>
        <div class="row">
          <input ref="fileInputRef" type="file" accept=".json,application/json" class="hidden-file" @change="onImportFile" />
          <button class="btn btn-sm" :disabled="editor.loadingDefinition || editor.saving" @click="pickImportFile">导入 JSON 文件</button>
          <button class="btn btn-sm" :disabled="editor.loadingDefinition || editor.saving" @click="exportEditor">导出当前 JSON</button>
          <button class="btn btn-sm" :disabled="editor.saving" @click="closeEditor">关闭</button>
        </div>
      </div>

      <p class="small muted editor-help">
        所有书源都可在此编辑并立即生效：<strong>规则书源</strong>（<code>type: "rule"</code>，JSONPath / CSS 选择器抽取）、
        <strong>门户书源</strong>（<code>type: "portal"</code>，用本机 Chromium 内核浏览器打开检索页后抽取条目）、
        <strong>插件书源</strong>（<code>type: "plugin"</code>，编辑 <span class="mono">manifest.json</span> 与 TypeScript 入口代码，在 QuickJS 沙箱中运行，可用 <code>ctx.http</code> 与 <code>ctx.log</code>）。
        修改已有书源会写回 <span class="mono">data/</span> 下对应文件（卡片上会显示存储位置）；新增规则/门户保存到 <span class="mono">data/custom/&lt;id&gt;.json</span>，新增插件保存到 <span class="mono">data/plugins/&lt;id&gt;/</span>。删除会移除定义文件，内置书源可通过「恢复内置书源」找回。请仅添加你有权访问的来源，本软件不会绕过登录、验证码或 DRM。
      </p>

      <div class="row editor-toolbar">
        <span class="small muted">填入示例：</span>
        <button class="btn btn-sm" :disabled="editor.saving || Boolean(editor.originalId)" @click="applyTemplate('rule-json')">规则 · JSON 接口</button>
        <button class="btn btn-sm" :disabled="editor.saving || Boolean(editor.originalId)" @click="applyTemplate('rule-html')">规则 · HTML 页面</button>
        <button class="btn btn-sm" :disabled="editor.saving || Boolean(editor.originalId)" @click="applyTemplate('portal')">门户 · 浏览器抽取</button>
        <button class="btn btn-sm" :disabled="editor.saving || Boolean(editor.originalId)" @click="applyTemplate('plugin')">插件 · TypeScript</button>
        <button class="btn btn-sm" :disabled="editor.loadingDefinition || editor.saving" @click="formatEditor">格式化</button>
      </div>

      <div v-if="editor.loadingDefinition" class="small muted editor-loading"><span class="spin"></span> 正在读取书源定义…</div>
      <template v-else>
        <template v-if="editor.mode === 'plugin'">
          <label class="label" for="source-manifest-editor">manifest（manifest.json）</label>
          <textarea
            id="source-manifest-editor"
            v-model="editor.manifestText"
            class="textarea editor-textarea editor-textarea-sm"
            rows="12"
            spellcheck="false"
            placeholder="插件 manifest JSON"
            :disabled="editor.saving"
          ></textarea>
          <label class="label" for="source-code-editor">入口代码（{{ editor.entryName || 'index.ts' }}）</label>
          <textarea
            id="source-code-editor"
            v-model="editor.codeText"
            class="textarea editor-textarea"
            rows="22"
            spellcheck="false"
            placeholder="export default function createSource(ctx) { ... }"
            :disabled="editor.saving"
          ></textarea>
        </template>
        <template v-else>
          <label class="label" for="custom-source-editor">书源定义（JSON）</label>
          <textarea
            id="custom-source-editor"
            v-model="editor.text"
            class="textarea editor-textarea"
            rows="18"
            spellcheck="false"
            placeholder="在此粘贴或编写书源 JSON 定义"
            :disabled="editor.saving"
          ></textarea>
        </template>

        <div class="row editor-actions">
          <button class="btn btn-sm" :disabled="editor.validating || editor.saving" @click="validateEditor">
            {{ editor.validating ? '校验中…' : '校验定义' }}
          </button>
          <label class="label test-label" for="custom-source-test-keyword">测试搜索</label>
          <input
            id="custom-source-test-keyword"
            v-model="editor.testKeyword"
            class="input input-inline test-input"
            type="text"
            maxlength="100"
            placeholder="输入关键词"
            @keyup.enter="testEditor"
          />
          <button class="btn btn-sm" :disabled="editor.testBusy || editor.saving" @click="testEditor">
            {{ editor.testBusy ? '测试中…' : '测试' }}
          </button>
          <span class="grow"></span>
          <button class="btn btn-primary" :disabled="editor.saving || editor.loadingDefinition" @click="saveEditor">
            {{ editor.saving ? '保存中…' : editor.originalId ? '保存修改' : '保存书源' }}
          </button>
        </div>

        <div v-if="editor.errors.length" class="error-box small editor-feedback">
          <div class="feedback-title">书源定义有误：</div>
          <div v-for="(e, i) in editor.errors" :key="i">· {{ e }}</div>
        </div>
        <div v-else-if="editor.checkOk" class="ok-box small editor-feedback">{{ editor.checkSummary || '校验通过' }}</div>

        <div v-if="editor.testError" class="error-box small editor-feedback">测试失败：{{ editor.testError }}</div>
        <div v-else-if="editor.testResult" class="ok-box small editor-feedback">
          <div>
            测试成功：关键词「{{ editor.testResult.keyword }}」返回 {{ editor.testResult.count }} 条，耗时 {{ editor.testResult.elapsedMs }} ms
            <template v-if="editor.testResult.hasMore">（还有下一页）</template>
            <template v-if="editor.testResult.total !== undefined">，总计约 {{ editor.testResult.total }} 条</template>。
          </div>
          <ul v-if="editor.testResult.books.length" class="test-books">
            <li v-for="b in editor.testResult.books" :key="b.id">
              <strong>{{ b.title }}</strong>
              <span v-if="b.authors?.length" class="muted"> — {{ b.authors.join(' / ') }}</span>
            </li>
          </ul>
          <div v-else class="muted">没有抽取到书目条目，请检查 search.list 与 fields 配置。</div>
        </div>
      </template>
    </section>

    <div v-if="loading && sources.length === 0" class="card loading-card">
      <span class="spin"></span> 正在加载书源…
    </div>

    <div v-else class="stack">
      <article v-for="s in sources" :key="s.id" class="card source-card" :class="{ 'is-disabled': !s.enabled }">
        <div class="row-between">
          <div class="row">
            <h3 class="source-name">{{ s.name }}</h3>
            <span class="badge badge-info">{{ SOURCE_TYPE_LABEL[s.type] || s.type }}</span>
            <span class="badge" :class="s.category === 'paper' ? 'badge-purple' : 'badge-muted'" title="搜索结果会按图书 / 论文分开显示">{{ SOURCE_CATEGORY_LABEL[s.category] || '图书' }}</span>
            <span v-if="s.custom" class="badge badge-purple" title="保存在 data/custom/ 下的自定义书源">自定义</span>
            <span class="badge badge-muted">v{{ s.version }}</span>
            <span class="badge" :class="licenseClass(s.license)">{{ LICENSE_LABEL[s.license] || s.license }}</span>
            <span v-if="s.experimental" class="badge badge-warn" title="实验性接入，字段或检索效果可能有偏差">实验性</span>
            <span
              v-if="s.requiresBrowser"
              class="badge"
              :class="browser?.available ? 'badge-muted' : 'badge-warn'"
              :title="browser?.available ? '该源检索需要通过本机浏览器打开页面' : '该源需要浏览器，但当前未检测到可用浏览器'"
            >{{ browser?.available ? '需要浏览器' : '缺少浏览器' }}</span>
            <span class="badge" :class="s.enabled ? 'badge-ok' : 'badge-muted'">{{ s.enabled ? '已启用' : '已停用' }}</span>
          </div>
          <div class="row">
            <button class="btn btn-sm" :disabled="(editor.loadingDefinition && editor.originalId !== s.id) || isBusy(s.id, 'delete')" @click="openEdit(s)">编辑</button>
            <button
              class="btn btn-sm"
              :disabled="isBusy(s.id, 'export') || isBusy(s.id, 'delete')"
              title="导出该书源为单个 JSON 文件（含启停状态，不含登录会话、Cookie 与令牌）"
              @click="exportSource(s)"
            >
              {{ isBusy(s.id, 'export') ? '导出中…' : '导出' }}
            </button>
            <button class="btn btn-danger btn-sm" :disabled="isBusy(s.id, 'delete')" @click="removeSource(s)">
              {{ isBusy(s.id, 'delete') ? '删除中…' : '删除' }}
            </button>
            <button class="btn btn-sm" :disabled="isBusy(s.id, 'toggle')" @click="toggle(s)">{{ s.enabled ? '停用' : '启用' }}</button>
            <button class="btn btn-sm" :disabled="isBusy(s.id, 'reload')" @click="reload(s)">{{ isBusy(s.id, 'reload') ? '重载中…' : '重载' }}</button>
          </div>
        </div>

        <p v-if="s.description" class="desc">{{ s.description }}</p>

        <div class="small muted">
          ID <span class="mono">{{ s.id }}</span>
          <template v-if="s.storage"> · 存储 <span class="mono">data/{{ s.storage }}</span></template>
          <template v-if="s.domains?.length"> · 域名 <span class="mono">{{ s.domains.join(', ') }}</span></template>
          <template v-if="s.readDomains?.length"> · 额外阅读域名 <span class="mono">{{ s.readDomains.join(', ') }}</span></template>
          <template v-if="s.homepage"> · <a :href="s.homepage" target="_blank" rel="noopener noreferrer">打开官网</a></template>
        </div>
        <p v-if="s.licenseNote" class="small muted">许可说明：{{ s.licenseNote }}</p>

        <div class="row policy-line">
          <span class="label">请求策略</span>
          <span class="badge" :class="hasSourcePolicy(s) ? 'badge-purple' : 'badge-muted'">
            {{ hasSourcePolicy(s) ? '书源独立策略' : '使用默认策略' }}
          </span>
          <span class="small muted">
            {{ hasSourcePolicy(s) ? sourcePolicySummary(s) : '未单独设置，按默认策略执行' }}
          </span>
          <RouterLink class="btn btn-sm" :to="{ path: '/policy', query: { source: s.id } }">
            {{ hasSourcePolicy(s) ? '编辑请求策略' : '单独设置请求策略' }}
          </RouterLink>
        </div>

        <div v-if="s.errors?.length" class="error-box small">
          <div v-for="(e, i) in s.errors" :key="i">加载错误：{{ e }}</div>
        </div>

        <div v-if="s.requiresBrowser && browser && !browser.available" class="warn-box small">
          该书源检索需要通过本机浏览器打开页面，当前未检测到可用浏览器，搜索时会自动跳过；可在上方「浏览器」区域填写浏览器路径或重新检测。规则/插件书源与本地阅读不受影响。
        </div>

        <div class="session-block">
          <div class="row">
            <span class="label">会话状态</span>
            <span class="badge" :class="sessionClass(s)">{{ sessionText(s) }}</span>
            <span v-if="s.auth && s.auth.type !== 'none'" class="small muted">认证方式：{{ authLabel(s.auth.type) }}</span>
            <span v-if="s.auth && s.auth.type !== 'none' && s.session.hasCookies" class="small muted">本地 Cookie {{ s.session.cookieCount }} 个</span>
            <span v-if="s.session.hasToken" class="small muted">已保存令牌</span>
            <span v-if="s.session.checkedAt" class="small muted">检查于 {{ formatTime(s.session.checkedAt) }}</span>
          </div>
          <div v-if="s.session.message" class="small muted">{{ s.session.message }}</div>
          <div v-if="s.auth?.requiredCookies?.length" class="small muted">
            关键 Cookie：<span class="mono">{{ s.auth.requiredCookies.join(', ') }}</span>（登录状态仅为本地启发式判断，实际以官网为准）
          </div>
          <div v-if="s.cooldown.active" class="warn-box small row-between">
            <span>
              冷却中：{{ s.cooldown.reason || '触发风控或限流' }}
              <template v-if="s.cooldown.until">（至 {{ formatTime(s.cooldown.until) }}）</template>
            </span>
            <button class="btn btn-sm" :disabled="isBusy(s.id, 'cooldown')" @click="clearCooldown(s)">解除冷却</button>
          </div>
          <div v-if="s.activeWindow" class="info-box small">
            该源有可见窗口：{{ purposeLabel(s.activeWindow.purpose) }}，打开于 {{ formatTime(s.activeWindow.openedAt) }}
          </div>
        </div>

        <div class="row">
          <template v-if="s.canBrowserLogin">
            <button
              class="btn btn-primary btn-sm"
              :disabled="!browser?.available || Boolean(activeWindow) || isBusy(s.id, 'login')"
              :title="loginDisabledReason()"
              @click="openLogin(s)"
            >
              {{ isBusy(s.id, 'login') ? '打开中…' : '打开登录窗口' }}
            </button>
            <button class="btn btn-sm" :disabled="!(s.loginWindowOpen || s.activeWindow) || isBusy(s.id, 'complete')" @click="completeLogin(s)">
              {{ isBusy(s.id, 'complete') ? '读取中…' : '我已完成登录' }}
            </button>
            <button class="btn btn-sm" :disabled="!(s.loginWindowOpen || s.activeWindow) || isBusy(s.id, 'cancel')" @click="cancelLogin(s)">取消登录</button>
          </template>
          <button v-if="s.auth && s.auth.type !== 'none'" class="btn btn-sm" :disabled="isBusy(s.id, 'verify')" @click="verify(s)">
            {{ isBusy(s.id, 'verify') ? '检查中…' : '检查登录状态' }}
          </button>
          <button v-if="s.auth && s.auth.type !== 'none' && (s.session.hasCookies || s.session.hasToken)" class="btn btn-danger btn-sm" :disabled="isBusy(s.id, 'clear')" @click="clearSession(s)">
            清除会话
          </button>
        </div>

        <div v-if="s.canImportCookie" class="import-block">
          <label class="label" :for="`cookie-${s.id}`">导入 Cookie（可选）</label>
          <textarea
            :id="`cookie-${s.id}`"
            v-model="cookieDrafts[s.id]"
            class="textarea"
            rows="2"
            placeholder="在已登录该网站的浏览器开发者工具中复制 Cookie 请求头并粘贴到这里，例如：name=value; name2=value2"
          ></textarea>
          <div class="row">
            <button class="btn btn-sm" :disabled="!cookieDrafts[s.id]?.trim() || isBusy(s.id, 'cookie')" @click="importCookie(s)">
              {{ isBusy(s.id, 'cookie') ? '导入中…' : '导入 Cookie' }}
            </button>
            <span class="small muted">Cookie 仅保存在本机 <span class="mono">data/sessions/</span>（权限 0600），用于你本人会话。</span>
          </div>
        </div>

        <div v-if="s.canImportToken" class="import-block">
          <label class="label" :for="`token-${s.id}`">{{ s.auth?.tokenLabel || '访问令牌' }}</label>
          <div class="row">
            <input
              :id="`token-${s.id}`"
              v-model="tokenDrafts[s.id]"
              class="input grow"
              type="password"
              autocomplete="off"
              :placeholder="s.auth?.tokenHint || '粘贴你的个人访问令牌'"
            />
            <button class="btn btn-sm" :disabled="!tokenDrafts[s.id]?.trim() || isBusy(s.id, 'token')" @click="saveToken(s)">
              {{ isBusy(s.id, 'token') ? '保存中…' : '保存令牌' }}
            </button>
          </div>
        </div>

        <div v-if="messages[s.id]" class="small" :class="messages[s.id].kind === 'ok' ? 'ok-box' : 'error-box'">{{ messages[s.id].text }}</div>

        <div v-if="s.logs?.length" class="logs-block">
          <div class="label">运行日志（{{ s.logs.length }} 条）</div>
          <pre class="logs">{{ s.logs.join('\n') }}</pre>
        </div>
      </article>
    </div>
  </div>
</template>

<style scoped>
.loading-card {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--ink-soft);
  padding: 22px;
}

.source-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.browser-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}

.transfer-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}

.transfer-row {
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 12px;
}

.transfer-info {
  flex: 1 1 360px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  line-height: 1.65;
}

.transfer-actions {
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}

.transfer-check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.browser-title {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 18px;
}

.browser-intro {
  line-height: 1.65;
}

.browser-active-path {
  overflow-wrap: anywhere;
  word-break: break-all;
}

.browser-candidates {
  display: flex;
  flex-direction: column;
  gap: 4px;
  background: #faf8f3;
  border: 1px solid var(--line-soft);
  border-radius: 8px;
  padding: 8px 10px;
}

.browser-candidate {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.browser-candidate-path {
  font-size: 11.5px;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.browser-config {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.browser-config-row {
  gap: 6px;
  align-items: center;
}

.browser-path-input {
  flex: 1 1 320px;
  min-width: 0;
}

.source-card.is-disabled {
  background: #fbfaf7;
}

.source-card.is-disabled .source-name {
  color: var(--ink-soft);
}

.source-name {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 17px;
}

.desc {
  color: var(--ink-soft);
  font-size: 13px;
}

.policy-line {
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.session-block {
  display: flex;
  flex-direction: column;
  gap: 5px;
  background: #faf8f3;
  border: 1px solid var(--line-soft);
  border-radius: 8px;
  padding: 8px 10px;
}

.import-block {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.logs-block {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.editor-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}

.editor-title {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 18px;
}

.editor-help {
  line-height: 1.7;
}

.editor-help code {
  font-family: var(--mono);
  font-size: 11.5px;
  background: #f4f2ec;
  border-radius: 4px;
  padding: 1px 4px;
}

.hidden-file {
  display: none;
}

.editor-toolbar {
  gap: 6px;
}

.editor-textarea {
  min-height: 300px;
  font-size: 12.5px;
  line-height: 1.55;
  tab-size: 2;
}

.editor-textarea-sm {
  min-height: 150px;
}

.editor-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 18px 0;
}

.editor-actions {
  gap: 6px;
}

.test-label {
  margin-left: 4px;
}

.test-input {
  width: 160px;
}

.editor-feedback {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.feedback-title {
  font-weight: 600;
}

.test-books {
  margin: 4px 0 0;
  padding-left: 18px;
}

.test-books li {
  margin: 1px 0;
}

@media (max-width: 720px) {
  .test-input {
    width: 100%;
  }
}
</style>
