<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import {
  api,
  errorMessage,
  formatTime,
  LICENSE_LABEL,
  SOURCE_TYPE_LABEL,
  type ActiveWindow,
  type AuthConfig,
  type BrowserAvailability,
  type LicenseCode,
  type SessionInfo,
  type SourceStatus,
} from '../api';

const sources = ref<SourceStatus[]>([]);
const browser = ref<BrowserAvailability | null>(null);
const activeWindow = ref<ActiveWindow | null>(null);
const loading = ref(true);
const error = ref('');
const busy = ref<Record<string, boolean>>({});
const messages = ref<Record<string, { kind: 'ok' | 'err'; text: string }>>({});
const cookieDrafts = ref<Record<string, string>>({});
const tokenDrafts = ref<Record<string, string>>({});
let timer: number | undefined;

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
    const data = await api<{ sources: SourceStatus[]; browser: BrowserAvailability; activeWindow: ActiveWindow | null }>('/api/sources');
    sources.value = data.sources;
    browser.value = data.browser;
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

onMounted(() => {
  void load();
  timer = window.setInterval(() => {
    void load(true);
  }, 4000);
});

onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>书源与登录</h1>
        <div class="sub">管理插件、规则与门户书源；登录为可选能力，请仅在你本人的账户下于官方页面完成登录，本软件不索要也不代输账号密码、验证码或扫码内容。</div>
      </div>
      <div class="row">
        <span v-if="browser" class="small" :class="browser.available ? 'muted' : ''">
          <span class="badge" :class="browser.available ? 'badge-ok' : 'badge-err'">
            {{ browser.available ? `系统浏览器可用${browser.channel ? '（' + browser.channel + '）' : ''}` : '系统浏览器不可用' }}
          </span>
        </span>
        <button class="btn" @click="load()">刷新</button>
      </div>
    </div>

    <div v-if="browser && !browser.available" class="warn-box banner">{{ browser.message }}</div>

    <div v-if="activeWindow" class="info-box banner row-between">
      <span>
        当前可见浏览器窗口：<strong>{{ activeWindow.sourceId }}</strong> · {{ purposeLabel(activeWindow.purpose) }} · 打开于 {{ formatTime(activeWindow.openedAt) }}。
        同一时间仅允许一个可见窗口，登录窗口 15 分钟后自动关闭。
      </span>
      <button class="btn btn-sm" :disabled="busy['global:close']" @click="closeVisibleWindow">关闭可见窗口</button>
    </div>

    <div v-if="error" class="error-box banner">{{ error }}</div>

    <div v-if="loading && sources.length === 0" class="card loading-card">
      <span class="spin"></span> 正在加载书源…
    </div>

    <div v-else class="stack">
      <article v-for="s in sources" :key="s.id" class="card source-card" :class="{ 'is-disabled': !s.enabled }">
        <div class="row-between">
          <div class="row">
            <h3 class="source-name">{{ s.name }}</h3>
            <span class="badge badge-info">{{ SOURCE_TYPE_LABEL[s.type] || s.type }}</span>
            <span class="badge badge-muted">v{{ s.version }}</span>
            <span class="badge" :class="licenseClass(s.license)">{{ LICENSE_LABEL[s.license] || s.license }}</span>
            <span v-if="s.experimental" class="badge badge-warn" title="实验性接入，字段或检索效果可能有偏差">实验性</span>
            <span class="badge" :class="s.enabled ? 'badge-ok' : 'badge-muted'">{{ s.enabled ? '已启用' : '已停用' }}</span>
          </div>
          <div class="row">
            <button class="btn btn-sm" :disabled="isBusy(s.id, 'toggle')" @click="toggle(s)">{{ s.enabled ? '停用' : '启用' }}</button>
            <button class="btn btn-sm" :disabled="isBusy(s.id, 'reload')" @click="reload(s)">{{ isBusy(s.id, 'reload') ? '重载中…' : '重载' }}</button>
          </div>
        </div>

        <p v-if="s.description" class="desc">{{ s.description }}</p>

        <div class="small muted">
          ID <span class="mono">{{ s.id }}</span>
          <template v-if="s.domains?.length"> · 域名 <span class="mono">{{ s.domains.join(', ') }}</span></template>
          <template v-if="s.homepage"> · <a :href="s.homepage" target="_blank" rel="noopener noreferrer">打开官网</a></template>
        </div>
        <p v-if="s.licenseNote" class="small muted">许可说明：{{ s.licenseNote }}</p>

        <div v-if="s.errors?.length" class="error-box small">
          <div v-for="(e, i) in s.errors" :key="i">加载错误：{{ e }}</div>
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
              :title="activeWindow ? '当前已有可见窗口，请先完成或关闭' : ''"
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
</style>
