/**
 * 专法 Edge profile + CDP 原语（只服务头条潮自己的 profile 与端口，不碰其它插件或日常浏览器）。
 *
 * - 端口默认 9342（settings.edgePort），profile 目录默认 <dataDir>/edge-profile（settings.edgeProfileDir）。
 * - 只有登录 / 真实写 / 法户主动打开登录页才 ensureChannel 拉起 Edge；
 *   读状态法 channelVersion 只探端口，不拉起。
 * - 端口被非 Edge 浏览器占法时明确报错，不复法。
 * ============================================================================
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep, UA_DESKTOP } from './http.js';

export const MP_HOST = 'mp.toutiao.com';
export const LOGIN_URL = 'https://mp.toutiao.com/';

export class CdpError extends Error {
  constructor(message, detail, code) {
    super(message);
    this.name = 'CdpError';
    this.detail = detail;
    if (code) this.code = code;
  }
}

/** 在常见安装位置找 Edge（空 settings.edgeExe 时）；找不到返回 ''，由调法方报明确错误 */
export function findEdgeExe(explicit = '', deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const exists = deps.existsSyncImpl ?? existsSync;
  const list = [];
  if (String(explicit ?? '').trim()) list.push(String(explicit).trim());
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
    for (const r of roots) list.push(join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  } else if (platform === 'darwin') {
    list.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    list.push('/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge-beta');
  }
  for (const p of list) {
    try {
      if (exists(p)) return p;
    } catch {
      /* 探测失败继续 */
    }
  }
  return '';
}

/** 组装 Edge 启动参数：独立调试端口 + 独立 profile + 可选直开 URL */
export function buildEdgeArgs({ port = 9342, profileDir, url = '' } = {}) {
  if (!profileDir) throw new Error('buildEdgeArgs 需要 profileDir');
  const args = [
    `--remote-debugging-port=${Number(port) || 9342}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--hide-crash-restore-bubble',
    '--window-size=1280,920',
    '--new-window',
  ];
  if (url) args.push(String(url));
  return args;
}

/** 只探端口：返回 /json/version 或 null（不拉起浏览器、不抛错当离线） */
export async function channelVersion(port = 9342, { fetchImpl = fetch, timeoutMs = 1200 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://127.0.0.1:${Number(port) || 9342}/json/version`, { signal: ac.signal });
    if (!res.ok) return null;
    const j = await res.json();
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 是否是 Edge 在监听（Chromium 内核都带 /json/version，靠 Browser 串或 UA 区分） */
export function isEdgeVersion(version) {
  const s = `${String(version?.Browser ?? '')} ${String(version?.['User-Agent'] ?? '')}`;
  return /Edg\//i.test(s) || /Edge\//i.test(s);
}

/**
 * 确保专法 Edge 频道在线。
 * @returns {{port:number, version:object, launched:boolean}}
 */
export async function ensureChannel({
  port = 9342,
  profileDir,
  exe = '',
  url = '',
  timeoutMs = 15_000,
  fetchImpl = fetch,
  spawnImpl = spawn,
  deps = {},
} = {}) {
  const p = Number(port) || 9342;
  const cur = await channelVersion(p, { fetchImpl, timeoutMs: 1500 });
  if (cur) {
    if (!isEdgeVersion(cur)) {
      throw new CdpError(`端口 ${p} 被非 Edge 浏览器占法（${String(cur.Browser ?? '未知')}），拒绝复法；请改 edgePort 或关闭占法程序`, cur, 'PORT_BUSY_NOT_EDGE');
    }
    return { port: p, version: cur, launched: false };
  }
  if (!profileDir) throw new CdpError('缺 profileDir，无法启动专法 Edge', null, 'NO_PROFILE');
  const bin = findEdgeExe(exe, deps);
  if (!bin) throw new CdpError('找不到 Microsoft Edge 可执行文件（可在设置里填 edgeExe）', null, 'NO_EDGE');
  try {
    mkdirSync(profileDir, { recursive: true });
  } catch (e) {
    throw new CdpError(`无法创建专法 profile 目录：${e.message}`, null, 'PROFILE_DIR');
  }
  const args = buildEdgeArgs({ port: p, profileDir, url });
  let child;
  try {
    child = spawnImpl(bin, args, { detached: true, stdio: 'ignore', windowsHide: false });
    if (child && typeof child.unref === 'function') child.unref();
  } catch (e) {
    throw new CdpError(`启动 Edge 失败：${e.message}`, null, 'SPAWN_FAILED');
  }
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await sleep(350);
    const v = await channelVersion(p, { fetchImpl, timeoutMs: 1000 });
    if (v) {
      if (!isEdgeVersion(v)) {
        throw new CdpError(`端口 ${p} 启动后被非 Edge 浏览器占法（${String(v.Browser ?? '未知')}）`, v, 'PORT_BUSY_NOT_EDGE');
      }
      return { port: p, version: v, launched: true };
    }
  }
  throw new CdpError(`专法 Edge 启动超时（${timeoutMs / 1000}s 内端口 ${p} 未就绪）`, null, 'CHANNEL_TIMEOUT');
}

export async function listTargets(port = 9342, { fetchImpl = fetch, timeoutMs = 3000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://127.0.0.1:${Number(port) || 9342}/json/list`, { signal: ac.signal });
    if (!res.ok) throw new CdpError(`列页面失败：HTTP ${res.status}`);
    const j = await res.json();
    return Array.isArray(j) ? j : [];
  } catch (e) {
    if (e instanceof CdpError) throw e;
    throw new CdpError(`频道不可达（端口 ${port}）：${e?.message ?? e}`, null, 'CHANNEL_DOWN');
  } finally {
    clearTimeout(timer);
  }
}

export async function openTarget(port = 9342, url, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    // Chromium 新版 /json/new 需要 PUT
    const res = await fetchImpl(`http://127.0.0.1:${Number(port) || 9342}/json/new?url=${encodeURIComponent(url)}`, {
      method: 'PUT',
      signal: ac.signal,
    });
    if (!res.ok) throw new CdpError(`开新页失败：HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 一个 Cdp 实例一次只连一个页面（用法与上游参考实现相同，按头条潮需求重写）。
 */
export class Cdp {
  constructor({ port = 9342, timeout = 15_000, WebSocketImpl } = {}) {
    this.port = Number(port) || 9342;
    this.timeout = timeout;
    this.WebSocketImpl = WebSocketImpl ?? globalThis.WebSocket;
    this.ws = null;
    this.page = null;
    this._id = 0;
    this._pending = new Map();
  }

  get base() {
    return `http://127.0.0.1:${this.port}`;
  }

  async version() {
    const v = await channelVersion(this.port, { timeoutMs: Math.min(this.timeout, 2500) });
    if (!v) throw new CdpError(`专法 Edge 频道没开（端口 ${this.port} 不可达）`, null, 'CHANNEL_DOWN');
    return v;
  }

  async pages() {
    return listTargets(this.port);
  }

  async findPage(match) {
    const list = await this.pages();
    const key = String(match || '');
    return (list || []).find((p) => p.type === 'page' && (String(p.url || '').includes(key) || String(p.title || '').includes(key))) || null;
  }

  async openPage(url) {
    const page = await openTarget(this.port, url);
    await sleep(600);
    return page;
  }

  async connect(page) {
    if (this.ws && this.page && page && this.page.id === page.id) return this.ws;
    await this.close();
    if (!page || !page.webSocketDebuggerUrl) throw new CdpError('页面缺 webSocketDebuggerUrl，无法连接');
    this.page = page;
    const Ws = this.WebSocketImpl;
    if (typeof Ws !== 'function') throw new CdpError('当前 Node 没有 WebSocket，请使法 Node 22+');
    const ws = new Ws(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new CdpError('CDP 连接超时')), this.timeout);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new CdpError('CDP 连接失败'));
      };
    });
    this.ws = ws;
    ws.onmessage = (ev) => {
      let m;
      try {
        m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (m.id && this._pending.has(m.id)) {
        const p = this._pending.get(m.id);
        this._pending.delete(m.id);
        if (m.error) p.reject(new CdpError(m.error.message || 'CDP error', m.error));
        else p.resolve(m.result);
      }
    };
    ws.onclose = () => {
      for (const [, p] of this._pending) p.reject(new CdpError('CDP 连接已关闭'));
      this._pending.clear();
    };
    return ws;
  }

  send(method, params = {}) {
    if (!this.ws) return Promise.reject(new CdpError('还没连接页面'));
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new CdpError('CDP 超时：' + method));
      }, this.timeout);
      this._pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(new CdpError('CDP 发送失败：' + e.message));
      }
    });
  }

  async eval(page, expression) {
    await this.connect(page);
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (r && r.exceptionDetails) {
      const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text || '页面脚本抛错';
      throw new CdpError('页面脚本抛错：' + String(msg).slice(0, 200), r.exceptionDetails);
    }
    return r?.result?.value;
  }

  async navigate(page, url, waitMs = 1200) {
    await this.connect(page);
    await this.send('Page.enable');
    await this.send('Page.navigate', { url });
    await sleep(waitMs);
    return await this.eval(page, 'location.href');
  }

  async shot(page, outPath) {
    await this.connect(page);
    await this.send('Page.enable');
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(outPath, Buffer.from(r.data, 'base64'));
    return outPath;
  }

  /** 把本地文件塞进页面里的 file input（需要 DOM domain） */
  async setFiles(page, selector, files) {
    await this.connect(page);
    await this.send('DOM.enable');
    const doc = await this.send('DOM.getDocument', { depth: -1 });
    const q = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!q || !q.nodeId) throw new CdpError('找不到文件输入框：' + selector);
    await this.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files });
    return true;
  }

  async waitFor(page, expression, timeoutMs = 15_000, intervalMs = 400) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await this.eval(page, expression)) return true;
      await sleep(intervalMs);
    }
    throw new CdpError('等待页面条件超时：' + String(expression).slice(0, 120));
  }

  /** 读专法 profile 里全部 cookie（Network.getAllCookies，退回 Storage.getCookies） */
  async getAllCookies(page) {
    await this.connect(page);
    try {
      const r = await this.send('Network.getAllCookies', {});
      if (r && Array.isArray(r.cookies)) return r.cookies;
    } catch {
      /* 退回 Storage.getCookies */
    }
    const r2 = await this.send('Storage.getCookies', {});
    return Array.isArray(r2?.cookies) ? r2.cookies : [];
  }

  async close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
      this.page = null;
    }
  }
}

export { UA_DESKTOP };