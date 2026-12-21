<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import ePub from 'epubjs';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { api, errorMessage, type LibraryRecord, type ReaderProgress } from '../api';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const route = useRoute();

const item = ref<LibraryRecord | null>(null);
const fmt = ref('');
const loadError = ref('');
const loadingInfo = ref(true);
const percent = ref<number | null>(null);

const epubEl = ref<HTMLElement | null>(null);
const pdfWrap = ref<HTMLElement | null>(null);
const pdfCanvas = ref<HTMLCanvasElement | null>(null);
const txtEl = ref<HTMLElement | null>(null);

const numPages = ref(0);
const pageNum = ref(1);
const pdfLoading = ref(false);
const txtContent = ref('');
const restoringTxt = ref(false);
const txtCanPrev = ref(false);
const txtCanNext = ref(false);

type SaveState = 'idle' | 'saving' | 'saved' | 'error';
const saveState = ref<SaveState>('idle');
const saveText = computed(() => {
  switch (saveState.value) {
    case 'saving':
      return '保存中…';
    case 'saved':
      return '进度已保存';
    case 'error':
      return '进度保存失败';
    default:
      return '进度将自动保存';
  }
});

let epubBook: any = null;
let epubRendition: any = null;
let pdfDoc: any = null;
let pdfTask: any = null;
let pdfRenderTask: any = null;
let pendingSave: { id: string; progress: ReaderProgress } | null = null;
let saveTimer: number | undefined;
let txtSaveTimer: number | undefined;
let resizeTimer: number | undefined;
let resizeHandler: (() => void) | null = null;
let keyHandler: ((e: KeyboardEvent) => void) | null = null;
let runSeq = 0;

function normalizeFormat(format: string, filePath: string): string {
  const f = (format || '').toLowerCase();
  const ext = (filePath.split('.').pop() || '').toLowerCase();
  if (f.includes('epub') || ext === 'epub') return 'epub';
  if (f.includes('pdf') || ext === 'pdf') return 'pdf';
  if (f === 'txt' || f === 'text' || f === 'text/plain' || ext === 'txt') return 'txt';
  if (f === 'html' || f === 'htm' || ext === 'html' || ext === 'htm') return 'html';
  return f || ext || 'unknown';
}

function fileUrl(id: string): string {
  return `/api/library/${encodeURIComponent(id)}/file`;
}

function scheduleSave(progress: ReaderProgress) {
  const target = item.value?.id;
  if (!target) return;
  pendingSave = { id: target, progress: { ...progress, updatedAt: Date.now() } };
  if (typeof progress.percent === 'number') percent.value = progress.percent;
  saveState.value = 'saving';
  if (saveTimer) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    void flushProgress(false);
  }, 800);
}

async function flushProgress(keepalive: boolean) {
  if (!pendingSave) return;
  const batch = pendingSave;
  pendingSave = null;
  saveState.value = 'saving';
  try {
    await api(`/api/library/${encodeURIComponent(batch.id)}/progress`, {
      method: 'PUT',
      body: batch.progress,
      keepalive,
    });
    if (!pendingSave) saveState.value = 'saved';
  } catch {
    if (!pendingSave) saveState.value = 'error';
  }
}

function onKeydown(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (fmt.value === 'epub') {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      epubPrev();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      epubNext();
    }
  } else if (fmt.value === 'pdf' && numPages.value > 0) {
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      goPdfPage(pageNum.value - 1);
    } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault();
      goPdfPage(pageNum.value + 1);
    }
  } else if (fmt.value === 'txt') {
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      txtPrevPage();
    } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault();
      txtNextPage();
    }
  }
}

function onResize() {
  if (resizeTimer) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    resizeTimer = undefined;
    if (fmt.value === 'epub' && epubRendition) {
      try {
        epubRendition.resize();
      } catch {
        // ignore
      }
    } else if (fmt.value === 'pdf' && pdfDoc && pageNum.value > 0) {
      void renderPdfPage(pageNum.value);
    } else if (fmt.value === 'txt') {
      updateTxtNav();
    }
  }, 180);
}

async function initEpub(found: LibraryRecord) {
  const container = epubEl.value;
  if (!container) throw new Error('阅读器容器未就绪');
  // API 地址没有 .epub 扩展名，需显式指定按 EPUB 二进制打开
  const book = ePub(fileUrl(found.id), { openAs: 'epub' });
  epubBook = book;
  const rendition = book.renderTo(container, { width: '100%', height: '100%', spread: 'none', flow: 'paginated' });
  epubRendition = rendition;

  rendition.on('relocated', (loc: any) => {
    const cfi: string | undefined = loc?.start?.cfi;
    if (!cfi) return;
    let pct: number | undefined = typeof loc?.start?.percentage === 'number' && Number.isFinite(loc.start.percentage) ? loc.start.percentage : undefined;
    if (pct === undefined) {
      try {
        if (book.locations && book.locations.length && book.locations.length() > 0) {
          pct = book.locations.percentageFromCfi(cfi);
        }
      } catch {
        pct = undefined;
      }
    }
    const pctValue = pct !== undefined && Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct * 100))) : percent.value ?? 0;
    percent.value = pctValue;
    scheduleSave({ kind: 'epub', location: cfi, percent: pctValue });
  });

  const startCfi = found.progress?.location;
  try {
    await rendition.display(startCfi || undefined);
  } catch {
    await rendition.display();
  }
  void book.ready
    .then(() => book.locations.generate(1200))
    .catch(() => undefined);
}

function epubPrev() {
  try {
    const r = epubRendition?.prev();
    if (r && typeof r.catch === 'function') r.catch(() => undefined);
  } catch {
    // ignore
  }
}

function epubNext() {
  try {
    const r = epubRendition?.next();
    if (r && typeof r.catch === 'function') r.catch(() => undefined);
  } catch {
    // ignore
  }
}

async function renderPdfPage(n: number) {
  if (!pdfDoc) return;
  const doc = pdfDoc;
  pdfLoading.value = true;
  if (pdfRenderTask) {
    try {
      pdfRenderTask.cancel();
    } catch {
      // ignore
    }
    pdfRenderTask = null;
  }
  try {
    const page = await doc.getPage(n);
    if (pdfDoc !== doc) return;
    const containerWidth = pdfWrap.value?.clientWidth || 860;
    const maxWidth = Math.max(300, containerWidth - 24);
    const base = page.getViewport({ scale: 1 });
    const cssScale = maxWidth / base.width;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const viewport = page.getViewport({ scale: cssScale });
    const canvas = pdfCanvas.value;
    if (!canvas) return;
    canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建画布上下文');
    const params: Record<string, unknown> = { canvas, viewport };
    if (dpr !== 1) params.transform = [dpr, 0, 0, dpr, 0, 0];
    const task = page.render(params);
    pdfRenderTask = task;
    await task.promise;
    if (pdfRenderTask === task) pdfRenderTask = null;
    if (pdfDoc !== doc || pageNum.value !== n) return;
    const pct = Math.round((n / doc.numPages) * 100);
    percent.value = pct;
    scheduleSave({ kind: 'pdf', page: n, percent: pct });
  } catch (err: any) {
    if (err && err.name !== 'RenderingCancelledException') {
      loadError.value = `PDF 渲染失败：${errorMessage(err)}`;
    }
  } finally {
    if (pdfDoc === doc && pageNum.value === n) pdfLoading.value = false;
  }
}

function goPdfPage(n: number) {
  if (!pdfDoc || numPages.value <= 0) return;
  const target = Math.max(1, Math.min(numPages.value, Math.floor(n)));
  if (target === pageNum.value && !loadError.value) {
    return;
  }
  pageNum.value = target;
  loadError.value = '';
  void renderPdfPage(target);
}

function onPageInput(e: Event) {
  const input = e.target as HTMLInputElement;
  const n = Number.parseInt(input.value, 10);
  if (Number.isFinite(n)) {
    goPdfPage(n);
  }
  input.value = String(pageNum.value);
}

async function initPdf(found: LibraryRecord) {
  pdfLoading.value = true;
  const task = pdfjsLib.getDocument({ url: fileUrl(found.id) });
  pdfTask = task;
  const doc = await task.promise;
  pdfTask = null;
  pdfDoc = doc;
  numPages.value = doc.numPages;
  const saved = found.progress?.page;
  const start = typeof saved === 'number' && saved >= 1 ? Math.min(doc.numPages, Math.floor(saved)) : 1;
  pageNum.value = start;
  await nextTick();
  await renderPdfPage(start);
}

function updateTxtNav() {
  const el = txtEl.value;
  if (!el || fmt.value !== 'txt') {
    txtCanPrev.value = false;
    txtCanNext.value = false;
    return;
  }
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  txtCanPrev.value = el.scrollTop > 2;
  txtCanNext.value = max > 2 && el.scrollTop < max - 2;
}

function txtPageBy(direction: -1 | 1) {
  const el = txtEl.value;
  if (!el || fmt.value !== 'txt') return;
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  const step = Math.max(120, el.clientHeight - 48);
  const target = Math.max(0, Math.min(max, el.scrollTop + direction * step));
  if (target === el.scrollTop) {
    updateTxtNav();
    return;
  }
  el.scrollTo({ top: target, behavior: 'smooth' });
}

function txtPrevPage() {
  txtPageBy(-1);
}

function txtNextPage() {
  txtPageBy(1);
}

function onTxtScroll() {
  updateTxtNav();
  if (restoringTxt.value || fmt.value !== 'txt') return;
  const el = txtEl.value;
  if (!el) return;
  const max = Math.max(1, el.scrollHeight - el.clientHeight);
  const ratio = Math.max(0, Math.min(1, el.scrollTop / max));
  const pct = Math.round(ratio * 100);
  percent.value = pct;
  if (txtSaveTimer) window.clearTimeout(txtSaveTimer);
  txtSaveTimer = window.setTimeout(() => {
    txtSaveTimer = undefined;
    scheduleSave({ kind: 'txt', scrollRatio: ratio, percent: pct });
  }, 300);
}

async function initTxt(found: LibraryRecord) {
  const res = await fetch(fileUrl(found.id));
  if (!res.ok) throw new Error(`加载文本失败（HTTP ${res.status}）`);
  const text = await res.text();
  txtContent.value = text;
  await nextTick();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const el = txtEl.value;
  if (!el) return;
  const ratio = typeof found.progress?.scrollRatio === 'number' ? Math.max(0, Math.min(1, found.progress.scrollRatio)) : 0;
  const hasProgress = Boolean(found.progress && typeof found.progress.scrollRatio === 'number');
  restoringTxt.value = true;
  if (hasProgress) {
    el.scrollTop = ratio * Math.max(0, el.scrollHeight - el.clientHeight);
    percent.value = Math.round(ratio * 100);
  }
  updateTxtNav();
  window.setTimeout(() => {
    restoringTxt.value = false;
    updateTxtNav();
  }, 120);
}

async function cleanup() {
  if (keyHandler) {
    window.removeEventListener('keydown', keyHandler);
    keyHandler = null;
  }
  if (resizeHandler) {
    window.removeEventListener('resize', resizeHandler);
    resizeHandler = null;
  }
  if (resizeTimer) {
    window.clearTimeout(resizeTimer);
    resizeTimer = undefined;
  }
  if (txtSaveTimer) {
    window.clearTimeout(txtSaveTimer);
    txtSaveTimer = undefined;
  }
  if (saveTimer) {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  if (pdfRenderTask) {
    try {
      pdfRenderTask.cancel();
    } catch {
      // ignore
    }
    pdfRenderTask = null;
  }
  if (pdfDoc) {
    const d = pdfDoc;
    pdfDoc = null;
    try {
      await d.destroy();
    } catch {
      // ignore
    }
  }
  if (pdfTask) {
    const t = pdfTask;
    pdfTask = null;
    try {
      await t.destroy();
    } catch {
      // ignore
    }
  }
  if (epubRendition) {
    const r = epubRendition;
    epubRendition = null;
    try {
      r.destroy();
    } catch {
      // ignore
    }
  }
  if (epubBook) {
    const b = epubBook;
    epubBook = null;
    try {
      b.destroy();
    } catch {
      // ignore
    }
  }
}

async function setup(idStr: string) {
  const seq = ++runSeq;
  await flushProgress(true);
  await cleanup();
  if (seq !== runSeq) return;

  item.value = null;
  loadError.value = '';
  loadingInfo.value = true;
  fmt.value = '';
  percent.value = null;
  numPages.value = 0;
  pageNum.value = 1;
  pdfLoading.value = false;
  txtContent.value = '';
  txtCanPrev.value = false;
  txtCanNext.value = false;
  saveState.value = 'idle';

  if (!idStr) {
    loadError.value = '缺少图书 ID';
    loadingInfo.value = false;
    return;
  }

  try {
    const data = await api<{ items: LibraryRecord[] }>('/api/library');
    if (seq !== runSeq) return;
    const found = data.items.find((x) => x.id === idStr);
    if (!found) {
      loadError.value = '未在图书馆中找到该图书，可能已被删除或尚未下载完成';
      return;
    }
    item.value = found;
    const format = normalizeFormat(found.format, found.filePath);
    fmt.value = format;
    if (typeof found.progress?.percent === 'number') percent.value = found.progress.percent;
    await nextTick();
    if (seq !== runSeq) return;

    keyHandler = onKeydown;
    resizeHandler = onResize;
    window.addEventListener('keydown', keyHandler);
    window.addEventListener('resize', resizeHandler);

    if (format === 'epub') {
      await initEpub(found);
    } else if (format === 'pdf') {
      await initPdf(found);
    } else if (format === 'txt') {
      await initTxt(found);
    }
  } catch (err) {
    if (seq === runSeq) loadError.value = errorMessage(err);
  } finally {
    if (seq === runSeq) loadingInfo.value = false;
  }
}

watch(
  () => route.params.id,
  (val) => {
    void setup(typeof val === 'string' ? val : '');
  },
  { immediate: true },
);

function handleVisibility() {
  if (document.visibilityState === 'hidden') {
    void flushProgress(true);
  }
}

document.addEventListener('visibilitychange', handleVisibility);

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', handleVisibility);
  runSeq++;
  void flushProgress(true);
  void cleanup();
});
</script>

<template>
  <div class="reader-page">
    <div class="reader-bar card">
      <RouterLink to="/library" class="btn btn-sm">← 返回图书馆</RouterLink>
      <div class="reader-title grow">
        <strong>{{ item?.title || '阅读' }}</strong>
        <span v-if="item?.authors?.length" class="small muted">{{ item.authors.join(' / ') }}</span>
      </div>
      <div class="row">
        <template v-if="fmt === 'pdf' && numPages > 0">
          <button class="btn btn-sm" :disabled="pageNum <= 1" @click="goPdfPage(pageNum - 1)">上一页</button>
          <span class="small page-indicator">
            第
            <input class="input input-inline page-input" type="number" :min="1" :max="numPages" :value="pageNum" aria-label="页码" @change="onPageInput" />
            / {{ numPages }} 页
          </span>
          <button class="btn btn-sm" :disabled="pageNum >= numPages" @click="goPdfPage(pageNum + 1)">下一页</button>
        </template>
        <template v-else-if="fmt === 'epub'">
          <button class="btn btn-sm" @click="epubPrev">上一页</button>
          <button class="btn btn-sm" @click="epubNext">下一页</button>
        </template>
        <template v-else-if="fmt === 'txt'">
          <button class="btn btn-sm" :disabled="!txtCanPrev" @click="txtPrevPage">上一页</button>
          <button class="btn btn-sm" :disabled="!txtCanNext" @click="txtNextPage">下一页</button>
        </template>
        <span v-if="fmt" class="badge badge-info">{{ fmt.toUpperCase() }}</span>
        <span v-if="percent !== null" class="small muted">已读 {{ percent }}%</span>
        <span v-if="fmt === 'epub' || fmt === 'pdf' || fmt === 'txt'" class="small" :class="saveState === 'error' ? 'save-err' : 'muted'">{{ saveText }}</span>
      </div>
    </div>

    <div v-if="loadError" class="error-box">{{ loadError }}</div>

    <div v-if="loadingInfo && !item && !loadError" class="card loading-card">
      <span class="spin"></span> 正在加载图书信息…
    </div>

    <template v-if="item">
      <div v-if="fmt === 'epub'" ref="epubEl" class="reader-surface epub-surface"></div>

      <div v-else-if="fmt === 'pdf'" ref="pdfWrap" class="reader-surface pdf-surface">
        <div v-if="pdfLoading" class="pdf-status"><span class="spin"></span> 正在渲染页面…</div>
        <canvas ref="pdfCanvas" class="pdf-canvas"></canvas>
      </div>

      <div v-else-if="fmt === 'txt'" ref="txtEl" class="reader-surface txt-surface" @scroll.passive="onTxtScroll">
        <pre class="txt-content">{{ txtContent || '（空文件）' }}</pre>
      </div>

      <div v-else-if="fmt === 'html'" class="reader-surface html-surface">
        <iframe :src="fileUrl(item.id)" class="html-frame" title="HTML 阅读"></iframe>
      </div>

      <div v-else class="card empty">
        <h3>暂不支持在线阅读此格式（{{ fmt || item.format }}）</h3>
        <p>请返回图书馆，使用「保存文件」下载到本机后用对应阅读器打开。</p>
        <p class="small" style="margin-top: 6px">当前内置阅读器支持：EPUB / PDF / TXT / HTML。</p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.reader-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  margin-bottom: 12px;
}

.reader-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 140px;
  overflow: hidden;
}

.reader-title strong {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 16px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.reader-title .small {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.page-indicator {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

.page-input {
  width: 62px;
  padding: 3px 6px;
  text-align: center;
}

.save-err {
  color: var(--danger);
  font-weight: 600;
}

.loading-card {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--ink-soft);
  padding: 22px;
}

.reader-surface {
  background: #fff;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}

.epub-surface {
  height: calc(100vh - 150px);
  min-height: 420px;
  padding: 6px;
  overflow: hidden;
  position: relative;
}

.epub-surface :deep(iframe) {
  border: 0;
}

.pdf-surface {
  position: relative;
  height: calc(100vh - 150px);
  min-height: 420px;
  overflow: auto;
  padding: 14px;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  background: #e9e6de;
}

.pdf-status {
  position: absolute;
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 3px 12px;
  font-size: 12px;
  color: var(--ink-soft);
  display: flex;
  align-items: center;
  gap: 6px;
  z-index: 2;
}

.pdf-canvas {
  display: block;
  background: #fff;
  box-shadow: 0 2px 10px rgba(31, 38, 34, 0.18);
  border-radius: 2px;
  flex: 0 0 auto;
}

.txt-surface {
  height: calc(100vh - 150px);
  min-height: 420px;
  overflow: auto;
  padding: 26px 20px 60px;
}

.txt-content {
  margin: 0 auto;
  max-width: 820px;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: Georgia, 'Songti SC', 'SimSun', 'Noto Serif SC', serif;
  font-size: 16px;
  line-height: 1.9;
  color: var(--ink);
}

.html-surface {
  height: calc(100vh - 150px);
  min-height: 420px;
  overflow: hidden;
  padding: 0;
}

.html-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: #fff;
  border-radius: var(--radius);
}

@media (max-width: 640px) {
  .epub-surface,
  .pdf-surface,
  .txt-surface,
  .html-surface {
    height: calc(100vh - 200px);
  }
}
</style>
