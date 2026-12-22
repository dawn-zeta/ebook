import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import { UPDATE_DIR } from './config.ts';
import { SourceError, toSourceError } from './errors.ts';
import type { HttpClient } from './http-client.ts';
import { checkForUpdate, type UpdateAsset, type UpdateInfo } from './update.ts';

export type UpdateDownloadStatus = 'idle' | 'downloading' | 'verifying' | 'done' | 'error';

export interface UpdateDownloadState {
  platform: string;
  status: UpdateDownloadStatus;
  version: string;
  assetName: string;
  bytes: number;
  totalBytes: number | null;
  percent: number;
  error: string | null;
  updatedAt: number;
  downloadedAt: number | null;
}

const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_UPDATE_BYTES = 512 * 1024 * 1024;
const INSTALL_SCRIPT_PREFIX = '.install-';

function idleState(): UpdateDownloadState {
  return {
    platform: 'desktop',
    status: 'idle',
    version: '',
    assetName: '',
    bytes: 0,
    totalBytes: null,
    percent: 0,
    error: null,
    updatedAt: Date.now(),
    downloadedAt: null,
  };
}

function percentOf(bytes: number, total: number | null): number {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((bytes / total) * 100)));
}

function safeInstallerName(raw: string): string {
  const name = path.basename(raw.trim());
  if (!name || !/^[A-Za-z0-9._-]+$/.test(name) || !/\.exe$/i.test(name)) {
    throw new SourceError('PARSE', '安装包文件名无效');
  }
  return name;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function batchEscape(text: string): string {
  return text.replace(/%/g, '%%');
}

function downloadErrorMessage(err: unknown): string {
  const se = toSourceError(err);
  const msg = se.message || '网络错误';
  if (/terminated|ECONNRESET|ECONNABORTED|socket hang up|fetch failed/i.test(msg)) {
    return '网络连接中断，请检查网络或在「请求策略」中配置代理后重试';
  }
  return msg;
}

function launchWindowsInstaller(installerPath: string, parentPid: number | null): void {
  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  for (const name of fs.readdirSync(UPDATE_DIR)) {
    if (name.startsWith(INSTALL_SCRIPT_PREFIX) && name.endsWith('.cmd')) {
      fs.rmSync(path.join(UPDATE_DIR, name), { force: true });
    }
  }
  const scriptPath = path.join(UPDATE_DIR, `${INSTALL_SCRIPT_PREFIX}${process.pid}-${Date.now()}.cmd`);
  const quotedInstaller = `"${batchEscape(installerPath)}"`;
  const lines = [
    '@echo off',
    'setlocal',
    `set "HOSTPID=${process.pid}"`,
    ...(parentPid ? [`set "PARENTPID=${parentPid}"`] : []),
    'set /a WAIT_COUNT=0',
    'if not defined PARENTPID goto noparent',
    'ping -n 2 127.0.0.1 >nul',
    'taskkill /PID %PARENTPID% >nul 2>&1',
    'ping -n 2 127.0.0.1 >nul',
    'taskkill /PID %PARENTPID% /F >nul 2>&1',
    ':wait_host',
    'set /a WAIT_COUNT+=1',
    'if %WAIT_COUNT% GEQ 25 goto launch',
    'tasklist /FI "PID eq %HOSTPID%" /NH 2>nul | findstr /C:"%HOSTPID%" >nul',
    'if errorlevel 1 goto launch',
    'ping -n 2 127.0.0.1 >nul',
    'goto wait_host',
    ':noparent',
    'ping -n 2 127.0.0.1 >nul',
    ':launch',
    `start "" /wait ${quotedInstaller} /S /R /UPDATE`,
    'del "%~f0" >nul 2>&1',
    '',
  ];
  fs.writeFileSync(scriptPath, lines.join('\r\n'), 'utf8');
  const child = spawn('cmd.exe', ['/d', '/c', scriptPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
}

export class UpdateUpdater {
  private http: HttpClient;
  private state: UpdateDownloadState = idleState();
  private active: Promise<void> | null = null;
  private installing = false;
  private filePath: string | null = null;
  private asset: UpdateAsset | null = null;
  private info: UpdateInfo | null = null;
  private parentPid: number | null;

  constructor(http: HttpClient) {
    this.http = http;
    this.parentPid = process.env.EBOOK_PARENT_PIPE === '1' && process.ppid > 0 ? process.ppid : null;
  }

  remember(info: UpdateInfo): void {
    this.info = info;
  }

  getState(): UpdateDownloadState {
    return { ...this.state };
  }

  async startDownload(): Promise<UpdateDownloadState> {
    if (this.active) return this.getState();
    if (process.platform !== 'win32') {
      throw new SourceError('UNSUPPORTED', '当前系统暂不支持应用内下载安装');
    }
    const remembered = this.info;
    const info =
      remembered && remembered.hasRelease && remembered.asset
        ? remembered
        : await checkForUpdate(this.http, false);
    if (!info.hasRelease) {
      throw new SourceError('NOT_CONFIGURED', '仓库还没有发布任何版本');
    }
    const asset = info.asset;
    if (!asset) {
      throw new SourceError('NOT_CONFIGURED', '该发布暂未附带可用的 Windows 安装包');
    }
    const fileName = safeInstallerName(asset.name);
    const dest = path.join(UPDATE_DIR, fileName);
    this.asset = asset;
    this.filePath = dest;
    this.installing = false;
    this.state = {
      platform: 'desktop',
      status: 'downloading',
      version: info.latestVersion,
      assetName: asset.name,
      bytes: 0,
      totalBytes: asset.size,
      percent: 0,
      error: null,
      updatedAt: Date.now(),
      downloadedAt: null,
    };
    const task = this.runDownload(asset, info.latestVersion, dest).finally(() => {
      if (this.active === task) this.active = null;
    });
    this.active = task;
    return this.getState();
  }

  private setState(patch: Partial<UpdateDownloadState>): void {
    this.state = { ...this.state, ...patch, updatedAt: Date.now() };
  }

  private async runDownload(asset: UpdateAsset, version: string, dest: string): Promise<void> {
    try {
      if (existsSync(dest)) {
        const stat = await fs.promises.stat(dest);
        if (!asset.size || stat.size === asset.size) {
          this.setState({ status: 'verifying', bytes: stat.size, totalBytes: asset.size ?? stat.size, percent: 100 });
          const existingHash = await sha256File(dest);
          if (!asset.sha256 || existingHash === asset.sha256) {
            this.setState({
              status: 'done',
              bytes: stat.size,
              totalBytes: stat.size,
              percent: 100,
              error: null,
              downloadedAt: Date.now(),
            });
            return;
          }
        }
        await fs.promises.rm(dest, { force: true });
      }
      await fs.promises.mkdir(UPDATE_DIR, { recursive: true });
      this.setState({
        status: 'downloading',
        version,
        assetName: asset.name,
        bytes: 0,
        totalBytes: asset.size,
        percent: 0,
        error: null,
        downloadedAt: null,
      });
      const result = await this.http.download(
        { id: 'update-download', rps: 2, proxy: 'default' },
        asset.downloadUrl,
        dest,
        {
          headers: { Accept: 'application/octet-stream' },
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          maxBytes: MAX_UPDATE_BYTES,
          onProgress: (received, total) => {
            const totalBytes = total ?? asset.size ?? null;
            this.setState({
              status: 'downloading',
              bytes: received,
              totalBytes,
              percent: percentOf(received, totalBytes),
            });
          },
        },
      );
      if (asset.size && result.bytes !== asset.size) {
        await fs.promises.rm(dest, { force: true });
        throw new SourceError(
          'PARSE',
          `安装包大小与发布信息不一致（预期 ${asset.size} 字节，实际 ${result.bytes} 字节）`,
        );
      }
      this.setState({ status: 'verifying', bytes: result.bytes, totalBytes: result.bytes, percent: 100, error: null });
      const hash = await sha256File(dest);
      if (asset.sha256 && hash !== asset.sha256) {
        await fs.promises.rm(dest, { force: true });
        throw new SourceError('PARSE', '安装包 SHA-256 校验失败，请重新下载');
      }
      this.setState({
        status: 'done',
        bytes: result.bytes,
        totalBytes: result.bytes,
        percent: 100,
        error: null,
        downloadedAt: Date.now(),
      });
    } catch (err) {
      await fs.promises.rm(`${dest}.part`, { force: true }).catch(() => {});
      this.setState({ status: 'error', error: `下载安装包失败：${downloadErrorMessage(err)}` });
    }
  }

  async install(): Promise<{ installing: boolean; message: string }> {
    if (process.platform !== 'win32') {
      throw new SourceError('UNSUPPORTED', '当前系统暂不支持应用内安装');
    }
    if (this.installing) {
      throw new SourceError('NOT_CONFIGURED', '安装程序已启动，请稍候');
    }
    const asset = this.asset;
    const file = this.filePath;
    if (this.state.status !== 'done' || !asset || !file) {
      throw new SourceError('NOT_CONFIGURED', '请先下载并校验安装包');
    }
    if (!existsSync(file)) {
      this.setState({ status: 'error', error: '安装包文件已不存在，请重新下载', downloadedAt: null });
      throw new SourceError('NOT_FOUND', '安装包文件已不存在，请重新下载');
    }
    const stat = await fs.promises.stat(file);
    if ((asset.size && stat.size !== asset.size) || asset.name !== safeInstallerName(asset.name)) {
      this.setState({ status: 'error', error: '安装包文件校验失败，请重新下载', downloadedAt: null });
      throw new SourceError('PARSE', '安装包文件校验失败，请重新下载');
    }
    if (asset.sha256) {
      const hash = await sha256File(file);
      if (hash !== asset.sha256) {
        await fs.promises.rm(file, { force: true }).catch(() => {});
        this.setState({ status: 'error', error: '安装包文件校验失败，请重新下载', downloadedAt: null });
        throw new SourceError('PARSE', '安装包文件校验失败，请重新下载');
      }
    }
    this.installing = true;
    launchWindowsInstaller(file, this.parentPid);
    return { installing: true, message: '安装程序即将关闭当前应用并完成覆盖安装，安装完成后会自动重启' };
  }
}
