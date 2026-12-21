<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import {
  api,
  errorMessage,
  SOURCE_TYPE_LABEL,
  type Policy,
  type PolicyOverride,
  type SourceStatus,
} from '../api';

type ProxyMode = 'inherit' | 'direct' | 'custom';

interface SourceDraft {
  userAgent: string;
  defaultRps: string;
  requestTimeoutMs: string;
  cacheTtlMs: string;
  maxRetries: string;
  proxyMode: ProxyMode;
  proxy: string;
}

interface SourceNotice {
  id: string;
  kind: 'ok' | 'err';
  text: string;
}

const route = useRoute();
const form = ref<Policy | null>(null);
const loading = ref(true);
const saving = ref(false);
const error = ref('');
const savedMsg = ref('');

const sources = ref<SourceStatus[]>([]);
const sourcesLoading = ref(false);
const sourcesError = ref('');
const editingId = ref<string | null>(null);
const draft = ref<SourceDraft | null>(null);
const sourceBusy = ref<string | null>(null);
const sourceNotice = ref<SourceNotice | null>(null);

const uaPlaceholder = computed(() => (form.value ? `继承默认：${form.value.userAgent}` : '留空继承默认策略'));
const timeoutPlaceholder = computed(() => (form.value ? `继承默认：${form.value.requestTimeoutMs} 毫秒` : '留空继承默认策略'));
const cachePlaceholder = computed(() => (form.value ? `继承默认：${form.value.cacheTtlMs} 毫秒` : '留空继承默认策略'));
const retriesPlaceholder = computed(() => (form.value ? `继承默认：${form.value.maxRetries}` : '留空继承默认策略'));
const defaultProxyLabel = computed(() => proxyLabel(form.value?.proxy ?? ''));

function emptyDraft(): SourceDraft {
  return {
    userAgent: '',
    defaultRps: '',
    requestTimeoutMs: '',
    cacheTtlMs: '',
    maxRetries: '',
    proxyMode: 'inherit',
    proxy: '',
  };
}

function draftFromOverride(override: PolicyOverride): SourceDraft {
  const d = emptyDraft();
  if (typeof override.userAgent === 'string') d.userAgent = override.userAgent;
  if (typeof override.defaultRps === 'number') d.defaultRps = String(override.defaultRps);
  if (typeof override.requestTimeoutMs === 'number') d.requestTimeoutMs = String(override.requestTimeoutMs);
  if (typeof override.cacheTtlMs === 'number') d.cacheTtlMs = String(override.cacheTtlMs);
  if (typeof override.maxRetries === 'number') d.maxRetries = String(override.maxRetries);
  if (Object.prototype.hasOwnProperty.call(override, 'proxy')) {
    const proxy = override.proxy ?? '';
    if (proxy === '') {
      d.proxyMode = 'direct';
    } else {
      d.proxyMode = 'custom';
      d.proxy = proxy;
    }
  }
  return d;
}

function proxyLabel(proxy: string): string {
  return proxy ? `代理 ${proxy}` : '直连';
}

function formatMs(ms: number): string {
  if (ms === 0) return '关闭';
  if (ms % 60000 === 0) return `${ms / 60000} 分钟`;
  if (ms % 1000 === 0) return `${ms / 1000} 秒`;
  return `${ms} 毫秒`;
}

function hasOverride(s: SourceStatus): boolean {
  return Boolean(s.policy && Object.keys(s.policy.override ?? {}).length > 0);
}

function overrideSummary(s: SourceStatus): string {
  const override = s.policy?.override ?? {};
  const parts: string[] = [];
  if (typeof override.userAgent === 'string' && override.userAgent) parts.push('自定义 UA');
  if (typeof override.defaultRps === 'number') parts.push(`限速 ${override.defaultRps} 次/秒`);
  if (typeof override.requestTimeoutMs === 'number') parts.push(`单次超时 ${formatMs(override.requestTimeoutMs)}`);
  if (typeof override.cacheTtlMs === 'number') parts.push(`缓存 ${formatMs(override.cacheTtlMs)}`);
  if (typeof override.maxRetries === 'number') parts.push(`重试 ${override.maxRetries} 次`);
  if (Object.prototype.hasOwnProperty.call(override, 'proxy')) {
    const proxy = override.proxy ?? '';
    parts.push(proxy === '' ? '显式直连（不走默认代理）' : `代理 ${proxy}`);
  }
  return parts.join(' · ');
}

function inheritedSummary(s: SourceStatus): string {
  const parts: string[] = ['未单独设置，按默认策略执行'];
  const m = s.policy?.manifest;
  if (typeof m?.rps === 'number') parts.push(`书源声明限速 ${m.rps} 次/秒（优先于默认限速）`);
  if (typeof m?.timeoutMs === 'number') parts.push(`书源整体超时 ${formatMs(m.timeoutMs)}`);
  if (m?.proxy === 'direct') parts.push('书源声明直连');
  return parts.join(' · ');
}

function rpsPlaceholder(s: SourceStatus): string {
  const manifestRps = s.policy?.manifest?.rps;
  if (typeof manifestRps === 'number') return `继承书源：${manifestRps} 次/秒`;
  return form.value ? `继承默认：${form.value.defaultRps} 次/秒` : '留空继承默认策略';
}

function rpsInheritHint(s: SourceStatus): string {
  const manifestRps = s.policy?.manifest?.rps;
  if (typeof manifestRps === 'number') return `留空时优先使用书源声明的 ${manifestRps} 次/秒`;
  return form.value ? `留空时使用默认限速 ${form.value.defaultRps} 次/秒` : '留空时使用默认策略限速';
}

async function loadSources(opts: { openQuery?: boolean } = {}) {
  sourcesLoading.value = true;
  sourcesError.value = '';
  try {
    const data = await api<{ sources: SourceStatus[] }>('/api/sources');
    sources.value = data.sources;
    if (opts.openQuery && !editingId.value) {
      const querySource = typeof route.query.source === 'string' ? route.query.source.trim() : '';
      if (querySource) {
        const target = sources.value.find((s) => s.id === querySource);
        if (target) openEditor(target);
      }
    }
  } catch (err) {
    sourcesError.value = errorMessage(err);
  } finally {
    sourcesLoading.value = false;
  }
}

async function load() {
  loading.value = true;
  error.value = '';
  savedMsg.value = '';
  try {
    const data = await api<{ policy: Policy }>('/api/policy');
    form.value = { ...data.policy };
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
  await loadSources({ openQuery: true });
}

async function reloadAll() {
  editingId.value = null;
  draft.value = null;
  sourceNotice.value = null;
  await load();
}

async function save() {
  if (!form.value) return;
  saving.value = true;
  error.value = '';
  savedMsg.value = '';
  try {
    const data = await api<{ policy: Policy }>('/api/policy', {
      method: 'PUT',
      body: {
        userAgent: form.value.userAgent,
        defaultRps: Number(form.value.defaultRps),
        requestTimeoutMs: Number(form.value.requestTimeoutMs),
        cacheTtlMs: Number(form.value.cacheTtlMs),
        maxRetries: Number(form.value.maxRetries),
        proxy: form.value.proxy,
      },
    });
    form.value = { ...data.policy };
    savedMsg.value = '默认策略已保存：未单独设置（或对应字段留空继承）的书源立即按新默认策略生效。';
    await loadSources();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    saving.value = false;
  }
}

function openEditor(s: SourceStatus) {
  sourceNotice.value = null;
  if (editingId.value === s.id) {
    closeEditor();
    return;
  }
  editingId.value = s.id;
  draft.value = draftFromOverride(s.policy?.override ?? {});
}

function closeEditor() {
  editingId.value = null;
  draft.value = null;
}

function buildDraftOverride(d: SourceDraft): PolicyOverride {
  const out: PolicyOverride = {};
  const ua = d.userAgent.trim();
  if (ua) out.userAgent = ua.slice(0, 200);

  const textOf = (value: unknown): string => String(value ?? '').trim();

  const rpsText = textOf(d.defaultRps);
  if (rpsText !== '') {
    const value = Number(rpsText);
    if (!Number.isFinite(value) || value <= 0 || value > 20) {
      throw new Error('书源限速需为大于 0 且不超过 20 的数字');
    }
    out.defaultRps = value;
  }

  const timeoutText = textOf(d.requestTimeoutMs);
  if (timeoutText !== '') {
    const value = Number(timeoutText);
    if (!Number.isFinite(value) || value < 2000 || value > 120000) {
      throw new Error('书源请求超时需为 2000–120000 毫秒之间的数字');
    }
    out.requestTimeoutMs = Math.floor(value);
  }

  const cacheText = textOf(d.cacheTtlMs);
  if (cacheText !== '') {
    const value = Number(cacheText);
    if (!Number.isFinite(value) || value < 0 || value > 86400000) {
      throw new Error('书源缓存时间需为 0–86400000 毫秒之间的数字');
    }
    out.cacheTtlMs = Math.floor(value);
  }

  const retriesText = textOf(d.maxRetries);
  if (retriesText !== '') {
    const value = Number(retriesText);
    if (!Number.isInteger(value) || value < 0 || value > 5) {
      throw new Error('书源最大重试次数需为 0–5 的整数');
    }
    out.maxRetries = value;
  }

  if (d.proxyMode === 'direct') {
    out.proxy = '';
  } else if (d.proxyMode === 'custom') {
    const proxy = textOf(d.proxy);
    if (!proxy) throw new Error('请填写代理地址，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080');
    if (!/^(https?|socks5h?):\/\/[^\s]+$/i.test(proxy)) {
      throw new Error('代理格式应类似 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080');
    }
    out.proxy = proxy;
  }

  return out;
}

async function saveSourcePolicy(s: SourceStatus) {
  if (!draft.value) return;
  sourceNotice.value = null;
  let payload: PolicyOverride;
  try {
    payload = buildDraftOverride(draft.value);
  } catch (err) {
    sourceNotice.value = { id: s.id, kind: 'err', text: errorMessage(err) };
    return;
  }
  const hasFields = Object.keys(payload).length > 0;
  sourceBusy.value = s.id;
  try {
    const data = await api<{ source: SourceStatus }>(`/api/sources/${encodeURIComponent(s.id)}/policy`, {
      method: 'PUT',
      body: { policy: hasFields ? payload : null },
    });
    const idx = sources.value.findIndex((item) => item.id === s.id);
    if (idx >= 0) sources.value[idx] = data.source;
    closeEditor();
    sourceNotice.value = {
      id: s.id,
      kind: 'ok',
      text: hasFields ? '书源策略已保存，该书源的新请求立即生效。' : '未填写任何覆盖项，已恢复使用默认策略。',
    };
  } catch (err) {
    sourceNotice.value = { id: s.id, kind: 'err', text: errorMessage(err) };
  } finally {
    sourceBusy.value = null;
  }
}

async function resetSourcePolicy(s: SourceStatus) {
  sourceNotice.value = null;
  sourceBusy.value = s.id;
  try {
    const data = await api<{ source: SourceStatus }>(`/api/sources/${encodeURIComponent(s.id)}/policy`, {
      method: 'PUT',
      body: { policy: null },
    });
    const idx = sources.value.findIndex((item) => item.id === s.id);
    if (idx >= 0) sources.value[idx] = data.source;
    if (editingId.value === s.id) closeEditor();
    sourceNotice.value = { id: s.id, kind: 'ok', text: '已恢复使用默认策略。' };
  } catch (err) {
    sourceNotice.value = { id: s.id, kind: 'err', text: errorMessage(err) };
  } finally {
    sourceBusy.value = null;
  }
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>请求策略</h1>
        <div class="sub">
          默认策略作为所有书源的兜底；可在这里为单个书源分配独立策略（例如单独设置代理、UA、限速、超时等）。书源未单独设置或字段留空时按默认策略与书源自身配置执行。
        </div>
      </div>
      <button class="btn" :disabled="loading" @click="reloadAll">重新读取</button>
    </div>

    <div v-if="error" class="error-box banner">{{ error }}</div>
    <div v-if="savedMsg" class="ok-box banner">{{ savedMsg }}</div>

    <div v-if="loading && !form" class="card loading-card">
      <span class="spin"></span> 正在加载策略…
    </div>

    <form v-else-if="form" class="card policy-form" @submit.prevent="save">
      <div>
        <h2 class="section-title">默认策略</h2>
        <div class="hint">未单独设置的书源使用以下配置；书源仍会遵循自身声明的限速、返回格式与直连要求，若有冲突则书源自身配置优先（书源策略明确覆盖的字段除外）。</div>
      </div>

      <div class="field">
        <label class="label" for="p-ua">默认 User-Agent</label>
        <input id="p-ua" v-model="form.userAgent" class="input" maxlength="200" placeholder="浏览器 User-Agent" />
        <span class="hint">长度 1–200 字符；为某个书源单独设置 UA 后，该书源使用自己的 UA。</span>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="label" for="p-rps">默认每主机限速（请求/秒）</label>
          <input id="p-rps" v-model.number="form.defaultRps" class="input" type="number" min="0.1" max="20" step="any" />
          <span class="hint">既未单独设置书源限速、书源也未声明 rateLimit 时使用该值；实际请求会附加随机抖动并串行排队，范围 0.1–20。</span>
        </div>

        <div class="field">
          <label class="label" for="p-retries">默认最大重试次数</label>
          <input id="p-retries" v-model.number="form.maxRetries" class="input" type="number" min="0" max="5" step="1" />
          <span class="hint">仅对网络错误与 408/500/502/503/504 退避重试；超时、登录、风控不重试，范围 0–5。</span>
        </div>

        <div class="field">
          <label class="label" for="p-timeout">默认请求超时（毫秒）</label>
          <input id="p-timeout" v-model.number="form.requestTimeoutMs" class="input" type="number" min="2000" max="120000" step="1" />
          <span class="hint">普通页面/接口请求超时，范围 2000–120000 毫秒；下载任务单独使用更长的超时。</span>
        </div>

        <div class="field">
          <label class="label" for="p-cache">默认响应缓存时间（毫秒）</label>
          <input id="p-cache" v-model.number="form.cacheTtlMs" class="input" type="number" min="0" max="86400000" step="1" />
          <span class="hint">同一请求在该时间内复用缓存（最多 24 小时）；填 0 关闭缓存。</span>
        </div>
      </div>

      <div class="field">
        <label class="label" for="p-proxy">默认网络代理（可选）</label>
        <input id="p-proxy" v-model="form.proxy" class="input" placeholder="例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080，留空直连" />
        <span class="hint">支持 http://、https://、socks5://、socks5h://；留空表示直连。单独为书源设置了代理后，该书源请求（含下载与浏览器）使用书源自己的代理设置。</span>
      </div>

      <div class="info-box small">
        安全说明：所有请求默认禁止访问内网/回环地址，防止 SSRF；重定向逐跳校验，跨域跳转会剥离 Cookie 与 Authorization 等凭据；
        识别到验证码、登录页或限流（429/403/503 等）时自动进入冷却并提示，不会自动破解验证码或绕过风控。
      </div>

      <div class="row">
        <button class="btn btn-primary" type="submit" :disabled="saving">{{ saving ? '保存中…' : '保存默认策略' }}</button>
        <button class="btn" type="button" :disabled="saving" @click="reloadAll">放弃修改</button>
      </div>
    </form>

    <section class="card source-policy-section">
      <div class="row-between section-head">
        <div>
          <h2 class="section-title">书源策略分配</h2>
          <div class="hint">逐书源设置覆盖项；留空的字段继承默认策略，全部留空并保存会恢复为默认策略。修改后该书源的新请求立即生效。</div>
        </div>
        <button class="btn btn-sm" :disabled="sourcesLoading" @click="loadSources()">{{ sourcesLoading ? '刷新中…' : '刷新书源' }}</button>
      </div>

      <div v-if="sourcesError" class="error-box small">{{ sourcesError }}</div>
      <div v-if="sourcesLoading && sources.length === 0" class="source-empty small muted">
        <span class="spin"></span> 正在加载书源…
      </div>
      <div v-else-if="!sources.length" class="source-empty small muted">暂无书源。</div>
      <div v-else class="source-policy-list">
        <div
          v-for="s in sources"
          :key="s.id"
          class="source-policy-row"
          :class="{ editing: editingId === s.id, 'is-disabled': !s.enabled }"
        >
          <div class="row-between source-row-head">
            <div class="row source-title">
              <strong>{{ s.name }}</strong>
              <span class="mono muted">{{ s.id }}</span>
              <span class="badge badge-info">{{ SOURCE_TYPE_LABEL[s.type] || s.type }}</span>
              <span v-if="s.category === 'paper'" class="badge badge-purple">论文</span>
              <span v-if="s.custom" class="badge badge-purple">自定义</span>
              <span v-if="!s.enabled" class="badge badge-muted">已停用</span>
              <span class="badge" :class="hasOverride(s) ? 'badge-purple' : 'badge-ok'">
                {{ hasOverride(s) ? '书源独立策略' : '使用默认策略' }}
              </span>
            </div>
            <div class="row source-row-actions">
              <button class="btn btn-sm" :disabled="sourceBusy === s.id" @click="openEditor(s)">
                {{ editingId === s.id ? '收起' : hasOverride(s) ? '编辑策略' : '单独设置' }}
              </button>
              <button v-if="hasOverride(s)" class="btn btn-sm" :disabled="sourceBusy === s.id" @click="resetSourcePolicy(s)">
                {{ sourceBusy === s.id ? '处理中…' : '恢复默认' }}
              </button>
            </div>
          </div>

          <div class="small muted source-policy-summary">
            {{ hasOverride(s) ? overrideSummary(s) : inheritedSummary(s) }}
          </div>

          <div
            v-if="sourceNotice && sourceNotice.id === s.id"
            class="small"
            :class="sourceNotice.kind === 'ok' ? 'ok-box' : 'error-box'"
          >{{ sourceNotice.text }}</div>

          <form
            v-if="editingId === s.id && draft"
            class="source-policy-form"
            novalidate
            @submit.prevent="saveSourcePolicy(s)"
          >
            <div class="grid-2">
              <div class="field">
                <label class="label" :for="`sp-ua-${s.id}`">User-Agent</label>
                <input
                  :id="`sp-ua-${s.id}`"
                  v-model="draft.userAgent"
                  class="input"
                  maxlength="200"
                  :placeholder="uaPlaceholder"
                />
                <span class="hint">留空继承默认 UA；填写则覆盖该书源的 User-Agent。</span>
              </div>

              <div class="field">
                <label class="label" :for="`sp-rps-${s.id}`">限速（请求/秒）</label>
                <input
                  :id="`sp-rps-${s.id}`"
                  v-model="draft.defaultRps"
                  class="input"
                  type="number"
                  min="0.1"
                  max="20"
                  step="any"
                  :placeholder="rpsPlaceholder(s)"
                />
                <span class="hint">{{ rpsInheritHint(s) }}；填写 0.1–20 则覆盖书源自身限速。</span>
              </div>

              <div class="field">
                <label class="label" :for="`sp-timeout-${s.id}`">单次请求超时（毫秒）</label>
                <input
                  :id="`sp-timeout-${s.id}`"
                  v-model="draft.requestTimeoutMs"
                  class="input"
                  type="number"
                  min="2000"
                  max="120000"
                  step="1"
                  :placeholder="timeoutPlaceholder"
                />
                <span class="hint">留空继承默认超时；覆盖后该书源单次 HTTP 请求与整体检索/插件执行超时都会相应放宽。</span>
              </div>

              <div class="field">
                <label class="label" :for="`sp-cache-${s.id}`">响应缓存时间（毫秒）</label>
                <input
                  :id="`sp-cache-${s.id}`"
                  v-model="draft.cacheTtlMs"
                  class="input"
                  type="number"
                  min="0"
                  max="86400000"
                  step="1"
                  :placeholder="cachePlaceholder"
                />
                <span class="hint">留空继承默认缓存时间；填 0 关闭该书源缓存（含在线阅读渲染缓存）。</span>
              </div>

              <div class="field">
                <label class="label" :for="`sp-retries-${s.id}`">最大重试次数</label>
                <input
                  :id="`sp-retries-${s.id}`"
                  v-model="draft.maxRetries"
                  class="input"
                  type="number"
                  min="0"
                  max="5"
                  step="1"
                  :placeholder="retriesPlaceholder"
                />
                <span class="hint">留空继承默认；仅对网络错误与 408/500/502/503/504 退避重试，范围 0–5。</span>
              </div>

              <div class="field">
                <label class="label" :for="`sp-proxy-${s.id}`">网络代理</label>
                <select :id="`sp-proxy-${s.id}`" v-model="draft.proxyMode" class="select">
                  <option value="inherit">继承默认（{{ defaultProxyLabel }}）</option>
                  <option value="direct">显式直连（不使用代理）</option>
                  <option value="custom">自定义代理</option>
                </select>
                <input
                  v-if="draft.proxyMode === 'custom'"
                  v-model="draft.proxy"
                  class="input proxy-input"
                  placeholder="例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
                />
                <span class="hint">影响该书源的 HTTP 请求、下载、登录/阅读浏览器与在线阅读渲染；选择“显式直连”可覆盖默认代理，留空继承时按书源声明与默认代理执行。</span>
              </div>
            </div>

            <div class="row source-form-actions">
              <button class="btn btn-primary btn-sm" type="submit" :disabled="sourceBusy === s.id">
                {{ sourceBusy === s.id ? '保存中…' : '保存书源策略' }}
              </button>
              <button class="btn btn-sm" type="button" :disabled="sourceBusy === s.id" @click="closeEditor">取消</button>
              <span class="hint">全部留空并保存等效于恢复默认策略；保存后立即生效。</span>
            </div>
          </form>
        </div>
      </div>
    </section>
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

.policy-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 860px;
}

.section-title {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 18px;
  margin: 0 0 4px;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 14px;
}

.source-policy-section {
  margin-top: 14px;
  max-width: 1060px;
}

.section-head {
  align-items: flex-start;
  gap: 12px;
}

.source-policy-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
}

.source-policy-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid var(--line-soft);
  border-radius: 9px;
  padding: 10px 12px;
  background: #fcfbf7;
}

.source-policy-row.editing {
  border-color: #b9d5cc;
  background: #fff;
  box-shadow: 0 0 0 2px rgba(31, 111, 92, 0.07);
}

.source-policy-row.is-disabled {
  background: #f8f6f1;
}

.source-policy-row.is-disabled .source-title strong {
  color: var(--ink-soft);
}

.source-row-head {
  align-items: center;
  gap: 8px;
}

.source-title {
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.source-title .mono {
  font-size: 11.5px;
}

.source-row-actions {
  gap: 6px;
  flex-shrink: 0;
}

.source-policy-summary {
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.source-policy-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  border-top: 1px dashed var(--line);
  margin-top: 6px;
  padding-top: 10px;
}

.proxy-input {
  margin-top: 4px;
}

.source-form-actions {
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.source-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 18px 4px;
}

@media (max-width: 720px) {
  .source-row-head {
    align-items: flex-start;
    flex-direction: column;
  }
}
</style>
