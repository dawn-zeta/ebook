import { spawn } from 'node:child_process';
import { SourceError } from './errors.ts';

const ALLOWED_PREFIXES = [
  'https://github.com/',
  'https://objects.githubusercontent.com/',
  'https://release-assets.githubusercontent.com/',
];

export function openExternalUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new SourceError('NOT_CONFIGURED', '缺少链接地址');
  const url = raw.trim();
  if (!url || url.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(url)) {
    throw new SourceError('NOT_CONFIGURED', '链接地址不合法');
  }
  if (!ALLOWED_PREFIXES.some((prefix) => url.startsWith(prefix))) {
    throw new SourceError('FORBIDDEN', '仅允许打开 GitHub 发布相关链接');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SourceError('NOT_CONFIGURED', '链接地址不合法');
  }
  if (parsed.protocol !== 'https:') throw new SourceError('FORBIDDEN', '仅允许打开 GitHub 发布相关链接');

  const target = parsed.href;
  const [command, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', target]]
      : process.platform === 'darwin'
        ? ['open', [target]]
        : ['xdg-open', [target]];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch (err) {
    throw new SourceError('NETWORK', `打开系统浏览器失败：${(err as Error).message}`);
  }
  return target;
}
