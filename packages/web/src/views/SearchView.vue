<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter, RouterLink } from 'vue-router';
import {
  api,
  errorMessage,
  LICENSE_LABEL,
  SOURCE_TYPE_LABEL,
  type Book,
  type DownloadOption,
  type LicenseCode,
  type SourceSearchStatus,
  type SourceStatus,
} from '../api';

interface SourceChip {
  sourceId: string;
  name: string;
  type: SourceSearchStatus['type'];
  experimental?: boolean;
  status: SourceSearchStatus['status'] | 'pending';
  count: number;
  elapsedMs?: number;
  message?: string;
}

type SearchStreamEvent =
  | {
      type: 'start';
      keyword: string;
      page: number;
      sources: Array<{ sourceId: string; name: string; type: SourceSearchStatus['type']; experimental?: boolean }>;
    }
  | { type: 'source'; status: SourceSearchStatus; books: Book[] }
  | { type: 'done' };

const route = useRoute();
const router = useRouter();

const keywordInput = ref('');
const keyword = ref('');
const page = ref(1);
const loading = ref(false);
const error = ref('');
const hasSearch = ref(false);
const finished = ref(false);
const books = ref<Book[]>([]);
const sourceChips = ref<SourceChip[]>([]);
const sourceMap = ref<Record<string, SourceStatus>>({});
const failedCovers = ref<Record<string, boolean>>({});
const busyDownload = ref('');
const downloadFeedback = ref<Record<string, string>>({});
const portalFeedback = ref<Record<string, string>>({});
const portalError = ref<Record<string, string>>({});
const busyPortal = ref('');
let controller: AbortController | null = null;

const STATUS_LABEL: Record<SourceSearchStatus['status'], string> = {
  ok: '正常',
  empty: '无结果',
  skipped: '需官网',
  'login-required': '需登录',
  timeout: '超时',
  cooldown: '冷却中',
  error: '失败',
};

function statusLabel(status: SourceChip['status']): string {
  return status === 'pending' ? '检索中' : STATUS_LABEL[status];
}

function statusClass(status: SourceChip['status']): string {
  switch (status) {
    case 'ok':
      return 'badge-ok';
    case 'empty':
      return 'badge-muted';
    case 'pending':
      return 'badge-pending';
    case 'skipped':
      return 'badge-muted';
    case 'login-required':
      return 'badge-warn';
    case 'timeout':
      return 'badge-warn';
    case 'cooldown':
      return 'badge-purple';
    default:
      return 'badge-err';
  }
}

function chipText(s: SourceChip): string {
  if (s.status === 'pending') return '检索中…';
  if (s.status === 'ok') return `${s.count} 条`;
  if (s.status === 'skipped') return s.message?.includes('禁用') ? '已停用' : '需官网';
  return STATUS_LABEL[s.status];
}

function chipTitle(s: SourceChip): string {
  if (s.status === 'pending') return `${s.name}：正在检索`;
  return `${s.name}：${STATUS_LABEL[s.status]}${s.message ? ' · ' + s.message : ''}（${s.elapsedMs ?? 0} ms）`;
}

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

function sourceName(sourceId: string): string {
  return sourceMap.value[sourceId]?.name || sourceId;
}

function canBrowserLogin(sourceId: string): boolean {
  return Boolean(sourceMap.value[sourceId]?.canBrowserLogin);
}

function isPortalBook(book: Book): boolean {
  return Boolean(book.portal || book.onlineReadUrl);
}

const notableSources = computed(() =>
  sourceChips.value.filter((s) => s.status !== 'pending' && s.status !== 'ok' && s.status !== 'empty'),
);
const pendingCount = computed(() => sourceChips.value.filter((s) => s.status === 'pending').length);

async function loadSources() {
  try {
    const data = await api<{ sources: SourceStatus[] }>('/api/sources');
    const map: Record<string, SourceStatus> = {};
    for (const s of data.sources) map[s.id] = s;
    sourceMap.value = map;
  } catch {
    // 书源状态加载失败不影响搜索展示
  }
}

async function runSearch(q: string, p: number) {
  if (controller) controller.abort();
  const ctrl = new AbortController();
  controller = ctrl;
  loading.value = true;
  error.value = '';
  hasSearch.value = true;
  finished.value = false;
  books.value = [];
  sourceChips.value = [];
  failedCovers.value = {};
  downloadFeedback.value = {};
  portalFeedback.value = {};
  portalError.value = {};

  const applyEvent = (evt: SearchStreamEvent) => {
    if (controller !== ctrl) return;
    if (evt.type === 'start') {
      sourceChips.value = evt.sources.map((s) => ({ ...s, status: 'pending' as const, count: 0 }));
      return;
    }
    if (evt.type === 'source') {
      const next = sourceChips.value.slice();
      const idx = next.findIndex((s) => s.sourceId === evt.status.sourceId);
      const chip: SourceChip = { ...evt.status, experimental: evt.status.experimental ?? next[idx]?.experimental };
      if (idx >= 0) next[idx] = chip;
      else next.push(chip);
      sourceChips.value = next;
      if (evt.books.length > 0) books.value = [...books.value, ...evt.books];
      return;
    }
    finished.value = true;
  };

  try {
    const res = await fetch(`/api/search/stream?q=${encodeURIComponent(q)}&page=${p}`, {
      signal: ctrl.signal,
      headers: { Accept: 'application/x-ndjson' },
    });
    if (!res.ok) {
      let message = `请求失败（HTTP ${res.status}）`;
      try {
        const payload = (await res.json()) as { error?: { message?: string } };
        if (payload?.error?.message) message = payload.error.message;
      } catch {
        // 非 JSON 错误响应时沿用默认提示
      }
      throw new Error(message);
    }
    if (!res.body) throw new Error('当前环境不支持流式搜索响应');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let gotDone = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (controller !== ctrl) {
        await reader.cancel().catch(() => {});
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0 && controller === ctrl) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          const evt = JSON.parse(line) as SearchStreamEvent;
          if (evt.type === 'done') gotDone = true;
          applyEvent(evt);
        }
        nl = buffer.indexOf('\n');
      }
    }
    if (controller === ctrl) {
      buffer += decoder.decode();
      const rest = buffer.trim();
      if (rest) {
        const evt = JSON.parse(rest) as SearchStreamEvent;
        if (evt.type === 'done') gotDone = true;
        applyEvent(evt);
      }
      if (!gotDone) finished.value = true;
    }
  } catch (err) {
    if (controller === ctrl && (err as Error).name !== 'AbortError') {
      error.value = errorMessage(err);
    }
  } finally {
    if (controller === ctrl) {
      loading.value = false;
      if (error.value) {
        sourceChips.value = sourceChips.value.map((s) => (s.status === 'pending' ? { ...s, status: 'error', message: '请求中断，未返回结果' } : s));
      }
    }
  }
}

function submit() {
  const q = keywordInput.value.trim();
  if (!q) return;
  router.push({ path: '/', query: q === keyword.value && page.value === 1 ? { q, _t: String(Date.now()) } : { q } });
  if (q === keyword.value && page.value === 1) {
    void runSearch(q, 1);
  }
}

function goPage(n: number) {
  if (n < 1) return;
  router.push({ path: '/', query: { q: keyword.value, page: String(n) } });
}

async function downloadBook(book: Book, opt: DownloadOption) {
  const key = `${book.id}|${opt.format}`;
  busyDownload.value = key;
  downloadFeedback.value = { ...downloadFeedback.value, [book.id]: '' };
  try {
    const data = await api<{ download: { id: string; title: string } }>('/api/downloads', {
      method: 'POST',
      body: { bookId: book.id, format: opt.format },
    });
    downloadFeedback.value = {
      ...downloadFeedback.value,
      [book.id]: `已加入下载队列（${opt.format.toUpperCase()}，任务 ${data.download.id}）`,
    };
  } catch (err) {
    downloadFeedback.value = { ...downloadFeedback.value, [book.id]: `下载失败：${errorMessage(err)}` };
  } finally {
    busyDownload.value = '';
  }
}

async function openPortal(book: Book) {
  const key = `portal|${book.id}`;
  busyPortal.value = key;
  portalError.value = { ...portalError.value, [book.id]: '' };
  const url = book.onlineReadUrl || book.links[0]?.url || '';
  try {
    const data = await api<{ opened: boolean; message?: string }>(`/api/sources/${encodeURIComponent(book.sourceId)}/open-reader`, {
      method: 'POST',
      body: { url },
    });
    portalFeedback.value = {
      ...portalFeedback.value,
      [book.id]: data.message || '已打开官方阅读窗口，请在浏览器窗口中查看（如未登录请先登录）。',
    };
  } catch (err) {
    portalError.value = { ...portalError.value, [book.id]: `打开失败：${errorMessage(err)}` };
  } finally {
    busyPortal.value = '';
  }
}

async function openLogin(book: Book) {
  const key = `login|${book.id}`;
  busyPortal.value = key;
  portalError.value = { ...portalError.value, [book.id]: '' };
  try {
    const data = await api<{ opened: boolean; message?: string }>(`/api/sources/${encodeURIComponent(book.sourceId)}/login`, {
      method: 'POST',
    });
    portalFeedback.value = {
      ...portalFeedback.value,
      [book.id]: data.message || '已打开登录窗口，请在本机浏览器中自行完成登录。',
    };
  } catch (err) {
    portalError.value = { ...portalError.value, [book.id]: `打开登录窗口失败：${errorMessage(err)}` };
  } finally {
    busyPortal.value = '';
  }
}

watch(
  () => [route.query.q, route.query.page],
  async () => {
    const q = typeof route.query.q === 'string' ? route.query.q.trim() : '';
    const p = Math.max(1, Math.min(20, Number.parseInt(String(route.query.page ?? '1'), 10) || 1));
    keyword.value = q;
    keywordInput.value = q;
    page.value = p;
    if (q) {
      await runSearch(q, p);
    } else {
      if (controller) {
        controller.abort();
        controller = null;
      }
      hasSearch.value = false;
      finished.value = false;
      books.value = [];
      sourceChips.value = [];
      error.value = '';
      loading.value = false;
    }
  },
  { immediate: true },
);

onMounted(() => {
  void loadSources();
});

onBeforeUnmount(() => {
  if (controller) controller.abort();
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>搜索图书</h1>
        <div class="sub">
          聚合公版、开放获取与国内官网/图书馆入口。带有下载选项的图书可直接下载；其余来源提供官网阅读或登录入口。
        </div>
      </div>
    </div>

    <form class="search-bar card" @submit.prevent="submit">
      <input
        v-model="keywordInput"
        class="input"
        type="search"
        placeholder="输入书名、作者或关键词，例如：Alice / 鲁迅 / 社会学"
        aria-label="搜索关键词"
      />
      <button class="btn btn-primary" type="submit" :disabled="!keywordInput.trim()">
        {{ loading ? '搜索中…' : '搜索' }}
      </button>
    </form>

    <template v-if="hasSearch">
      <div v-if="sourceChips.length" class="source-strip">
        <span class="muted small">
          各书源状态{{ loading ? `（已完成 ${sourceChips.length - pendingCount}/${sourceChips.length}）` : '' }}：
        </span>
        <span
          v-for="s in sourceChips"
          :key="s.sourceId"
          class="badge"
          :class="statusClass(s.status)"
          :title="chipTitle(s)"
        >
          {{ s.name }} · {{ chipText(s) }}
        </span>
      </div>

      <div v-if="notableSources.length" class="source-notes">
        <div v-for="s in notableSources" :key="s.sourceId" class="small muted">
          <strong>{{ s.name }}</strong>（{{ statusLabel(s.status) }}）：{{ s.message || '无详细信息' }}
        </div>
      </div>

      <div v-if="error" class="error-box">{{ error }}</div>

      <div v-if="loading && books.length === 0 && !error" class="card loading-card">
        <span class="spin"></span>
        正在并行检索各书源，哪个先返回就先展示，无需等待全部完成…
      </div>

      <div v-if="loading && books.length > 0 && pendingCount > 0" class="stream-status small muted">
        <span class="spin"></span>
        仍有 {{ pendingCount }} 个书源检索中，返回后会继续追加到下方
      </div>

      <div v-if="finished && !error && books.length === 0" class="card empty">
        <h3>没有找到结果</h3>
        <p>可以尝试更换关键词，或检查「书源与登录」中各书源是否启用、是否处于冷却状态。</p>
      </div>

      <div v-if="books.length > 0" class="book-list">
        <article v-for="book in books" :key="book.id" class="card book-card">
          <div class="cover-wrap">
            <img
              v-if="book.cover && !failedCovers[book.id]"
              :src="book.cover"
              :alt="book.title"
              loading="lazy"
              @error="failedCovers = { ...failedCovers, [book.id]: true }"
            />
            <div v-else class="cover-placeholder">{{ book.title.slice(0, 1) }}</div>
          </div>

          <div class="book-body">
            <div class="book-title-row">
              <h3>{{ book.title }}</h3>
              <span class="badge badge-info">{{ sourceName(book.sourceId) }}</span>
              <span class="badge badge-muted">{{ SOURCE_TYPE_LABEL[sourceMap[book.sourceId]?.type] || book.sourceId }}</span>
              <span class="badge" :class="licenseClass(book.license)">{{ LICENSE_LABEL[book.license] || book.license }}</span>
              <span v-if="sourceMap[book.sourceId]?.experimental" class="badge badge-warn" title="该源为实验性接入，字段或搜索效果可能有偏差">实验性</span>
            </div>

            <div class="book-meta">
              <span v-if="book.authors?.length">{{ book.authors.join(' / ') }}</span>
              <span v-if="book.year">{{ book.year }}</span>
              <span v-if="book.language">{{ book.language }}</span>
            </div>

            <p v-if="book.description" class="book-desc" :title="book.description">{{ book.description }}</p>
            <p v-if="book.licenseNote" class="small muted">{{ book.licenseNote }}</p>

            <div class="book-actions">
              <template v-if="book.downloads.length">
                <button
                  v-for="opt in book.downloads"
                  :key="opt.format"
                  class="btn btn-primary btn-sm"
                  :disabled="busyDownload === `${book.id}|${opt.format}`"
                  @click="downloadBook(book, opt)"
                >
                  {{ busyDownload === `${book.id}|${opt.format}` ? '提交中…' : `下载 ${(opt.label || opt.format).toUpperCase()}` }}
                </button>
              </template>

              <button
                v-if="isPortalBook(book)"
                class="btn btn-sm"
                :class="{ 'btn-primary': !book.downloads.length }"
                :disabled="busyPortal === `portal|${book.id}`"
                @click="openPortal(book)"
              >
                {{ busyPortal === `portal|${book.id}` ? '打开中…' : '在线阅读（打开官网）' }}
              </button>
              <button
                v-if="canBrowserLogin(book.sourceId)"
                class="btn btn-sm"
                :disabled="busyPortal === `login|${book.id}`"
                @click="openLogin(book)"
              >
                {{ busyPortal === `login|${book.id}` ? '打开中…' : '打开官网登录' }}
              </button>

              <a v-for="link in book.links" :key="link.url" class="btn btn-sm" :href="link.url" target="_blank" rel="noopener noreferrer">
                {{ link.label }}
              </a>
            </div>

            <div v-if="downloadFeedback[book.id]" class="ok-box small">
              {{ downloadFeedback[book.id] }}
              <RouterLink to="/downloads" class="feedback-link">查看下载进度 →</RouterLink>
            </div>
            <div v-if="portalFeedback[book.id]" class="info-box small">{{ portalFeedback[book.id] }}</div>
            <div v-if="portalError[book.id]" class="error-box small">{{ portalError[book.id] }}</div>
          </div>
        </article>
      </div>

      <div v-if="books.length > 0 || page > 1" class="pager">
        <button class="btn" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">第 {{ page }} 页</span>
        <button class="btn" :disabled="page >= 20 || books.length === 0" @click="goPage(page + 1)">下一页</button>
      </div>
    </template>

    <div v-else class="card empty">
      <h3>开始搜索</h3>
      <p>输入关键词后将并行检索所有已启用的书源：带有下载选项的图书可直接下载；国内门户书源提供官网阅读与登录入口。</p>
      <p class="small" style="margin-top: 8px">
        下载文件大小上限约 512 MB；门户型书源需要系统 Edge/Chrome，首次检索会稍慢。
      </p>
    </div>
  </div>
</template>

<style scoped>
.search-bar {
  display: flex;
  gap: 10px;
  padding: 12px;
  margin-bottom: 12px;
}

.search-bar .input {
  flex: 1;
  min-width: 0;
  font-size: 15px;
  padding: 9px 12px;
}

.search-bar .btn {
  padding: 9px 22px;
  font-size: 15px;
}

.source-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}

.source-notes {
  background: #fbfaf6;
  border: 1px dashed var(--line);
  border-radius: 8px;
  padding: 8px 12px;
  margin-bottom: 12px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.loading-card {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--ink-soft);
  padding: 22px;
}

.stream-status {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}

.badge-pending {
  background: var(--bg-soft);
  color: var(--muted);
  border-color: var(--line);
}

.book-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 12px;
}

.book-card {
  display: flex;
  gap: 16px;
  align-items: flex-start;
}

.cover-wrap {
  flex: 0 0 92px;
  width: 92px;
  height: 132px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-soft);
  border: 1px solid var(--line-soft);
}

.cover-wrap img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.cover-placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: Georgia, 'Songti SC', serif;
  font-size: 34px;
  color: var(--accent-dark);
  background: linear-gradient(145deg, #e3efe9, #d3e4dc);
}

.book-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.book-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.book-title-row h3 {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 17px;
  margin-right: 4px;
  overflow-wrap: anywhere;
}

.book-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  color: var(--ink-soft);
  font-size: 13px;
}

.book-desc {
  color: var(--ink-soft);
  font-size: 13px;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.book-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}

.feedback-link {
  margin-left: 6px;
  font-weight: 600;
}

.pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 14px;
  margin-top: 18px;
}

@media (max-width: 640px) {
  .book-card {
    flex-direction: column;
  }
  .cover-wrap {
    width: 72px;
    height: 102px;
    flex-basis: 102px;
  }
}
</style>
