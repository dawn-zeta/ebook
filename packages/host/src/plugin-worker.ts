import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { newAsyncContext, shouldInterruptAfterDeadline, type QuickJSAsyncContext } from 'quickjs-emscripten';
import type { SourceManifest } from '../../sdk/src/index.ts';

interface InitParams {
  manifest: SourceManifest;
  pluginDir: string;
}

interface HttpPayload {
  method: string;
  url: string;
  opts: Record<string, unknown>;
}

let vm: QuickJSAsyncContext | null = null;
let manifest: SourceManifest | null = null;
let sourceReady = false;
let httpSeq = 1;
const pendingHttp = new Map<number, (msg: Record<string, unknown>) => void>();

function send(message: Record<string, unknown>): void {
  process.send?.(message);
}

function rpcHttp(payload: HttpPayload): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const id = httpSeq++;
    pendingHttp.set(id, resolve);
    send({ type: 'http-request', id, ...payload });
  });
}

function vmErrorText(vmCtx: QuickJSAsyncContext, handle: unknown): string {
  try {
    const dumped = vmCtx.dump(handle as never);
    if (typeof dumped === 'string') return dumped;
    if (dumped && typeof dumped === 'object') {
      const d = dumped as { message?: string; stack?: string; name?: string };
      return d.stack || d.message || d.name || JSON.stringify(dumped);
    }
    return String(dumped);
  } catch {
    return '未知 QuickJS 错误';
  }
}

async function evalScript(code: string, filename: string, timeoutMs: number): Promise<void> {
  if (!vm) throw new Error('QuickJS 尚未初始化');
  vm.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + timeoutMs));
  try {
    const result = await vm.evalCodeAsync(code, filename);
    if (result.error) {
      const text = vmErrorText(vm, result.error);
      result.error.dispose();
      throw new Error(text);
    }
    result.value.dispose();
  } finally {
    vm.runtime.removeInterruptHandler();
  }
}

function readOut(): unknown {
  if (!vm) return null;
  const handle = vm.getProp(vm.global, '__ebook_out');
  let raw: string | undefined;
  try {
    const dumped = vm.dump(handle);
    if (typeof dumped === 'string') raw = dumped;
  } finally {
    handle.dispose();
  }
  if (!raw) return null;
  return JSON.parse(raw);
}

type PendingJobExec = (rt: number, maxJobs: number, ctxPtrOut: number, dummy: string) => number | Promise<number>;

interface AsyncRuntimeInternals {
  module: {
    cwrap(name: string, returnType: string, argTypes: string[]): PendingJobExec;
    HEAPU8: Uint8Array;
  };
  ffi: {
    QTS_FreeValuePointerRuntime(rt: number, ptr: number): void;
  };
  rt: { value: number };
  memory: {
    newMutablePointerArray(length: number): { value: { ptr: number }; dispose(): void };
  };
  contextMap: Map<number, QuickJSAsyncContext>;
  newContext(options: { contextPointer: number }): QuickJSAsyncContext;
}

let pendingJobExec: PendingJobExec | null = null;

async function executePendingJobAsync(): Promise<number> {
  if (!vm) throw new Error('QuickJS 尚未初始化');
  const runtime = vm.runtime as unknown as AsyncRuntimeInternals;
  if (!pendingJobExec) {
    pendingJobExec = runtime.module.cwrap('QTS_ExecutePendingJob', 'number', ['number', 'number', 'number', 'string']);
  }
  const out = runtime.memory.newMutablePointerArray(1);
  try {
    const outPtr = out.value.ptr;
    const valuePtr = await pendingJobExec(runtime.rt.value, -1, outPtr, '');
    // 挂起期间 WASM 可能扩容，旧视图会失效，必须用新的视图读取。
    const ctxPtr = new Int32Array(runtime.module.HEAPU8.buffer, outPtr, 1)[0];
    if (!ctxPtr) {
      runtime.ffi.QTS_FreeValuePointerRuntime(runtime.rt.value, valuePtr);
      return 0;
    }
    const context = runtime.contextMap.get(ctxPtr) ?? runtime.newContext({ contextPointer: ctxPtr });
    const memory = (context as unknown as { getMemory(rt: number): { heapValueHandle(ptr: number): ReturnType<QuickJSAsyncContext['getProp']> } }).getMemory(runtime.rt.value);
    const resultValue = memory.heapValueHandle(valuePtr);
    if (context.typeof(resultValue) === 'number') {
      const executed = context.getNumber(resultValue);
      resultValue.dispose();
      return executed;
    }
    const text = vmErrorText(context, resultValue);
    resultValue.dispose();
    throw new Error(text);
  } finally {
    out.dispose();
  }
}

async function drainOutput(deadline: number): Promise<unknown> {
  if (!vm) throw new Error('QuickJS 尚未初始化');
  while (Date.now() < deadline) {
    let executed = 0;
    try {
      executed = await executePendingJobAsync();
    } catch (err) {
      throw new Error(`插件异步任务异常：${(err as Error).message || String(err)}`);
    }
    const out = readOut();
    if (out !== null && out !== undefined) return out;
    if (executed === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('插件执行超时未返回结果');
}

async function runAndWait(code: string, filename: string, timeoutMs: number): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  if (!vm) throw new Error('QuickJS 尚未初始化');
  vm.runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  try {
    const result = await vm.evalCodeAsync(code, filename);
    if (result.error) {
      const text = vmErrorText(vm, result.error);
      result.error.dispose();
      throw new Error(text);
    }
    result.value.dispose();
    return await drainOutput(deadline);
  } finally {
    vm.runtime.removeInterruptHandler();
  }
}

async function initPlugin(params: InitParams): Promise<{ readOnline: boolean; resolveDownload: boolean }> {
  manifest = params.manifest;
  const entry = path.resolve(params.pluginDir, params.manifest.entry || 'index.ts');
  if (!fs.existsSync(entry)) throw new Error(`插件入口不存在：${entry}`);

  const build = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'neutral',
    target: 'es2022',
    logLevel: 'silent',
    absWorkingDir: params.pluginDir,
  });
  const bundled = build.outputFiles[0]?.text;
  if (!bundled) throw new Error('插件入口编译失败');

  vm = await newAsyncContext();
  vm.runtime.setMemoryLimit(64 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);

  const httpFn = vm.newAsyncifiedFunction('__ebook_http', async (methodHandle, urlHandle, optsHandle) => {
    const method = vm!.getString(methodHandle);
    const url = vm!.getString(urlHandle);
    const optsRaw = vm!.getString(optsHandle);
    let opts: Record<string, unknown> = {};
    try {
      opts = JSON.parse(optsRaw || '{}') as Record<string, unknown>;
    } catch {
      opts = {};
    }
    const response = await rpcHttp({ method, url, opts });
    return vm!.newString(JSON.stringify(response));
  });
  vm.setProp(vm.global, '__ebook_http', httpFn);
  httpFn.dispose();

  const logFn = vm.newFunction('__ebook_log', (levelHandle, msgHandle) => {
    const level = vm!.getString(levelHandle);
    const message = vm!.getString(msgHandle);
    send({ type: 'log', level, message });
  });
  vm.setProp(vm.global, '__ebook_log', logFn);
  logFn.dispose();

  const infoFn = vm.newFunction('__ebook_info', () => {
    const payload = JSON.stringify({
      sourceId: manifest?.id ?? '',
      config: {},
    });
    return vm!.newString(payload);
  });
  vm.setProp(vm.global, '__ebook_info', infoFn);
  infoFn.dispose();

  const prelude = `
globalThis.__ebook_ctx = {
  sourceId: ${JSON.stringify(manifest.id)},
  config: JSON.parse(__ebook_info()).config,
  log: {
    info(m) { __ebook_log('info', String(m)); },
    warn(m) { __ebook_log('warn', String(m)); },
    error(m) { __ebook_log('error', String(m)); },
  },
  http: {
    async request(method, url, opts) {
      const r = JSON.parse(__ebook_http(String(method), String(url), JSON.stringify(opts || {})));
      if (!r.ok) {
        const err = new Error((r.error && r.error.message) || '请求失败');
        err.code = r.error && r.error.code;
        err.status = r.error && r.error.status;
        throw err;
      }
      return r.value;
    },
    get(url, opts) { return this.request('GET', url, opts); },
    post(url, body, opts) { return this.request('POST', url, Object.assign({}, opts || {}, { body: body == null ? '' : String(body) })); },
    async getJson(url, opts) { const r = await this.get(url, opts); return JSON.parse(r.body); },
    async getText(url, opts) { const r = await this.get(url, opts); return r.body; },
  },
};
(function () {
  const module = { exports: {} };
  const exports = module.exports;
  const require = function (name) {
    throw new Error('插件运行在 QuickJS 沙箱中，不支持 require("' + name + '")，网络请求请使用 ctx.http');
  };
  ${bundled}
  const factory = module.exports && (module.exports.default || module.exports);
  if (typeof factory !== 'function') {
    throw new Error('插件入口必须 export default function createSource(ctx)');
  }
  globalThis.__ebook_factory = factory;
})();
`;
  await evalScript(prelude, 'plugin-init.js', 5000);

  const boot = `
globalThis.__ebook_out = undefined;
(async () => {
  try {
    const src = await globalThis.__ebook_factory(globalThis.__ebook_ctx);
    if (!src || typeof src.search !== 'function') throw new Error('createSource 必须返回包含 search() 的对象');
    globalThis.__ebook_source = src;
    globalThis.__ebook_out = JSON.stringify({
      ok: true,
      value: { readOnline: typeof src.readOnline === 'function', resolveDownload: typeof src.resolveDownload === 'function' },
    });
  } catch (e) {
    globalThis.__ebook_out = JSON.stringify({ ok: false, error: { code: (e && e.code) || undefined, message: String((e && e.message) || e) } });
  }
})();
`;
  const out = (await runAndWait(boot, 'plugin-boot.js', 8000)) as
    | { ok?: boolean; value?: { readOnline?: boolean; resolveDownload?: boolean }; error?: { message?: string } }
    | null;
  if (!out || !out.ok) {
    throw new Error(out?.error?.message || '插件 createSource 初始化失败');
  }
  sourceReady = true;
  return { readOnline: out.value?.readOnline === true, resolveDownload: out.value?.resolveDownload === true };
}

async function callSource(method: string, params: Record<string, unknown>, timeoutMs = 20000): Promise<unknown> {
  if (!vm || !sourceReady) throw new Error('插件尚未初始化');
  const argsJson = JSON.stringify(params ?? {}).replace(/\u2028|\u2029/g, '');
  const code = `
globalThis.__ebook_out = undefined;
(async () => {
  try {
    const __args = ${argsJson};
    const __src = globalThis.__ebook_source;
    let __r;
    if (${JSON.stringify(method)} === 'search') {
      __r = await __src.search(__args);
    } else if (${JSON.stringify(method)} === 'readOnline') {
      if (typeof __src.readOnline !== 'function') throw new Error('插件未实现 readOnline');
      __r = await __src.readOnline({ url: String(__args.url || ''), refresh: __args.refresh === true });
    } else if (${JSON.stringify(method)} === 'resolveDownload') {
      if (typeof __src.resolveDownload !== 'function') throw new Error('插件未实现 resolveDownload');
      __r = await __src.resolveDownload(__args.bookId, __args.format);
    } else if (${JSON.stringify(method)} === 'verifySession') {
      __r = typeof __src.verifySession === 'function' ? await __src.verifySession() : { loggedIn: false, message: '插件未实现 verifySession' };
    } else {
      throw new Error('未知的插件方法：' + ${JSON.stringify(method)});
    }
    globalThis.__ebook_out = JSON.stringify({ ok: true, value: __r === undefined ? null : __r });
  } catch (e) {
    globalThis.__ebook_out = JSON.stringify({ ok: false, error: { code: (e && e.code) || undefined, message: String((e && e.message) || e) } });
  }
})();
`;
  const out = (await runAndWait(code, `plugin-${method}.js`, timeoutMs)) as
    | { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
    | null;
  if (!out) {
    throw new Error('插件执行未返回结果');
  }
  if (!out.ok) {
    const err = new Error(out.error?.message || '插件执行失败') as Error & { code?: string };
    err.code = out.error?.code;
    throw err;
  }
  return out.value;
}

process.on('message', (raw: unknown) => {
  const msg = raw as Record<string, unknown>;
  if (msg.type === 'http-result') {
    const resolver = pendingHttp.get(msg.id as number);
    if (resolver) {
      pendingHttp.delete(msg.id as number);
      resolver(msg);
    }
    return;
  }
  if (msg.type === 'call') {
    const id = msg.id as number;
    const method = msg.method as string;
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const rawTimeout = Number(msg.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(120000, Math.max(1000, rawTimeout)) : undefined;
    const handle = async () => {
      if (method === 'init') {
        return await initPlugin(params as unknown as InitParams);
      }
      return await callSource(method, params, timeoutMs);
    };
    handle()
      .then((value) => send({ type: 'result', id, ok: true, value }))
      .catch((err: unknown) => {
        const e = err as { code?: string; message?: string };
        send({ type: 'result', id, ok: false, error: { code: e?.code, message: e?.message || String(err) } });
      });
  }
});

process.on('disconnect', () => {
  process.exit(0);
});
