<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { api, errorMessage, formatBytes, formatTime, LICENSE_LABEL, type DownloadRecord } from '../api';

const downloads = ref<DownloadRecord[]>([]);
const loading = ref(true);
const error = ref('');
const retrying = ref('');
let timer: number | undefined;

const STATUS_TEXT: Record<DownloadRecord['status'], string> = {
  queued: '排队中',
  running: '下载中',
  done: '已完成',
  error: '失败',
};

const STATUS_CLASS: Record<DownloadRecord['status'], string> = {
  queued: 'badge-muted',
  running: 'badge-info',
  done: 'badge-ok',
  error: 'badge-err',
};

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const data = await api<{ downloads: DownloadRecord[] }>('/api/downloads');
    downloads.value = data.downloads;
    if (!silent) error.value = '';
  } catch (err) {
    if (!silent) error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function retry(d: DownloadRecord) {
  retrying.value = d.id;
  error.value = '';
  try {
    await api(`/api/downloads/${encodeURIComponent(d.id)}/retry`, { method: 'POST' });
    await load(true);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    retrying.value = '';
  }
}

function percent(d: DownloadRecord): number {
  if (d.totalBytes && d.totalBytes > 0) return Math.max(0, Math.min(100, Math.round((d.bytes / d.totalBytes) * 100)));
  if (d.status === 'done') return 100;
  return 0;
}

function sizeText(d: DownloadRecord): string {
  if (d.status === 'done') return formatBytes(d.bytes);
  if (d.totalBytes && d.totalBytes > 0) return `${formatBytes(d.bytes)} / ${formatBytes(d.totalBytes)}（${percent(d)}%）`;
  if (d.bytes > 0) return `${formatBytes(d.bytes)}（总大小未知）`;
  return d.status === 'running' ? '正在获取…' : '—';
}

onMounted(() => {
  void load();
  timer = window.setInterval(() => {
    void load(true);
  }, 1500);
});

onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>下载任务</h1>
        <div class="sub">仅公版与开放获取书源支持下载；下载完成后文件自动进入图书馆。任务每 1.5 秒自动刷新。</div>
      </div>
      <button class="btn" @click="load()">刷新</button>
    </div>

    <div v-if="error" class="error-box" style="margin-bottom: 12px">{{ error }}</div>

    <div v-if="loading && downloads.length === 0" class="card loading-card">
      <span class="spin"></span> 正在加载…
    </div>

    <div v-else-if="downloads.length === 0" class="card empty">
      <h3>还没有下载任务</h3>
      <p>在「搜索」页对公版/开放获取图书点击「下载」后，任务会显示在这里。</p>
      <p style="margin-top: 10px"><RouterLink class="btn btn-primary btn-sm" to="/">去搜索</RouterLink></p>
    </div>

    <div v-else class="stack">
      <article v-for="d in downloads" :key="d.id" class="card dl-card">
        <div class="row-between">
          <div class="row" style="min-width: 0">
            <h3 class="dl-title">{{ d.title }}</h3>
            <span class="badge badge-info">{{ d.format.toUpperCase() }}</span>
            <span class="badge badge-muted">{{ LICENSE_LABEL[d.license] || d.license }}</span>
            <span class="badge" :class="STATUS_CLASS[d.status]">{{ STATUS_TEXT[d.status] }}</span>
          </div>
          <div class="row">
            <RouterLink v-if="d.status === 'done' && d.libraryId" class="btn btn-primary btn-sm" :to="`/read/${d.libraryId}`">去阅读</RouterLink>
            <button v-if="d.status === 'error'" class="btn btn-sm" :disabled="retrying === d.id" @click="retry(d)">
              {{ retrying === d.id ? '提交中…' : '重试' }}
            </button>
          </div>
        </div>

        <div class="small muted">
          {{ d.authors?.length ? d.authors.join(' / ') : '未知作者' }} · {{ d.sourceId }} · 创建于 {{ formatTime(d.createdAt) }} · 更新于 {{ formatTime(d.updatedAt) }}
        </div>

        <div class="dl-progress">
          <div class="progress">
            <div v-if="d.status === 'running' && !(d.totalBytes && d.totalBytes > 0)" class="progress-bar indeterminate"></div>
            <div v-else class="progress-bar" :style="{ width: `${percent(d)}%` }"></div>
          </div>
          <div class="small muted">{{ sizeText(d) }}</div>
        </div>

        <div v-if="d.error" class="error-box small">{{ d.error }}</div>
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

.dl-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dl-title {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 16px;
  overflow-wrap: anywhere;
}

.dl-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 2px;
}
</style>
