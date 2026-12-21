<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter, RouterLink } from 'vue-router';
import {
  api,
  errorMessage,
  formatBytes,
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
  category: 'book' | 'paper';
  experimental?: boolean;
  priority?: number;
  status: SourceSearchStatus['status'] | 'pending';
  count: number;
  elapsedMs?: number;
  message?: string;
  hasMore?: boolean;
}

interface CachedSearch {
  savedAt: number;
  books: Book[];
  sourceChips: SourceChip[];
  resultTab: 'book' | 'paper';
  tabManual: boolean;
  otherExpanded: boolean | null;
  finished: boolean;
}

type ResultRow =
  | { kind: 'book'; book: Book }
  | { kind: 'other-header'; count: number };

type SearchStreamEvent =
  | {
      type: 'start';
      keyword: string;
      page: number;
      sources: Array<{
        sourceId: string;
        name: string;
        type: SourceSearchStatus['type'];
        category: 'book' | 'paper';
        experimental?: boolean;
        priority?: number;
      }>;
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
const resultTab = ref<'book' | 'paper'>('book');
const tabManual = ref(false);
const otherExpanded = ref<boolean | null>(null);
const sourceMap = ref<Record<string, SourceStatus>>({});
const failedCovers = ref<Record<string, boolean>>({});
const busyDownload = ref('');
const downloadFeedback = ref<Record<string, string>>({});
const busySave = ref('');
const saveFeedback = ref<Record<string, string>>({});
const saveError = ref<Record<string, string>>({});
const savedLibraryIds = ref<Record<string, string>>({});
const portalFeedback = ref<Record<string, string>>({});
const portalError = ref<Record<string, string>>({});
const busyPortal = ref('');
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 30;
const searchCache = new Map<string, CachedSearch>();
let forceNextSearch = false;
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

function skippedLabel(message?: string): string {
  if (message?.includes('禁用')) return '已停用';
  if (message?.includes('浏览器')) return '缺浏览器';
  return '需官网';
}

function statusLabel(status: SourceChip['status'], message?: string): string {
  if (status === 'pending') return '检索中';
  if (status === 'skipped') return skippedLabel(message);
  return STATUS_LABEL[status];
}

function statusClass(status: SourceChip['status'], message?: string): string {
  switch (status) {
    case 'ok':
      return 'badge-ok';
    case 'empty':
      return 'badge-muted';
    case 'pending':
      return 'badge-pending';
    case 'skipped':
      return message?.includes('浏览器') ? 'badge-warn' : 'badge-muted';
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
  if (s.status === 'skipped') return skippedLabel(s.message);
  return STATUS_LABEL[s.status];
}

function chipTitle(s: SourceChip): string {
  if (s.status === 'pending') return `${s.name}：正在检索`;
  return `${s.name}：${statusLabel(s.status, s.message)}${s.message ? ' · ' + s.message : ''}（${s.elapsedMs ?? 0} ms）`;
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

function readUrl(book: Book): string {
  if (book.onlineReadUrl) return book.onlineReadUrl;
  return book.portal ? '' : book.links[0]?.url || '';
}

function sourceCategory(sourceId: string): 'book' | 'paper' {
  const chip = sourceChips.value.find((c) => c.sourceId === sourceId);
  if (chip?.category) return chip.category;
  return sourceMap.value[sourceId]?.category === 'paper' ? 'paper' : 'book';
}

function sourcePriority(sourceId: string): number {
  const chip = sourceChips.value.find((c) => c.sourceId === sourceId);
  if (chip && typeof chip.priority === 'number') return chip.priority;
  const priority = sourceMap.value[sourceId]?.searchPriority;
  return typeof priority === 'number' && Number.isFinite(priority) ? priority : 0;
}

const bookResults = computed(() => books.value.filter((b) => sourceCategory(b.sourceId) !== 'paper'));
const paperResults = computed(() => books.value.filter((b) => sourceCategory(b.sourceId) === 'paper'));
const primaryBookResults = computed(() => bookResults.value.filter((b) => sourcePriority(b.sourceId) >= 0));
const secondaryBookResults = computed(() => bookResults.value.filter((b) => sourcePriority(b.sourceId) < 0));
const visibleCount = computed(() =>
  resultTab.value === 'paper' ? paperResults.value.length : bookResults.value.length,
);
const showOther = computed(() => otherExpanded.value ?? primaryBookResults.value.length === 0);
const displayedRows = computed<ResultRow[]>(() => {
  if (resultTab.value === 'paper') return paperResults.value.map((book) => ({ kind: 'book', book }));
  const rows: ResultRow[] = primaryBookResults.value.map((book) => ({ kind: 'book', book }));
  if (secondaryBookResults.value.length > 0) {
    rows.push({ kind: 'other-header', count: secondaryBookResults.value.length });
    if (showOther.value) {
      for (const book of secondaryBookResults.value) rows.push({ kind: 'book', book });
    }
  }
  return rows;
});

function toggleOther() {
  otherExpanded.value = !showOther.value;
}

function selectTab(tab: 'book' | 'paper') {
  resultTab.value = tab;
  tabManual.value = true;
}

const disabledChips = computed(() =>
  sourceChips.value.filter((s) => s.status === 'skipped' && s.message === '已禁用'),
);
const visibleChips = computed(() =>
  sourceChips.value.filter((s) => !(s.status === 'skipped' && s.message === '已禁用')),
);
const notableSources = computed(() =>
  visibleChips.value.filter((s) => s.status !== 'pending' && s.status !== 'ok' && s.status !== 'empty'),
);
const pendingCount = computed(() => visibleChips.value.filter((s) => s.status === 'pending').length);
const hasMoreResults = computed(() => sourceChips.value.some((s) => s.status === 'ok' && s.hasMore));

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

function searchCacheKey(q: string, p: number): string {
  return `${q}\u0000${p}`;
}

function resetTransientSearchState(): void {
  failedCovers.value = {};
  downloadFeedback.value = {};
  saveFeedback.value = {};
  saveError.value = {};
  savedLibraryIds.value = {};
  portalFeedback.value = {};
  portalError.value = {};
}

function saveSearchCache(q: string, p: number): void {
  const key = searchCacheKey(q, p);
  searchCache.delete(key);
  searchCache.set(key, {
    savedAt: Date.now(),
    books: books.value.slice(),
    sourceChips: sourceChips.value.map((s) => ({ ...s })),
    resultTab: resultTab.value,
    tabManual: tabManual.value,
    otherExpanded: otherExpanded.value,
    finished: finished.value,
  });
  while (searchCache.size > SEARCH_CACHE_MAX_ENTRIES) {
    const oldest = searchCache.keys().next().value;
    if (oldest === undefined) break;
    searchCache.delete(oldest);
  }
}

function restoreSearchCache(q: string, p: number): boolean {
  const key = searchCacheKey(q, p);
  const cached = searchCache.get(key);
  if (!cached) return false;
  if (Date.now() - cached.savedAt > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return false;
  }
  if (controller) {
    controller.abort();
    controller = null;
  }
  loading.value = false;
  error.value = '';
  hasSearch.value = true;
  finished.value = cached.finished;
  books.value = cached.books.slice();
  sourceChips.value = cached.sourceChips.map((s) => ({ ...s }));
  resultTab.value = cached.resultTab;
  tabManual.value = cached.tabManual;
  otherExpanded.value = cached.otherExpanded;
  resetTransientSearchState();
  return true;
}

async function runSearch(q: string, p: number, force = false) {
  if (!force && restoreSearchCache(q, p)) return;
  if (controller) controller.abort();
  const ctrl = new AbortController();
  controller = ctrl;
  loading.value = true;
  error.value = '';
  hasSearch.value = true;
  finished.value = false;
  books.value = [];
  sourceChips.value = [];
  resultTab.value = 'book';
  tabManual.value = false;
  otherExpanded.value = null;
  resetTransientSearchState();

  const applyEvent = (evt: SearchStreamEvent) => {
    if (controller !== ctrl) return;
    if (evt.type === 'start') {
      sourceChips.value = evt.sources.map((s) => ({
        ...s,
        priority: typeof s.priority === 'number' ? s.priority : 0,
        status: 'pending' as const,
        count: 0,
      }));
      return;
    }
    if (evt.type === 'source') {
      const next = sourceChips.value.slice();
      const idx = next.findIndex((s) => s.sourceId === evt.status.sourceId);
      const chip: SourceChip = {
        ...evt.status,
        priority: evt.status.priority ?? next[idx]?.priority ?? 0,
        experimental: evt.status.experimental ?? next[idx]?.experimental,
      };
      if (idx >= 0) next[idx] = chip;
      else next.push(chip);
      sourceChips.value = next;
      if (evt.books.length > 0) {
        const incoming = evt.books.map((b) => (b.sourceId ? b : { ...b, sourceId: evt.status.sourceId }));
        books.value = [...books.value, ...incoming];
        if (!tabManual.value) {
          const hasBooks = books.value.some((b) => sourceCategory(b.sourceId) !== 'paper');
          resultTab.value = hasBooks ? 'book' : 'paper';
        }
      }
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
      } else if (finished.value) {
        saveSearchCache(q, p);
      }
    }
  }
}

function submit() {
  const q = keywordInput.value.trim();
  if (!q) return;
  if (q === keyword.value && page.value === 1) {
    router.push({ path: '/', query: { q, _t: String(Date.now()) } });
    void runSearch(q, 1, true);
    return;
  }
  forceNextSearch = true;
  router.push({
    path: '/',
    query: q === keyword.value ? { q, _t: String(Date.now()) } : { q },
  });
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

async function saveReadable(book: Book) {
  const url = readUrl(book);
  if (!url) return;
  busySave.value = book.id;
  saveFeedback.value = { ...saveFeedback.value, [book.id]: '' };
  saveError.value = { ...saveError.value, [book.id]: '' };
  try {
    const data = await api<{
      download: { id: string; format: string; bytes: number };
      libraryItem: { id: string; format: string };
    }>(`/api/sources/${encodeURIComponent(book.sourceId)}/online-read/download`, {
      method: 'POST',
      body: { url, bookId: book.id, title: book.title, authors: book.authors },
    });
    savedLibraryIds.value = { ...savedLibraryIds.value, [book.id]: data.libraryItem.id };
    saveFeedback.value = {
      ...saveFeedback.value,
      [book.id]: `已保存到图书馆（${data.libraryItem.format.toUpperCase()}，${formatBytes(data.download.bytes)}）`,
    };
  } catch (err) {
    saveError.value = { ...saveError.value, [book.id]: `下载失败：${errorMessage(err)}` };
  } finally {
    busySave.value = '';
  }
}

function readOnline(book: Book) {
  const url = readUrl(book);
  if (!url) return;
  const query: Record<string, string> = { source: book.sourceId, url, title: book.title, book: book.id };
  if (book.authors?.length) query.authors = book.authors.join(' / ');
  if (book.downloads?.length) {
    query.dl = JSON.stringify(book.downloads.map((d) => ({ format: d.format, label: d.label, url: d.url })));
  }
  void router.push({ path: '/online-read', query });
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
  [() => route.query.q, () => route.query.page],
  async () => {
    const q = typeof route.query.q === 'string' ? route.query.q.trim() : '';
    const p = Math.max(1, Math.min(20, Number.parseInt(String(route.query.page ?? '1'), 10) || 1));
    keyword.value = q;
    keywordInput.value = q;
    page.value = p;
    const force = forceNextSearch;
    forceNextSearch = false;
    if (q) {
      await runSearch(q, p, force);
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
        <h1>搜索图书与论文</h1>
        <div class="sub">
          优先聚合公共图书馆与公版/开放获取来源（国家图书馆中华古籍智慧化服务平台、识典古籍、公版书与开放获取书库）以及论文/预印本；图书与论文分开显示，可随时切换。带有下载选项的结果可直接下载，只提供在线阅读的结果可点击「下载内容」生成 PDF 保存到图书馆，也可在应用内在线阅读原文。受版权保护的商业在线书城（如微信读书）默认启用，结果仅在「其他在线渠道」折叠区单独汇总，不占用公共书源主列表。
        </div>
      </div>
    </div>

    <form class="search-bar card" @submit.prevent="submit">
      <input
        v-model="keywordInput"
        class="input"
        type="search"
        placeholder="输入书名、作者或关键词，例如：史记 / 项羽 / 鲁迅 / 社会学"
        aria-label="搜索关键词"
      />
      <button class="btn btn-primary" type="submit" :disabled="!keywordInput.trim()">
        {{ loading ? (page > 1 ? '载入中…' : '搜索中…') : '搜索' }}
      </button>
    </form>

    <template v-if="hasSearch">
      <div v-if="sourceChips.length" class="source-strip">
        <span class="muted small">
          各书源状态{{ loading && visibleChips.length ? `（已完成 ${visibleChips.length - pendingCount}/${visibleChips.length}）` : '' }}：
        </span>
        <span
          v-for="s in visibleChips"
          :key="s.sourceId"
          class="badge"
          :class="statusClass(s.status, s.message)"
          :title="chipTitle(s)"
        >
          {{ s.name }} · {{ chipText(s) }}
        </span>
        <span v-if="disabledChips.length" class="small muted">
          另有 {{ disabledChips.length }} 个已停用书源未参与检索（可在「书源与登录」中按需启用）
        </span>
      </div>

      <div v-if="notableSources.length" class="source-notes">
        <div v-for="s in notableSources" :key="s.sourceId" class="small muted">
          <strong>{{ s.name }}</strong>（{{ statusLabel(s.status, s.message) }}）：{{ s.message || '无详细信息' }}
        </div>
      </div>

      <div v-if="error" class="error-box">{{ error }}</div>

      <div v-if="loading && books.length === 0 && !error" class="card loading-card">
        <span class="spin"></span>
        {{ page > 1 ? `正在载入第 ${page} 页，向各书源请求该页结果…` : '正在并行检索各书源，哪个先返回就先展示，无需等待全部完成…' }}
      </div>

      <div v-if="loading && books.length > 0 && pendingCount > 0" class="stream-status small muted">
        <span class="spin"></span>
        仍有 {{ pendingCount }} 个书源检索中，返回后会继续追加到下方
      </div>

      <div v-if="finished && !error && books.length === 0" class="card empty">
        <h3>没有找到结果</h3>
        <p>可以尝试更换关键词，或检查「书源与登录」中各书源是否启用、是否处于冷却状态。</p>
      </div>

      <div v-if="hasSearch && (books.length > 0 || finished) && !error" class="result-tabs" role="tablist" aria-label="结果分类">
        <button
          class="result-tab"
          :class="{ active: resultTab === 'book' }"
          role="tab"
          :aria-selected="resultTab === 'book'"
          @click="selectTab('book')"
        >
          图书 <span class="result-count">{{ bookResults.length }}</span>
        </button>
        <button
          class="result-tab"
          :class="{ active: resultTab === 'paper' }"
          role="tab"
          :aria-selected="resultTab === 'paper'"
          @click="selectTab('paper')"
        >
          论文 <span class="result-count">{{ paperResults.length }}</span>
        </button>
        <span class="small muted tabs-hint">论文来自 arXiv / OpenAlex / DOAJ 等论文类书源；图书优先展示公共图书馆与公版/开放获取来源</span>
      </div>

      <div v-if="books.length > 0 && visibleCount === 0" class="card empty">
        <h3>{{ resultTab === 'paper' ? '论文类书源暂无结果' : '图书类书源暂无结果' }}</h3>
        <p v-if="resultTab === 'paper'">
          当前关键词下没有检索到论文，可切换到
          <button class="link-btn" @click="selectTab('book')">「图书」</button>
          查看 {{ bookResults.length }} 条图书结果。
        </p>
        <p v-else>
          当前关键词下没有检索到图书，可切换到
          <button class="link-btn" @click="selectTab('paper')">「论文」</button>
          查看 {{ paperResults.length }} 条论文结果。
        </p>
      </div>

      <div v-if="displayedRows.length > 0" class="book-list">
        <template
          v-for="row in displayedRows"
          :key="row.kind === 'book' ? `${row.book.sourceId}|${row.book.id}` : 'other-header'"
        >
          <button
            v-if="row.kind === 'other-header'"
            type="button"
            class="other-channel-toggle"
            :aria-expanded="showOther"
            @click="toggleOther"
          >
            <span class="other-channel-title">其他在线渠道（{{ row.count }}）</span>
            <span class="small muted">受版权保护的商业在线书城等次级渠道单独汇总，不占用公共书源主列表</span>
            <span class="other-channel-action">{{ showOther ? '收起 ▴' : '展开查看 ▾' }}</span>
          </button>
          <article v-else class="card book-card">
            <div class="cover-wrap">
              <img
                v-if="row.book.cover && !failedCovers[row.book.id]"
                :src="row.book.cover"
                :alt="row.book.title"
                loading="lazy"
                @error="failedCovers = { ...failedCovers, [row.book.id]: true }"
              />
              <div v-else class="cover-placeholder">{{ row.book.title.slice(0, 1) }}</div>
            </div>

            <div class="book-body">
              <div class="book-title-row">
                <h3>{{ row.book.title }}</h3>
                <span class="badge badge-info">{{ sourceName(row.book.sourceId) }}</span>
                <span class="badge badge-muted">{{ SOURCE_TYPE_LABEL[sourceMap[row.book.sourceId]?.type] || row.book.sourceId }}</span>
                <span class="badge" :class="licenseClass(row.book.license)">{{ LICENSE_LABEL[row.book.license] || row.book.license }}</span>
                <span v-if="sourceMap[row.book.sourceId]?.experimental" class="badge badge-warn" title="该源为实验性接入，字段或搜索效果可能有偏差">实验性</span>
              </div>

              <div class="book-meta">
                <span v-if="row.book.authors?.length">{{ row.book.authors.join(' / ') }}</span>
                <span v-if="row.book.year">{{ row.book.year }}</span>
                <span v-if="row.book.language">{{ row.book.language }}</span>
              </div>

              <p v-if="row.book.description" class="book-desc" :title="row.book.description">{{ row.book.description }}</p>
              <p v-if="row.book.licenseNote" class="small muted">{{ row.book.licenseNote }}</p>

              <div class="book-actions">
                <template v-if="row.book.downloads.length">
                  <button
                    v-for="opt in row.book.downloads"
                    :key="opt.format"
                    class="btn btn-primary btn-sm"
                    :disabled="busyDownload === `${row.book.id}|${opt.format}`"
                    @click="downloadBook(row.book, opt)"
                  >
                    {{ busyDownload === `${row.book.id}|${opt.format}` ? '提交中…' : `下载 ${(opt.label || opt.format).toUpperCase()}` }}
                  </button>
                </template>

                <button
                  v-if="readUrl(row.book) && !row.book.downloads.length"
                  class="btn btn-primary btn-sm"
                  :disabled="busySave === row.book.id"
                  title="读取在线阅读内容并生成 PDF（浏览器不可用时保存为 HTML）加入图书馆"
                  @click="saveReadable(row.book)"
                >
                  {{ busySave === row.book.id ? '保存中…' : '下载内容' }}
                </button>

                <button
                  v-if="readUrl(row.book)"
                  class="btn btn-sm"
                  title="在应用内直接阅读官网页面，无需打开浏览器"
                  @click="readOnline(row.book)"
                >
                  在线阅读
                </button>
                <button
                  v-if="canBrowserLogin(row.book.sourceId)"
                  class="btn btn-sm"
                  :disabled="busyPortal === `login|${row.book.id}`"
                  @click="openLogin(row.book)"
                >
                  {{ busyPortal === `login|${row.book.id}` ? '打开中…' : '打开官网登录' }}
                </button>

                <a
                  v-for="link in row.book.links"
                  :key="link.url"
                  class="btn btn-sm"
                  :href="link.url"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {{ link.label }}
                </a>
              </div>

              <div v-if="downloadFeedback[row.book.id]" class="ok-box small">
                {{ downloadFeedback[row.book.id] }}
                <RouterLink to="/downloads" class="feedback-link">查看下载进度 →</RouterLink>
              </div>
              <div v-if="saveFeedback[row.book.id]" class="ok-box small">
                {{ saveFeedback[row.book.id] }}
                <RouterLink
                  v-if="savedLibraryIds[row.book.id]"
                  :to="`/read/${savedLibraryIds[row.book.id]}`"
                  class="feedback-link"
                >
                  立即阅读 →
                </RouterLink>
                <RouterLink to="/library" class="feedback-link">去图书馆 →</RouterLink>
              </div>
              <div v-if="saveError[row.book.id]" class="error-box small">{{ saveError[row.book.id] }}</div>
              <div v-if="portalFeedback[row.book.id]" class="info-box small">{{ portalFeedback[row.book.id] }}</div>
              <div v-if="portalError[row.book.id]" class="error-box small">{{ portalError[row.book.id] }}</div>
            </div>
          </article>
        </template>
      </div>

      <div v-if="books.length > 0 || page > 1" class="pager">
        <button class="btn" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">第 {{ page }} 页</span>
        <button
          class="btn"
          :disabled="page >= 20 || loading || !hasMoreResults"
          :title="hasMoreResults ? '查看下一页结果' : '已没有更多结果'"
          @click="goPage(page + 1)"
        >
          下一页
        </button>
      </div>
    </template>

    <div v-else class="card empty">
      <h3>开始搜索</h3>
      <p>输入关键词后将并行检索所有已启用的图书类与论文类书源：优先展示国家图书馆中华古籍智慧化服务平台、识典古籍等公共图书馆与公版/开放获取来源，带下载选项的结果可直接下载，带阅读地址的结果可在应用内直接在线阅读原文，也可点击「下载内容」把已读取的在线阅读内容保存到图书馆。</p>
      <p class="small" style="margin-top: 8px">
        图书与论文会分开显示在不同标签页；受版权保护的商业在线书城（如微信读书）默认启用，结果单独折叠在「其他在线渠道」。门户型书源需要本机任意 Chromium 内核浏览器（如 Edge、Chrome、360、QQ、搜狗、夸克等），首次检索会稍慢；未检测到浏览器时会自动跳过并提示。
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

.result-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

.result-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--line);
  background: var(--bg-soft);
  color: var(--ink-soft);
  border-radius: 999px;
  padding: 6px 14px;
  font-size: 14px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}

.result-tab:hover {
  border-color: var(--accent);
  color: var(--ink);
}

.result-tab.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}

.result-count {
  font-size: 12px;
  line-height: 18px;
  min-width: 20px;
  padding: 0 6px;
  border-radius: 999px;
  text-align: center;
  background: rgba(0, 0, 0, 0.08);
}

.result-tab.active .result-count {
  background: rgba(255, 255, 255, 0.25);
}

.tabs-hint {
  margin-left: auto;
}

.link-btn {
  border: none;
  background: none;
  padding: 0;
  color: var(--accent-dark);
  font: inherit;
  font-weight: 600;
  text-decoration: underline;
  cursor: pointer;
}

.book-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 12px;
}

.other-channel-toggle {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  width: 100%;
  text-align: left;
  padding: 10px 14px;
  border: 1px dashed var(--line);
  border-radius: 8px;
  background: #fbfaf6;
  color: var(--ink);
  cursor: pointer;
  font: inherit;
}

.other-channel-toggle:hover {
  border-color: var(--accent);
}

.other-channel-title {
  font-weight: 600;
}

.other-channel-action {
  margin-left: auto;
  color: var(--accent-dark);
  font-weight: 600;
  white-space: nowrap;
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
