<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink, RouterView } from 'vue-router';
import { api, errorMessage, type BrowserAvailability } from './api';

const browser = ref<BrowserAvailability | null>(null);
const platform = ref('');
const isMobile = ref(false);
const healthError = ref('');

onMounted(async () => {
  try {
    const data = await api<{ browser: BrowserAvailability; platform?: string; mobile?: boolean }>('/api/health');
    browser.value = data.browser;
    platform.value = data.platform ?? '';
    isMobile.value = Boolean(data.mobile) || data.platform === 'android';
  } catch (err) {
    healthError.value = errorMessage(err);
  }
});
</script>

<template>
  <div class="app-shell" :class="{ 'is-mobile': isMobile, 'is-android': platform === 'android' }">
    <header class="app-header">
      <div class="header-inner">
        <RouterLink to="/" class="brand">EBook <small>本地图书搜索与阅读</small></RouterLink>
        <nav class="nav">
          <RouterLink to="/" exact-active-class="router-link-active">搜索</RouterLink>
          <RouterLink to="/library">图书馆</RouterLink>
          <RouterLink to="/downloads">下载</RouterLink>
          <RouterLink to="/sources">书源与登录</RouterLink>
          <RouterLink to="/policy">请求策略</RouterLink>
          <RouterLink to="/backup">备份与恢复</RouterLink>
          <RouterLink to="/update">检查更新</RouterLink>
        </nav>
      </div>
    </header>
    <main class="app-main">
      <div v-if="healthError" class="error-box banner">本地服务连接失败：{{ healthError }}</div>
      <div v-else-if="platform === 'android'" class="info-box banner">
        Android 离线版：门户书源检索、浏览器登录和需要脚本渲染的在线阅读会跳过或提示；规则/插件书源、内置阅读与静态在线阅读不受影响。
      </div>
      <div v-else-if="browser && !browser.available" class="warn-box banner">
        未检测到可用的 Chromium 内核浏览器：门户书源检索、登录窗口和需要脚本渲染的在线阅读会跳过或给出提示；规则/插件书源、内置阅读与静态在线阅读不受影响。可安装任意 Chromium 内核浏览器，或在「书源与登录」页填写浏览器路径。
      </div>
      <RouterView />
    </main>
  </div>
</template>
