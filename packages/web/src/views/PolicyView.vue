<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api, errorMessage, type Policy } from '../api';

const form = ref<Policy | null>(null);
const loading = ref(true);
const saving = ref(false);
const error = ref('');
const savedMsg = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const data = await api<{ policy: Policy }>('/api/policy');
    form.value = data.policy;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!form.value) return;
  saving.value = true;
  error.value = '';
  savedMsg.value = '';
  try {
    const data = await api<{ policy: Policy }>('/api/policy', {
      method: 'PUT',
      body: {
        userAgent: form.value.userAgent,
        defaultRps: Number(form.value.defaultRps),
        requestTimeoutMs: Number(form.value.requestTimeoutMs),
        cacheTtlMs: Number(form.value.cacheTtlMs),
        maxRetries: Number(form.value.maxRetries),
        proxy: form.value.proxy,
      },
    });
    form.value = data.policy;
    savedMsg.value = '策略已保存，新请求立即生效。';
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>请求策略</h1>
        <div class="sub">
          统一控制所有书源的访问节奏与网络设置：每主机限速与抖动、超时、重试退避、缓存、User-Agent、代理、风控识别与分级冷却。
        </div>
      </div>
      <button class="btn" :disabled="loading" @click="load">重新读取</button>
    </div>

    <div v-if="error" class="error-box banner">{{ error }}</div>
    <div v-if="savedMsg" class="ok-box banner">{{ savedMsg }}</div>

    <div v-if="loading && !form" class="card loading-card">
      <span class="spin"></span> 正在加载策略…
    </div>

    <form v-else-if="form" class="card policy-form" @submit.prevent="save">
      <div class="field">
        <label class="label" for="p-ua">User-Agent</label>
        <input id="p-ua" v-model="form.userAgent" class="input" maxlength="200" placeholder="浏览器 User-Agent" />
        <span class="hint">默认使用常见桌面浏览器 UA（长度 1–200 字符）。</span>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="label" for="p-rps">每主机默认限速（请求/秒）</label>
          <input id="p-rps" v-model.number="form.defaultRps" class="input" type="number" min="0.1" max="20" step="0.1" />
          <span class="hint">未单独配置 rateLimit 的书源使用该值；实际请求会附加随机抖动并串行排队，范围 0.1–20。</span>
        </div>

        <div class="field">
          <label class="label" for="p-retries">最大重试次数</label>
          <input id="p-retries" v-model.number="form.maxRetries" class="input" type="number" min="0" max="5" step="1" />
          <span class="hint">仅对网络错误与 408/500/502/503/504 退避重试；超时、登录、风控不重试，范围 0–5。</span>
        </div>

        <div class="field">
          <label class="label" for="p-timeout">请求超时（毫秒）</label>
          <input id="p-timeout" v-model.number="form.requestTimeoutMs" class="input" type="number" min="2000" max="120000" step="500" />
          <span class="hint">普通页面/接口请求超时，范围 2000–120000 毫秒；下载任务单独使用更长的超时。</span>
        </div>

        <div class="field">
          <label class="label" for="p-cache">响应缓存时间（毫秒）</label>
          <input id="p-cache" v-model.number="form.cacheTtlMs" class="input" type="number" min="0" max="86400000" step="60000" />
          <span class="hint">同一请求在该时间内复用缓存（最多 24 小时）；填 0 关闭缓存。</span>
        </div>
      </div>

      <div class="field">
        <label class="label" for="p-proxy">网络代理（可选）</label>
        <input id="p-proxy" v-model="form.proxy" class="input" placeholder="例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080，留空直连" />
        <span class="hint">支持 http://、https://、socks5://、socks5h://；留空表示直连。代理仅影响本软件的请求，不会修改系统设置。</span>
      </div>

      <div class="info-box small">
        安全说明：所有请求默认禁止访问内网/回环地址，防止 SSRF；重定向逐跳校验，跨域跳转会剥离 Cookie 与 Authorization 等凭据；
        识别到验证码、登录页或限流（429/403/503 等）时自动进入冷却并提示，不会自动破解验证码或绕过风控。
      </div>

      <div class="row">
        <button class="btn btn-primary" type="submit" :disabled="saving">{{ saving ? '保存中…' : '保存策略' }}</button>
        <button class="btn" type="button" :disabled="saving" @click="load">放弃修改</button>
      </div>
    </form>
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

.policy-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 860px;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 14px;
}
</style>
