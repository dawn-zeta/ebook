<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  api,
  errorMessage,
  formatBytes,
  formatTime,
  type BackupExportResult,
  type BackupImportResult,
} from '../api';

const exportPassword = ref('');
const includeSessions = ref(false);
const exporting = ref(false);
const exportError = ref('');
const exportResult = ref<BackupExportResult | null>(null);
const exportDoneAt = ref<number>(0);

const importFile = ref<File | null>(null);
const importPassword = ref('');
const importing = ref(false);
const importError = ref('');
const importResult = ref<BackupImportResult | null>(null);

const fileName = computed(() => {
  if (!exportResult.value) return '';
  const parts = exportResult.value.file.split(/[\\/]/);
  return parts[parts.length - 1] || '';
});

const downloadUrl = computed(() => `/api/backup/file?name=${encodeURIComponent(fileName.value)}`);

function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  importFile.value = input.files && input.files.length > 0 ? input.files[0] : null;
  importError.value = '';
  importResult.value = null;
}

async function doExport() {
  exportError.value = '';
  exportResult.value = null;
  if (exportPassword.value.length > 0 && exportPassword.value.length < 6) {
    exportError.value = '备份密码至少需要 6 位（留空则导出未加密备份）';
    return;
  }
  exporting.value = true;
  try {
    const data = await api<{ backup: BackupExportResult }>('/api/backup/export', {
      method: 'POST',
      body: { password: exportPassword.value, includeSessions: includeSessions.value },
    });
    exportResult.value = data.backup;
    exportDoneAt.value = Date.now();
  } catch (err) {
    exportError.value = errorMessage(err);
  } finally {
    exporting.value = false;
  }
}

async function doImport() {
  importError.value = '';
  importResult.value = null;
  if (!importFile.value) {
    importError.value = '请先选择 .ebookbak 或 .json 备份文件';
    return;
  }
  importing.value = true;
  try {
    const text = await importFile.value.text();
    const data = await api<BackupImportResult>('/api/backup/import', {
      method: 'POST',
      body: { backup: text, password: importPassword.value },
    });
    importResult.value = data;
    importPassword.value = '';
  } catch (err) {
    importError.value = errorMessage(err);
  } finally {
    importing.value = false;
  }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>备份与恢复</h1>
        <div class="sub">
          导出/导入默认与书源请求策略、书源启停状态与阅读进度，可选包含会话（Cookie/令牌）。导出默认不加密（明文 JSON），填写至少 6 位密码后使用 scrypt + AES-256-GCM 加密。备份不包含电子书文件本身。
        </div>
      </div>
    </div>

    <div class="backup-grid">
      <section class="card stack">
        <h2>导出备份</h2>
        <div class="field">
          <label class="label" for="b-export-pw">备份密码（可选，至少 6 位）</label>
          <input id="b-export-pw" v-model="exportPassword" class="input" type="password" autocomplete="new-password" placeholder="留空导出未加密备份；填写则加密，请牢记密码" />
          <span class="hint">留空：导出可直接查看/编辑的明文 JSON；填写：导出 .ebookbak 加密文件，忘记密码无法恢复。</span>
        </div>
        <label class="check-row">
          <input v-model="includeSessions" type="checkbox" />
          <span>同时包含本机会话（Cookie / 令牌）</span>
        </label>
        <div v-if="includeSessions" class="warn-box small">
          会话相当于你的登录凭据，请妥善保管备份文件{{ exportPassword ? '与密码' : '' }}，不要发送给他人。{{ exportPassword ? '' : '当前未设置密码，会话将以明文写入备份文件。' }}备份文件不会上传到任何服务器。
        </div>
        <div class="row">
          <button class="btn btn-primary" :disabled="exporting" @click="doExport">
            {{ exporting ? '导出中…' : exportPassword ? '导出加密备份' : '导出明文备份' }}
          </button>
        </div>

        <div v-if="exportError" class="error-box">{{ exportError }}</div>

        <div v-if="exportResult" class="ok-box stack" style="gap: 6px">
          <div><strong>导出成功</strong>（{{ formatTime(exportDoneAt) }}）</div>
          <div class="small">
            文件：<span class="mono">{{ fileName }}</span> · 大小 {{ formatBytes(exportResult.bytes) }} · {{ exportResult.encrypted ? '已加密' : '未加密（明文）' }} · 图书进度 {{ exportResult.libraryCount }} 条 ·
            会话 {{ exportResult.sessionCount }} 个 · {{ exportResult.includesSessions ? '包含会话' : '不包含会话' }}
          </div>
          <div class="small">服务器保存位置：<span class="mono">{{ exportResult.relativeFile }}</span></div>
          <div class="row">
            <a class="btn btn-primary btn-sm" :href="downloadUrl" :download="fileName">下载备份文件到本机</a>
          </div>
          <div class="small muted">建议将下载的备份文件保存到安全位置；服务器端副本不会自动删除，可在 data/backups/ 中自行清理。</div>
        </div>
      </section>

      <section class="card stack">
        <h2>导入恢复</h2>
        <div class="field">
          <label class="label" for="b-import-file">选择备份文件（.ebookbak 加密备份 / .json 明文备份）</label>
          <input id="b-import-file" class="file-input" type="file" accept=".ebookbak,.json,application/json" @change="onFileChange" />
          <span v-if="importFile" class="hint">已选择：{{ importFile.name }}（{{ formatBytes(importFile.size) }}）</span>
        </div>
        <div class="field">
          <label class="label" for="b-import-pw">备份密码（仅加密备份需要）</label>
          <input id="b-import-pw" v-model="importPassword" class="input" type="password" autocomplete="off" placeholder="加密备份请输入导出时的密码；明文备份留空即可" />
        </div>
        <div class="row">
          <button class="btn btn-primary" :disabled="importing || !importFile" @click="doImport">
            {{ importing ? '导入中…' : '导入备份' }}
          </button>
        </div>

        <div v-if="importError" class="error-box">{{ importError }}</div>

        <div v-if="importResult" class="ok-box stack" style="gap: 6px">
          <div><strong>导入完成</strong>（备份导出于 {{ importResult.exportedAt }}）</div>
          <div class="small">
            请求策略：默认{{ importResult.policy ? '已更新' : '无变化' }} · 书源{{ importResult.sourcePolicies ? '已更新' : '无变化' }}
          </div>
          <div class="small">书源启停状态更新：{{ importResult.statesChanged }} 个</div>
          <div class="small">导入会话：{{ importResult.sessionsImported }} 个</div>
          <div class="small">合并阅读进度：{{ importResult.progressUpdated }} 条（跳过 {{ importResult.progressSkipped }} 条）</div>
        </div>
      </section>
    </div>

    <section class="card notes">
      <h2>备份说明</h2>
      <ul>
        <li>备份内容：默认请求策略与各书源独立请求策略、书源启用/停用状态、已下载图书的元数据与阅读进度、可选的本机会话（Cookie 与令牌）。旧备份缺少书源策略字段时仅恢复默认策略，不会清空当前书源策略。</li>
        <li>不包含：电子书文件本身。导入后仅对当前图书馆中已存在的图书合并阅读进度（较新的进度才会覆盖），不会自动下载电子书。</li>
        <li>导出格式：密码留空时生成明文 JSON（文件名以 <span class="mono">-plain.json</span> 结尾），不加密；填写至少 6 位密码时使用 scrypt（N=32768, r=8, p=1，随机 16 字节盐）派生 256 位密钥，AES-256-GCM（随机 12 字节 IV，带认证标签与附加认证数据）加密为 <span class="mono">.ebookbak</span>。</li>
        <li>导入时自动识别明文或加密格式；密码不会保存在任何地方，加密备份密码错误或文件被篡改时会统一提示解密失败。</li>
        <li>导入导出的接口仅监听本机 <span class="mono">127.0.0.1</span>，并校验请求来源。</li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.backup-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 14px;
  align-items: start;
}

.backup-grid h2,
.notes h2 {
  font-family: Georgia, 'Songti SC', 'SimSun', serif;
  font-size: 18px;
}

.check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.file-input {
  padding: 6px 8px;
  border: 1px dashed var(--line);
  border-radius: 8px;
  background: #fbfaf6;
  width: 100%;
}

.notes {
  margin-top: 14px;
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
