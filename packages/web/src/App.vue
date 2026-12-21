<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink, RouterView } from 'vue-router';
import { api, errorMessage, type BrowserAvailability } from './api';

const browser = ref<BrowserAvailability | null>(null);
const healthError = ref('');

onMounted(async () => {
  try {
    const data = await api<{ browser: BrowserAvailability }>('/api/health');
    browser.value = data.browser;
  } catch (err) {
    healthError.value = errorMessage(err);
  }
});
</script>

<template>
  <div class="app-shell">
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
      <div v-else-if="browser && !browser.available" class="warn-box banner">
        未检测到可用的系统浏览器：{{ browser.message }}。搜索中的门户源与登录窗口将不可用，可在「书源与登录」查看详情。
      </div>
      <RouterView />
    </main>
  </div>
</template>
