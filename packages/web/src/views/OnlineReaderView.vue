<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  api,
  ApiError,
  errorMessage,
  formatBytes,
  type BrowserAvailability,
  type DownloadOption,
  type OnlineReadPage,
  type SourceStatus,
} from '../api';

const route = useRoute();
const router = useRouter();

const loading = ref(false);
const error = ref('');
const errorCode = ref('');
const page = ref<OnlineReadPage | null>(null);
const sourceInfo = ref<SourceStatus | null>(null);
const browserAvailable = ref(true);
const busyExternal = ref(false);
const busyLogin = ref(false);
const feedback = ref('');
const browserError = ref('');
const busyDownload = ref('');
const busySave = ref(false);
const savedLibraryId = ref('');
const downloadFeedback = ref('');
const downloadError = ref('');
let runSeq = 0;
let loadedSourceId = '';

const contentViewport = ref<HTMLElement | null>(null);
const contentEl = ref<HTMLElement | null>(null);
const internalOffsets = ref<number[]>([0]);
const internalPage = ref(0);
const internalPaged = ref(false);
const viewportHeight = ref(480);
let measureTimer: number | undefined;
let contentObserver: ResizeObserver | null = null;

const internalPageCount = computed(() => Math.max(1, internalOffsets.value.length));
const canPrevPage = computed(() => Boolean(page.value?.prevUrl) || (internalPaged.value && internalPage.value > 0));
const canNextPage = computed(() => {
  if (page.value?.nextUrl) return true;
  return internalPaged.value && internalPage.value < internalPageCount.value - 1;
});
const pageTransform = computed(() => {
  if (!internalPaged.value) return undefined;
  const index = Math.max(0, Math.min(internalPage.value, internalOffsets.value.length - 1));
  return { transform: `translateY(-${internalOffsets.value[index] ?? 0}px)` };
});

function disconnectContentObserver() {
  if (contentObserver) {
    contentObserver.disconnect();
    contentObserver = null;
  }
  if (measureTimer) {
    window.clearTimeout(measureTimer);
    measureTimer = undefined;
  }
}

function resetInternalPaging() {
  disconnectContentObserver();
  internalOffsets.value = [0];
  internalPage.value = 0;
  internalPaged.value = false;
  viewportHeight.value = Math.max(300, Math.min(900, Math.floor(window.innerHeight - 280)));
}

function scheduleMeasure(delay = 80) {
  if (!page.value) return;
  if (measureTimer) window.clearTimeout(measureTimer);
  measureTimer = window.setTimeout(() => {
    measureTimer = undefined;
    measureInternalPages();
  }, delay);
}

function measureInternalPages() {
  const content = contentEl.value;
  if (!content || !page.value) {
    internalPaged.value = false;
    internalOffsets.value = [0];
    internalPage.value = 0;
    return;
  }
  const vh = Math.max(300, Math.min(900, Math.floor(window.innerHeight - 280)));
  viewportHeight.value = vh;
  if (page.value.prevUrl || page.value.nextUrl) {
    internalPaged.value = false;
    internalOffsets.value = [0];
    internalPage.value = 0;
    return;
  }
  const total = Math.ceil(content.scrollHeight);
  if (!Number.isFinite(total) || total <= vh + 4) {
    internalPaged.value = false;
    internalOffsets.value = [0];
    internalPage.value = 0;
    return;
  }
  const contentRect = content.getBoundingClientRect();
  const blockEls = Array.from(
    content.querySelectorAll('p, h1, h2, h3, h4, h5, h6, figure, img, figcaption, li, pre, blockquote, table, tr, hr, dt, dd'),
  ) as HTMLElement[];
  const blocks = blockEls
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top - contentRect.top, bottom: r.bottom - contentRect.top, height: r.height };
    })
    .filter((b) => b.height > 1 && b.bottom > 1 && b.top < total - 1);
  const minStep = Math.max(80, Math.floor(vh * 0.35));
  const offsets = [0];
  let cur = 0;
  for (let guard = 0; guard < 500; guard++) {
    if (cur + vh >= total - 4) break;
    const limit = cur + vh;
    let crossingTop = 0;
    for (const b of blocks) {
      if (b.top > cur + 8 && b.top < limit && b.bottom > limit + 2) {
        if (crossingTop === 0 || b.top < crossingTop) crossingTop = b.top;
      }
    }
    let next = crossingTop > cur + minStep ? crossingTop : limit;
    next = Math.round(next);
    if (next <= cur + 20) next = Math.round(limit);
    offsets.push(next);
    cur = next;
  }
  if (offsets.length <= 1) {
    internalPaged.value = false;
    internalOffsets.value = [0];
    internalPage.value = 0;
    return;
  }
  internalOffsets.value = offsets;
  internalPaged.value = true;
  internalPage.value = Math.max(0, Math.min(internalPage.value, offsets.length - 1));
}

function prepareContentMedia() {
  const content = contentEl.value;
  if (!content) return;
  content.querySelectorAll('img').forEach((node) => {
    const img = node as HTMLImageElement;
    if (img.loading === 'lazy' || img.getAttribute('loading') === 'lazy') img.loading = 'eager';
  });
}

function attachContentObserver() {
  if (contentObserver) contentObserver.disconnect();
  const content = contentEl.value;
  if (!content || typeof ResizeObserver === 'undefined') return;
  contentObserver = new ResizeObserver(() => scheduleMeasure(80));
  contentObserver.observe(content);
}

async function setupInternalPaging() {
  resetInternalPaging();
  if (!page.value) return;
  await nextTick();
  if (!page.value || !contentEl.value) return;
  prepareContentMedia();
  attachContentObserver();
  measureInternalPages();
}

function onContentMediaLoad() {
  scheduleMeasure(100);
}

function onWindowResize() {
  if (page.value) scheduleMeasure(120);
}

function goPrevPage() {
  if (!page.value) return;
  if (page.value.prevUrl) {
    navigateTo(page.value.prevUrl);
    return;
  }
  if (internalPaged.value && internalPage.value > 0) internalPage.value -= 1;
}

function goNextPage() {
  if (!page.value) return;
  if (page.value.nextUrl) {
    navigateTo(page.value.nextUrl);
    return;
  }
  if (internalPaged.value && internalPage.value < internalOffsets.value.length - 1) internalPage.value += 1;
}

function queryString(key: string): string {
  const v = route.query[key];
  return typeof v === 'string' ? v.trim() : '';
}

const sourceId = computed(() => queryString('source'));
const targetUrl = computed(() => queryString('url'));
const bookTitle = computed(() => queryString('title'));
const bookAuthors = computed(() => queryString('authors'));
const routeBookId = computed(() => queryString('book'));
const routeDownloads = computed<DownloadOption[]>(() => {
  const raw = queryString('dl');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const list: DownloadOption[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const format = typeof obj.format === 'string' ? obj.format.trim() : '';
      const url = typeof obj.url === 'string' ? obj.url.trim() : '';
      if (!format || !/^https?:\/\//i.test(url)) continue;
      const opt: DownloadOption = { format, url };
      if (typeof obj.label === 'string' && obj.label.trim()) opt.label = obj.label.trim();
      list.push(opt);
    }
    return list;
  } catch {
    return [];
  }
});

const downloads = computed<DownloadOption[]>(() => {
  const list: DownloadOption[] = [];
  const seen = new Set<string>();
  for (const opt of [...routeDownloads.value, ...(page.value?.downloads ?? [])]) {
    const format = opt.format.trim().toLowerCase();
    if (!format || !/^https?:\/\//i.test(opt.url) || seen.has(format)) continue;
    seen.add(format);
    list.push(opt);
  }
  return list;
});

const downloadTitle = computed(() => page.value?.title || bookTitle.value || '未命名文档');
const downloadAuthors = computed(() => {
  if (bookAuthors.value) {
    return bookAuthors.value.split(/\s*[/、;；]\s*/).map((s) => s.trim()).filter(Boolean);
  }
  const authors = page.value?.authors;
  return authors ? authors.split(/\s*[/、;；]\s*/).map((s) => s.trim()).filter(Boolean) : [];
});

async function downloadOption(opt: DownloadOption) {
  const format = opt.format.trim().toLowerCase();
  busyDownload.value = format;
  savedLibraryId.value = '';
  downloadFeedback.value = '';
  downloadError.value = '';
  try {
    const body: Record<string, unknown> = {
      format: opt.format,
      url: opt.url,
      sourceId: sourceId.value,
      title: downloadTitle.value,
      authors: downloadAuthors.value,
    };
    if (routeBookId.value) body.bookId = routeBookId.value;
    const data = await api<{ download: { id: string; format: string } }>('/api/downloads', {
      method: 'POST',
      body,
    });
    downloadFeedback.value = `已加入下载队列（${opt.format.toUpperCase()}，任务 ${data.download.id}）`;
  } catch (err) {
    downloadError.value = `下载失败：${errorMessage(err)}`;
  } finally {
    busyDownload.value = '';
  }
}

async function saveReadable() {
  const src = sourceId.value;
  const current = page.value;
  if (!src || !current) return;
  busySave.value = true;
  savedLibraryId.value = '';
  downloadFeedback.value = '';
  downloadError.value = '';
  try {
    const data = await api<{
      download: { id: string; format: string; bytes: number };
      libraryItem: { id: string; format: string };
    }>(`/api/sources/${encodeURIComponent(src)}/online-read/download`, {
      method: 'POST',
      body: {
        url: current.url || targetUrl.value,
        bookId: routeBookId.value || undefined,
        title: downloadTitle.value,
        authors: downloadAuthors.value,
      },
    });
    savedLibraryId.value = data.libraryItem.id;
    const fmtLabel = data.libraryItem.format === 'pdf' ? 'PDF' : data.libraryItem.format.toUpperCase();
    downloadFeedback.value = `已保存到图书馆（${fmtLabel}，${formatBytes(data.download.bytes)}）`;
  } catch (err) {
    downloadError.value = `保存失败：${errorMessage(err)}`;
  } finally {
    busySave.value = false;
  }
}

const displayTitle = computed(() => page.value?.title || bookTitle.value || '在线阅读');
const displayAuthors = computed(() => bookAuthors.value || page.value?.authors || '');
const displaySourceName = computed(() => page.value?.sourceName || sourceInfo.value?.name || sourceId.value || '');
const canLogin = computed(() => Boolean(sourceInfo.value?.canBrowserLogin));
const showLoginAction = computed(
  () => canLogin.value && browserAvailable.value && (errorCode.value === 'LOGIN_REQUIRED' || !sourceInfo.value?.session.loggedIn),
);

const errorHint = computed(() => {
  switch (errorCode.value) {
    case 'LOGIN_REQUIRED':
      return '该页面需要登录后才能阅读：请先在本机浏览器窗口中完成登录，回到本页点击「刷新」重试，或直接在浏览器中打开官网页面。';
    case 'VERIFY_REQUIRED':
    case 'RATE_LIMITED':
      return '站点触发了限流或人机验证，请稍后再试，或直接在浏览器中打开官网页面。';
    case 'TIMEOUT':
    case 'NETWORK':
      return '网络请求超时或无法连接，请检查网络或在「请求策略」中为该书源或默认策略配置可用代理后重试。';
    case 'URL_BLOCKED':
      return '该链接不属于当前书源的站点域名，已阻止访问。';
    case 'PARSE':
      return '页面可能依赖脚本渲染或为特殊格式，可尝试在浏览器中打开原网页。';
    case 'UNSUPPORTED':
      return '请检查「书源与登录」页的浏览器状态，或安装任意 Chromium 内核浏览器（Edge、Chrome、360、QQ、搜狗、夸克等）后重试；也可直接打开官网原网页。';
    default:
      return '可尝试刷新重试，或直接在浏览器中打开原网页。';
  }
});

async function loadSourceInfo(src: string) {
  try {
    const data = await api<{ sources: SourceStatus[]; browser?: BrowserAvailability }>('/api/sources');
    if (src !== loadedSourceId) return;
    sourceInfo.value = data.sources.find((s) => s.id === src) || null;
    if (data.browser) browserAvailable.value = data.browser.available;
  } catch {
    // 书源信息仅用于展示与登录入口，加载失败不影响阅读
  }
}

async function load(refresh: boolean) {
  const seq = ++runSeq;
  const src = sourceId.value;
  const url = targetUrl.value;
  loading.value = true;
  error.value = '';
  errorCode.value = '';
  feedback.value = '';
  browserError.value = '';
  savedLibraryId.value = '';
  downloadFeedback.value = '';
  downloadError.value = '';
  page.value = null;
  resetInternalPaging();
  if (src !== loadedSourceId) {
    loadedSourceId = src;
    sourceInfo.value = null;
    if (src) void loadSourceInfo(src);
  }
  if (!src || !url) {
    loading.value = false;
    errorCode.value = 'NOT_CONFIGURED';
    error.value = !src ? '缺少书源参数，无法在线阅读' : '缺少阅读地址，无法在线阅读';
    return;
  }
  try {
    const data = await api<{ page: OnlineReadPage }>(`/api/sources/${encodeURIComponent(src)}/online-read`, {
      method: 'POST',
      body: { url, refresh },
    });
    if (seq !== runSeq) return;
    page.value = data.page;
    document.title = `${data.page.title || bookTitle.value || '在线阅读'} · EBook`;
    loading.value = false;
    await setupInternalPaging();
  } catch (err) {
    if (seq !== runSeq) return;
    page.value = null;
    error.value = errorMessage(err);
    errorCode.value = err instanceof ApiError ? err.code : '';
  } finally {
    if (seq === runSeq) loading.value = false;
  }
}

function reload() {
  void load(true);
}

function navigateTo(url: string) {
  if (!sourceId.value || !url) return;
  const query: Record<string, string> = { source: sourceId.value, url };
  if (bookTitle.value) query.title = bookTitle.value;
  if (bookAuthors.value) query.authors = bookAuthors.value;
  if (routeBookId.value) query.book = routeBookId.value;
  const dl = queryString('dl');
  if (dl) query.dl = dl;
  void router.push({ path: '/online-read', query });
}

function onContentClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  const anchor = target?.closest('a') as HTMLAnchorElement | null;
  if (!anchor) return;
  e.preventDefault();
  const href = anchor.getAttribute('href') || '';
  if (!href || !/^https?:\/\//i.test(href)) return;
  const current = (page.value?.url || '').split('#')[0];
  const next = href.split('#')[0];
  if (next === current) return;
  navigateTo(href);
}

function goBack() {
  const state = window.history.state as { back?: string | null } | null;
  if (state && state.back) router.back();
  else void router.push('/');
}

async function openInBrowser() {
  const src = sourceId.value;
  const url = page.value?.url || targetUrl.value;
  if (!src || !url) return;
  busyExternal.value = true;
  browserError.value = '';
  feedback.value = '';
  try {
    const data = await api<{ opened: boolean; message?: string }>(`/api/sources/${encodeURIComponent(src)}/open-reader`, {
      method: 'POST',
      body: { url },
    });
    feedback.value = data.message || '已打开官方阅读页面，请在浏览器窗口中查看（如未登录请先登录）。';
  } catch (err) {
    browserError.value = `打开浏览器失败：${errorMessage(err)}`;
  } finally {
    busyExternal.value = false;
  }
}

async function openLogin() {
  const src = sourceId.value;
  if (!src) return;
  busyLogin.value = true;
  browserError.value = '';
  feedback.value = '';
  try {
    const data = await api<{ opened: boolean; message?: string }>(`/api/sources/${encodeURIComponent(src)}/login`, {
      method: 'POST',
    });
    feedback.value = data.message || '已打开登录窗口，请在本机浏览器中自行完成登录；登录后回到本页点击「刷新」重试。';
  } catch (err) {
    browserError.value = `打开登录窗口失败：${errorMessage(err)}`;
  } finally {
    busyLogin.value = false;
  }
}

watch(
  () => [route.query.source, route.query.url],
  () => {
    void load(false);
  },
  { immediate: true },
);

window.addEventListener('resize', onWindowResize);

onBeforeUnmount(() => {
  window.removeEventListener('resize', onWindowResize);
  disconnectContentObserver();
  runSeq++;
});
</script>

<template>
  <div class="online-reader-page">
    <div class="online-bar card">
      <button class="btn btn-sm" @click="goBack">← 返回</button>
      <div class="online-heading grow">
        <strong class="online-heading-title">{{ displayTitle }}</strong>
        <span v-if="displayAuthors" class="small muted">{{ displayAuthors }}</span>
      </div>
      <div class="online-actions">
        <span v-if="displaySourceName" class="badge badge-info">{{ displaySourceName }}</span>
        <button
          v-for="opt in downloads"
          :key="opt.format"
          class="btn btn-sm btn-primary"
          :disabled="busyDownload === opt.format.toLowerCase()"
          :title="opt.url"
          @click="downloadOption(opt)"
        >
          {{ busyDownload === opt.format.toLowerCase() ? '提交中…' : `下载 ${(opt.label || opt.format).toUpperCase()}` }}
        </button>
        <button
          v-if="page && downloads.length === 0"
          class="btn btn-sm btn-primary"
          :disabled="busySave || loading"
          title="把当前在线阅读内容生成 PDF（浏览器不可用时保存为 HTML）并加入图书馆"
          @click="saveReadable"
        >
          {{ busySave ? '保存中…' : '下载已读内容' }}
        </button>
        <button class="btn btn-sm" :disabled="loading" @click="reload">刷新</button>
        <button class="btn btn-sm" :disabled="busyExternal || !targetUrl" :title="page?.url || targetUrl" @click="openInBrowser">
          {{ busyExternal ? '打开中…' : '在浏览器打开原网页' }}
        </button>
      </div>
    </div>

    <div v-if="downloadFeedback" class="ok-box small online-banner">
      {{ downloadFeedback }}
      <RouterLink v-if="savedLibraryId" :to="`/read/${savedLibraryId}`" class="download-link">立即阅读 →</RouterLink>
      <RouterLink v-if="savedLibraryId" to="/library" class="download-link">去图书馆 →</RouterLink>
      <RouterLink v-else to="/downloads" class="download-link">查看下载进度 →</RouterLink>
    </div>
    <div v-if="downloadError" class="error-box small online-banner">{{ downloadError }}</div>
    <div v-if="feedback" class="info-box small online-banner">{{ feedback }}</div>
    <div v-if="browserError" class="error-box small online-banner">{{ browserError }}</div>

    <div v-if="loading" class="card online-loading">
      <span class="spin"></span>
      <div>
        <div>正在获取原文并提取正文…</div>
        <div class="small muted">
          {{ browserAvailable ? '页面依赖脚本渲染时会自动改用本机 Chromium 内核浏览器等待渲染完成。' : '当前未检测到可用浏览器，仅使用静态抓取；需要脚本渲染的页面会给出提示。' }}
        </div>
      </div>
    </div>

    <div v-else-if="error" class="error-box online-error">
      <div class="online-error-title">无法在应用内显示此页面</div>
      <div>{{ error }}</div>
      <div class="small muted online-error-hint">{{ errorHint }}</div>
      <div v-if="downloads.length" class="small muted online-error-hint">
        该书提供了可直接下载的文件，请使用上方的「下载」按钮保存到本地阅读。
      </div>
      <div class="online-error-actions">
        <button class="btn btn-sm btn-primary" @click="reload">重试</button>
        <button v-if="showLoginAction" class="btn btn-sm" :disabled="busyLogin" @click="openLogin">
          {{ busyLogin ? '打开中…' : '打开官网登录' }}
        </button>
        <button class="btn btn-sm" :disabled="busyExternal" @click="openInBrowser">
          {{ busyExternal ? '打开中…' : '在浏览器打开原网页' }}
        </button>
      </div>
    </div>

    <article v-else-if="page" class="reader-surface online-surface">
      <div
        ref="contentViewport"
        class="online-viewport"
        :class="{ paged: internalPaged }"
        :style="internalPaged ? { height: `${viewportHeight}px` } : undefined"
        @load.capture="onContentMediaLoad"
      >
        <div ref="contentEl" class="online-content" :style="pageTransform" v-html="page.html" @click="onContentClick"></div>
      </div>
      <div v-if="page.truncated" class="warn-box small online-truncated">内容较长，已截断显示；可点击「在浏览器打开原网页」查看完整页面。</div>
      <div class="online-foot">
        <div class="online-nav">
          <button
            class="btn btn-sm"
            :disabled="!canPrevPage"
            :title="page.prevLabel || '上一页'"
            @click="goPrevPage"
          >
            ← 上一页
          </button>
          <span v-if="internalPaged" class="small muted online-page-indicator">第 {{ internalPage + 1 }} / {{ internalPageCount }} 页</span>
          <button
            class="btn btn-sm"
            :disabled="!canNextPage"
            :title="page.nextLabel || '下一页'"
            @click="goNextPage"
          >
            下一页 →
          </button>
        </div>
        <div class="small muted online-meta">
          <template v-if="page.mode === 'api'">内容来自 {{ page.siteName || displaySourceName }} 官方接口</template>
          <template v-else>内容提取自 {{ page.siteName || displaySourceName }} 官网页面<template v-if="page.mode === 'rendered'">（脚本渲染）</template></template>
          · <button class="link-btn" @click="openInBrowser">在浏览器打开原网页</button>
        </div>
      </div>
    </article>

    <div v-else class="card empty">
      <h3>在线阅读</h3>
      <p>请从搜索结果中点击「在线阅读」打开官网页面。</p>
    </div>
  </div>
</template>

<style scoped>
.online-reader-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.online-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  position: sticky;
  top: 8px;
  z-index: 20;
  background: var(--card, #fffdf9);
}

.online-heading {
  display: flex;
  flex-direction: column;
  min-width: 160px;
  gap: 2px;
}

.online-heading-title {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 16px;
  overflow-wrap: anywhere;
}

.online-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.online-banner {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.download-link {
  color: var(--accent-dark, #235c4a);
  font-weight: 600;
  text-decoration: none;
}

.download-link:hover {
  text-decoration: underline;
}

.online-loading {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 26px 22px;
  color: var(--ink-soft);
}

.online-error {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 16px 18px;
}

.online-error-title {
  font-weight: 700;
}

.online-error-hint {
  line-height: 1.6;
}

.online-error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}

.online-surface {
  min-height: 320px;
  padding: 28px 34px 22px;
  background: #fff;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}

.online-content {
  max-width: 820px;
  margin: 0 auto;
  font-family: Georgia, 'Songti SC', 'SimSun', 'Noto Serif SC', serif;
  font-size: 17px;
  line-height: 1.9;
  color: var(--ink, #2b2a26);
  overflow-wrap: anywhere;
}

.online-viewport {
  position: relative;
}

.online-viewport.paged {
  overflow: hidden;
}

.online-viewport.paged .online-content {
  transition: transform 0.22s ease;
  will-change: transform;
}

.online-content :deep(h1),
.online-content :deep(h2),
.online-content :deep(h3),
.online-content :deep(h4),
.online-content :deep(h5),
.online-content :deep(h6) {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  line-height: 1.4;
  margin: 1.5em 0 0.7em;
  font-weight: 700;
}

.online-content :deep(h1) {
  font-size: 1.7em;
}

.online-content :deep(h2) {
  font-size: 1.4em;
}

.online-content :deep(h3) {
  font-size: 1.2em;
}

.online-content :deep(p) {
  margin: 0 0 0.95em;
}

.online-content :deep(a) {
  color: var(--accent-dark, #235c4a);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

.online-content :deep(img) {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 1em auto;
  border-radius: 4px;
}

.online-content :deep(figure) {
  margin: 1.4em 0;
  text-align: center;
}

.online-content :deep(figcaption) {
  margin-top: 0.5em;
  font-size: 0.86em;
  color: var(--muted, #7a756b);
  font-style: italic;
}

.online-content :deep(blockquote) {
  margin: 1.2em 0;
  padding: 0.4em 1.1em;
  border-left: 3px solid var(--line, #ddd6c8);
  color: var(--ink-soft, #55504a);
}

.online-content :deep(ul),
.online-content :deep(ol) {
  margin: 0.7em 0 1em;
  padding-left: 1.6em;
}

.online-content :deep(li) {
  margin: 0.35em 0;
}

.online-content :deep(li > ul),
.online-content :deep(li > ol) {
  margin: 0.25em 0 0.25em;
}

.online-content :deep(table) {
  width: 100%;
  border-collapse: collapse;
  margin: 1.2em 0;
  font-size: 0.92em;
  display: block;
  overflow-x: auto;
}

.online-content :deep(th),
.online-content :deep(td) {
  border: 1px solid var(--line, #ddd6c8);
  padding: 6px 10px;
  text-align: left;
  vertical-align: top;
}

.online-content :deep(pre) {
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--bg-soft, #f5f1e8);
  border: 1px solid var(--line-soft, #e8e2d4);
  border-radius: 6px;
  padding: 12px 14px;
  font-size: 0.86em;
  line-height: 1.65;
  overflow-x: auto;
}

.online-content :deep(hr) {
  border: none;
  border-top: 1px solid var(--line, #ddd6c8);
  margin: 1.8em auto;
  width: 60%;
}

.online-content :deep(small) {
  font-size: 0.86em;
}

.online-content :deep(dt) {
  font-weight: 700;
  margin-top: 0.6em;
}

.online-content :deep(dd) {
  margin: 0 0 0.6em 1.4em;
}

.online-truncated {
  max-width: 820px;
  margin: 16px auto 0;
}

.online-foot {
  max-width: 820px;
  margin: 26px auto 0;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft, #e8e2d4);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.online-nav {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}

.online-page-indicator {
  white-space: nowrap;
}

.online-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.link-btn {
  border: none;
  background: none;
  padding: 0;
  color: var(--accent-dark, #235c4a);
  text-decoration: underline;
  cursor: pointer;
  font-size: inherit;
  font-family: inherit;
}

@media (max-width: 640px) {
  .online-surface {
    padding: 18px 16px;
  }
  .online-bar {
    position: static;
  }
}
</style>
