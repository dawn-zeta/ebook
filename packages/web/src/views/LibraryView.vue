<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import {
  api,
  errorMessage,
  formatBytes,
  formatTime,
  LICENSE_LABEL,
  type LibraryRecord,
} from '../api';

const items = ref<LibraryRecord[]>([]);
const downloadDir = ref('downloads/');
const loading = ref(true);
const error = ref('');
const deleting = ref('');
const failedCovers = ref<Record<string, boolean>>({});

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const data = await api<{ items: LibraryRecord[]; downloadDir?: string }>('/api/library');
    items.value = data.items;
    if (data.downloadDir) downloadDir.value = data.downloadDir;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function remove(item: LibraryRecord) {
  if (!window.confirm(`确定删除《${item.title}》吗？本地文件也会一并删除，且不可恢复。`)) return;
  deleting.value = item.id;
  error.value = '';
  try {
    await api(`/api/library/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    items.value = items.value.filter((x) => x.id !== item.id);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    deleting.value = '';
  }
}

function progressText(item: LibraryRecord): string {
  const p = item.progress;
  if (!p) return '未开始阅读';
  const parts: string[] = [];
  if (typeof p.percent === 'number') parts.push(`已读 ${p.percent}%`);
  if (typeof p.page === 'number') parts.push(`第 ${p.page} 页`);
  if (parts.length === 0 && typeof p.scrollRatio === 'number') parts.push(`滚动位置 ${Math.round(p.scrollRatio * 100)}%`);
  if (p.updatedAt) parts.push(`更新于 ${formatTime(p.updatedAt)}`);
  return parts.join(' · ') || '有阅读记录';
}

function progressPercent(item: LibraryRecord): number {
  const p = item.progress;
  if (!p) return 0;
  if (typeof p.percent === 'number') return Math.max(0, Math.min(100, p.percent));
  if (typeof p.scrollRatio === 'number') return Math.max(0, Math.min(100, Math.round(p.scrollRatio * 100)));
  return 0;
}

function downloadName(item: LibraryRecord): string {
  const ext = (item.filePath.split('.').pop() || item.format || 'bin').toLowerCase();
  return `${item.title}.${ext}`;
}

function canReadInApp(item: LibraryRecord): boolean {
  const f = (item.format || '').toLowerCase();
  const ext = (item.filePath.split('.').pop() || '').toLowerCase();
  if (f.includes('epub') || f.includes('kepub') || ext === 'epub') return true;
  if (f.includes('pdf') || ext === 'pdf') return true;
  if (f === 'txt' || f === 'text' || f === 'text/plain' || ext === 'txt') return true;
  if (f === 'html' || f === 'htm' || ext === 'html' || ext === 'htm') return true;
  return false;
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>我的图书馆</h1>
        <div class="sub">已下载到本地的电子书位于 <span class="mono" style="overflow-wrap: anywhere">{{ downloadDir }}</span>，支持 EPUB / PDF / TXT / HTML 在线阅读并自动记录进度；其他格式可保存后使用外部阅读器打开。</div>
      </div>
      <div class="row">
        <span v-if="items.length" class="muted small">共 {{ items.length }} 本</span>
        <button class="btn" :disabled="loading" @click="load">{{ loading ? '刷新中…' : '刷新' }}</button>
      </div>
    </div>

    <div v-if="error" class="error-box" style="margin-bottom: 12px">{{ error }}</div>

    <div v-if="loading && items.length === 0" class="card loading-card">
      <span class="spin"></span> 正在加载…
    </div>

    <div v-else-if="items.length === 0" class="card empty">
      <h3>图书馆还是空的</h3>
      <p>到「搜索」页找到可下载的电子书并点击下载，完成后就会出现在这里。</p>
      <p style="margin-top: 10px"><RouterLink class="btn btn-primary btn-sm" to="/">去搜索</RouterLink></p>
    </div>

    <div v-else class="library-grid">
      <article v-for="item in items" :key="item.id" class="card lib-card">
        <div class="lib-cover">
          <img
            v-if="item.cover && !failedCovers[item.id]"
            :src="item.cover"
            :alt="item.title"
            loading="lazy"
            @error="failedCovers = { ...failedCovers, [item.id]: true }"
          />
          <div v-else class="cover-placeholder">{{ item.title.slice(0, 1) }}</div>
        </div>
        <div class="lib-body">
          <h3>{{ item.title }}</h3>
          <div class="small muted">{{ item.authors?.length ? item.authors.join(' / ') : '未知作者' }}</div>
          <div class="row" style="gap: 6px; margin-top: 2px">
            <span class="badge badge-info">{{ item.format.toUpperCase() }}</span>
            <span v-if="!canReadInApp(item)" class="badge badge-warn" title="该格式暂不支持应用内阅读，请保存后使用外部阅读器打开">需外部阅读器</span>
            <span class="badge badge-muted">{{ LICENSE_LABEL[item.license] || item.license }}</span>
            <span class="small muted">{{ formatBytes(item.size) }}</span>
            <span class="small muted">加入于 {{ formatTime(item.addedAt) }}</span>
          </div>
          <div class="lib-progress">
            <div class="progress">
              <div class="progress-bar" :style="{ width: `${progressPercent(item)}%` }"></div>
            </div>
            <div class="small muted">{{ progressText(item) }}</div>
          </div>
          <div class="row" style="margin-top: 4px">
            <RouterLink v-if="canReadInApp(item)" class="btn btn-primary btn-sm" :to="`/read/${item.id}`">
              {{ item.progress ? '继续阅读' : '开始阅读' }}
            </RouterLink>
            <a
              class="btn btn-sm"
              :class="{ 'btn-primary': !canReadInApp(item) }"
              :href="`/api/library/${item.id}/file`"
              :download="downloadName(item)"
            >保存文件</a>
            <button class="btn btn-danger btn-sm" :disabled="deleting === item.id" @click="remove(item)">
              {{ deleting === item.id ? '删除中…' : '删除' }}
            </button>
          </div>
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

.library-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: 14px;
}

.lib-card {
  display: flex;
  gap: 14px;
  align-items: flex-start;
}

.lib-cover {
  flex: 0 0 80px;
  width: 80px;
  height: 116px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-soft);
  border: 1px solid var(--line-soft);
}

.lib-cover img {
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
  font-size: 30px;
  color: var(--accent-dark);
  background: linear-gradient(145deg, #e3efe9, #d3e4dc);
}

.lib-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.lib-body h3 {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 16px;
  overflow-wrap: anywhere;
}

.lib-progress {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-top: 4px;
}

@media (max-width: 560px) {
  .library-grid {
    grid-template-columns: 1fr;
  }
}
</style>
