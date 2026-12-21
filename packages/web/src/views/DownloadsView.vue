<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { api, errorMessage, formatBytes, formatTime, LICENSE_LABEL, type DownloadRecord } from '../api';

const downloads = ref<DownloadRecord[]>([]);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const retrying = ref('');
const clearing = ref(false);
let timer: number | undefined;

const finishedCount = computed(
  () => downloads.value.filter((d) => d.status === 'done' || d.status === 'error').length,
);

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

async function clearHistory() {
  if (!window.confirm('确定清除下载记忆吗？只清除已完成或失败的下载任务记录，图书馆中的文件与阅读进度不会受影响，进行中或排队中的任务会保留。')) return;
  clearing.value = true;
  error.value = '';
  notice.value = '';
  try {
    const data = await api<{ cleared: number; active: number }>('/api/downloads', { method: 'DELETE' });
    await load(true);
    const parts = [`已清除 ${data.cleared} 条下载记忆`];
    if (data.active > 0) parts.push(`保留 ${data.active} 个进行中的任务`);
    notice.value = `${parts.join('，')}；图书馆文件未受影响。`;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    clearing.value = false;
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
        <div class="sub">带有下载选项或可在线阅读的图书均可下载，完成后文件自动进入图书馆。任务每 1.5 秒自动刷新；清除下载记忆只移除已完成/失败的任务记录，不会删除图书馆文件。</div>
      </div>
      <div class="row">
        <button
          class="btn btn-sm"
          :disabled="clearing || finishedCount === 0"
          :title="finishedCount === 0 ? '没有可清除的已结束下载记录' : '清除已完成或失败的下载记录，不影响图书馆文件与进行中的任务'"
          @click="clearHistory"
        >
          {{ clearing ? '清除中…' : '清除下载记忆' }}
        </button>
        <button class="btn" @click="load()">刷新</button>
      </div>
    </div>

    <div v-if="error" class="error-box" style="margin-bottom: 12px">{{ error }}</div>
    <div v-if="notice" class="ok-box" style="margin-bottom: 12px">{{ notice }}</div>

    <div v-if="loading && downloads.length === 0" class="card loading-card">
      <span class="spin"></span> 正在加载…
    </div>

    <div v-else-if="downloads.length === 0" class="card empty">
      <h3>还没有下载任务</h3>
      <p>在「搜索」页对可下载图书点击「下载」后，任务会显示在这里。</p>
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
