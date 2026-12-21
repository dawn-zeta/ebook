<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, errorMessage, formatBytes, formatTime, type UpdateInfo } from '../api';

interface TauriInternals {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

const info = ref<UpdateInfo | null>(null);
const loading = ref(false);
const error = ref('');
const isAndroid = computed(() => info.value?.platform === 'android');

async function openExternal(url: string) {
  const tauri = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  if (tauri?.invoke) {
    try {
      await api('/api/system/open-external', { method: 'POST', body: { url } });
      return;
    } catch {
      // 调用系统浏览器失败时回退到新标签页
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function check(force: boolean) {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const data = await api<{ update: UpdateInfo }>(`/api/update/check${force ? '?force=1' : ''}`);
    info.value = data.update;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => void check(false));
</script>

<template>
  <div class="update-page">
    <div class="page-head page-head-row">
      <div>
        <h1>检查更新</h1>
        <div class="sub">
          从 GitHub Releases 获取最新版本与{{ isAndroid ? ' Android 安装包' : ' Windows 安装包' }}。当前版本
          <strong>v{{ info?.currentVersion || '…' }}</strong>，仓库
          <a
            v-if="info"
            class="mono"
            :href="`https://github.com/${info.repo}`"
            target="_blank"
            rel="noopener noreferrer"
            @click.prevent="openExternal(`https://github.com/${info.repo}`)"
          >{{ info.repo }}</a>
          <span v-else class="mono">dawn-zeta/ebook</span>。
        </div>
      </div>
      <div class="row">
        <button class="btn btn-primary" :disabled="loading" @click="check(true)">
          {{ loading ? '检查中…' : '检查更新' }}
        </button>
      </div>
    </div>

    <div v-if="error" class="error-box">{{ error }}</div>

    <div v-if="loading && !info" class="card loading-card">正在向 GitHub Releases 查询最新版本…</div>

    <template v-if="info && !error">
      <section v-if="!info.hasRelease" class="card stack">
        <div class="info-box">仓库 <span class="mono">{{ info.repo }}</span> 还没有发布任何版本。</div>
        <div class="small muted">当前版本 v{{ info.currentVersion }} · 检查时间 {{ formatTime(info.checkedAt) }}</div>
        <div class="row">
          <a
            class="btn"
            :href="info.releasePageUrl"
            target="_blank"
            rel="noopener noreferrer"
            @click.prevent="openExternal(info.releasePageUrl)"
          >打开 Releases 页面</a>
        </div>
      </section>

      <section v-else-if="info.updateAvailable" class="card stack update-card">
        <div class="row-between">
          <div class="row" style="gap: 10px">
            <h2>发现新版本</h2>
            <span class="badge badge-ok">v{{ info.latestVersion }}</span>
          </div>
          <span class="small muted">检查时间 {{ formatTime(info.checkedAt) }}{{ info.cached ? '（缓存）' : '' }}</span>
        </div>
        <div class="version-line small">
          <span>当前版本：<strong>v{{ info.currentVersion }}</strong></span>
          <span class="arrow">→</span>
          <span>最新版本：<strong>v{{ info.latestVersion }}</strong></span>
          <span v-if="info.publishedAt" class="muted">· 发布于 {{ formatTime(info.publishedAt) }}</span>
        </div>
        <div v-if="info.releaseName && info.releaseName !== 'v' + info.latestVersion" class="small muted">
          发布标题：{{ info.releaseName }}
        </div>
        <div class="row">
          <a
            v-if="info.asset"
            class="btn btn-primary"
            :href="info.asset.downloadUrl"
            target="_blank"
            rel="noopener noreferrer"
            @click.prevent="openExternal(info.asset!.downloadUrl)"
          >下载{{ isAndroid ? ' Android 安装包' : ' Windows 安装包' }}<span v-if="info.asset.size">（{{ formatBytes(info.asset.size) }}）</span></a>
          <a
            class="btn"
            :class="{ 'btn-primary': !info.asset }"
            :href="info.releaseUrl"
            target="_blank"
            rel="noopener noreferrer"
            @click.prevent="openExternal(info.releaseUrl)"
          >打开发布页面</a>
        </div>
        <div v-if="info.asset" class="small muted">
          文件名：<span class="mono">{{ info.asset.name }}</span> ·
          <template v-if="isAndroid">点击后由系统浏览器打开 GitHub 下载链接，下载 APK 后安装即可升级，本地书源、配置与已下载的图书会保留。</template>
          <template v-else>点击后由系统浏览器打开 GitHub 下载链接，下载完成后运行安装包即可覆盖升级，本地配置与已下载的图书会保留。</template>
        </div>
        <div v-else class="info-box small">该发布暂未附带可用的{{ isAndroid ? ' Android 安装包' : ' Windows 安装包' }}，可打开发布页面查看详情。</div>
        <div v-if="info.notes" class="notes-box">
          <div class="label">更新内容</div>
          <pre class="release-notes">{{ info.notes }}</pre>
        </div>
      </section>

      <section v-else class="card stack">
        <div class="row-between">
          <div class="row" style="gap: 10px">
            <h2>已是最新版本</h2>
            <span class="badge badge-ok">v{{ info.currentVersion }}</span>
          </div>
          <span class="small muted">检查时间 {{ formatTime(info.checkedAt) }}{{ info.cached ? '（缓存）' : '' }}</span>
        </div>
        <div class="ok-box">
          当前版本 v{{ info.currentVersion }} 已是最新（GitHub 最新发布：v{{ info.latestVersion || info.currentVersion }}）。
        </div>
        <div class="row">
          <a
            class="btn"
            :href="info.releaseUrl || info.releasePageUrl"
            target="_blank"
            rel="noopener noreferrer"
            @click.prevent="openExternal(info.releaseUrl || info.releasePageUrl)"
          >打开发布页面</a>
        </div>
      </section>
    </template>

    <section class="card notes">
      <h2>说明</h2>
      <ul>
        <li>检查更新由本地宿主请求 GitHub 公共接口 <span class="mono">/repos/{{ info?.repo || 'dawn-zeta/ebook' }}/releases/latest</span>，无需登录，也不会上传任何本地数据。</li>
        <li>结果在宿主机内存中缓存 5 分钟；点击「检查更新」会忽略缓存重新查询。</li>
        <li>如访问 GitHub 较慢或失败，可在「请求策略」的默认策略中配置代理后重试；点击下载会调用系统浏览器打开对应的安装包链接。</li>
        <li v-if="isAndroid">新的 Android 安装包为 APK，安装升级后本地书源、阅读进度与下载的图书保持不变。</li>
        <li v-else>新版本安装包为 Windows x64 安装程序（NSIS），覆盖安装后本地书源、阅读进度与下载的图书保持不变。</li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.page-head-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.update-card {
  border-color: #b9dccd;
  background: linear-gradient(180deg, #f6fbf8 0%, var(--card) 70%);
}

.version-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.version-line .arrow {
  color: var(--accent);
  font-weight: 700;
}

.notes-box {
  border-top: 1px solid var(--line-soft);
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.release-notes {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--line-soft);
  border-radius: 8px;
  background: #fbfaf6;
  color: var(--ink-soft);
  font-family: var(--font);
  font-size: 13px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 320px;
  overflow: auto;
}

.notes {
  margin-top: 14px;
}

.notes h2 {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 18px;
}

.notes ul {
  margin: 8px 0 0;
  padding-left: 20px;
  color: var(--ink-soft);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
</style>
