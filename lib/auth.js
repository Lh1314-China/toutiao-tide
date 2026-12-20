/**
 * 头条登录/会话层（专用 Edge profile + CDP 只读探针）。
 *
 * 规矩：
 *   - cookie 只在内存里：经 CDP Network.getAllCookies 现读、只取 toutiao.com 域，
 *     内存缓存 15 秒，不落盘、不回显、不进日志或错误。
 *   - 探测不主动拉起浏览器；只有 openLogin / 真实写 / 用户主动操作才 ensureChannel。
 *   - 未登录/频道未开/端口被占 都如实返回，不冒充成功。
 * ============================================================================
 */
import { Cdp, CdpError, channelVersion, ensureChannel, isEdgeVersion, LOGIN_URL, MP_HOST } from './cdp.js';
import { judgeLogin, selectToutiaoCookies, cookieHeader, LOGIN_COOKIE } from './cookies.js';

export const LOGIN_CACHE_MS = 15_000;

export class ToutiaoAuth {
  /**
   * @param {object} o
   * @param {() => object} o.settings provider（每次现读，端口/路径改了立刻生效）
   * @param {string} o.profileDir 专用 profile 目录（由调用方按 dataDir 解析）
   * @param {Function} [o.cdpFactory] (opts) => Cdp，测试注入
   * @param {Function} [o.fetchImpl]
   * @param {Function} [o.channelVersionImpl]
   * @param {Function} [o.ensureChannelImpl]
   * @param {Function} [o.now]
   */
  constructor({ settings, profileDir, cdpFactory, fetchImpl, channelVersionImpl, ensureChannelImpl, now } = {}) {
    this._settings = typeof settings === 'function' ? settings : () => settings || {};
    this._profileDir = profileDir || '';
    this._cdpFactory = cdpFactory || ((opts) => new Cdp(opts));
    this._fetch = fetchImpl || fetch;
    this._channelVersion = channelVersionImpl || ((port) => channelVersion(port, { fetchImpl: this._fetch }));
    this._ensureChannel = ensureChannelImpl || ((o) => ensureChannel({ ...o, fetchImpl: this._fetch }));
    this._now = now || (() => Date.now());
    this._cache = null; // {at, value}：只存摘要
    this._cookies = []; // 只在内存里的 cookie（含值），给请求头用
    this._cookiesAt = 0;
  }

  /** 当前设置里的端口与 profile */
  cfg() {
    const s = this._settings() || {};
    const port = Number(s.edgePort) || 9342;
    const defProfile = typeof this._profileDir === 'function' ? this._profileDir() : this._profileDir;
    const profileDir = String(s.edgeProfileDir || '').trim() || String(defProfile || '');
    const exe = String(s.edgeExe || '').trim();
    return { port, profileDir, exe };
  }

  /** 只探端口，不拉起 */
  async channel() {
    const { port } = this.cfg();
    let version = null;
    try {
      version = await this._channelVersion(port);
    } catch {
      version = null;
    }
    if (!version) return { up: false, port, edge: false, browser: '' };
    return { up: true, port, edge: isEdgeVersion(version), browser: String(version.Browser ?? '') };
  }

  _invalidate() {
    this._cache = null;
    this._cookies = [];
    this._cookiesAt = 0;
  }

  /** 打开专用 Edge 并进入头条号首页（未登录会自己跳到登录页）；不替用户登录 */
  async openLogin() {
    const { port, profileDir, exe } = this.cfg();
    if (!profileDir) throw new CdpError('缺专用 profile 目录', null, 'NO_PROFILE');
    const r = await this._ensureChannel({ port, profileDir, exe, url: LOGIN_URL });
    this._invalidate();
    return {
      ok: true,
      port: r.port,
      launched: Boolean(r.launched),
      url: LOGIN_URL,
      message: '已打开专用 Edge（独立 profile 与端口）。请在窗口里完成登录，然后回来点「刷新登录状态」。',
    };
  }

  /**
   * 确保频道在线（仅主动操作/真实写时调用）
   */
  async ensure() {
    const { port, profileDir, exe } = this.cfg();
    const r = await this._ensureChannel({ port, profileDir, exe, url: '' });
    return { port: r.port, launched: Boolean(r.launched), version: r.version };
  }

  /** 从一个页面目标读全部 cookie；没有页面就开 about:blank */
  async _readCookiesVia(cdp, { createPage = true } = {}) {
    let pages = [];
    try {
      pages = await cdp.pages();
    } catch {
      pages = [];
    }
    let page = (pages || []).find((p) => p.type === 'page' && String(p.url || '').includes('toutiao.com'));
    if (!page) page = (pages || []).find((p) => p.type === 'page');
    if (!page) {
      if (!createPage) return [];
      page = await cdp.openPage('about:blank');
    }
    const all = await cdp.getAllCookies(page);
    return selectToutiaoCookies(all);
  }

  /**
   * 登录探测。launch=false 时绝不拉起浏览器；频道没开返回 unknown。
   * @returns {{login:boolean, unknown?:boolean, channelUp:boolean, port:number, sessionPresent?:boolean,
   *            cookieCount?:number, cookieNames?:string[], message?:string, checkedAt:string}}
   */
  async status({ launch = false, force = false } = {}) {
    const t = this._now();
    if (!force && this._cache && t - this._cache.at < LOGIN_CACHE_MS) return this._cache.value;
    const { port } = this.cfg();
    const checkedAt = new Date(t).toISOString();
    let ch = await this.channel();
    if (!ch.up && launch) {
      await this.ensure();
      ch = await this.channel();
    }
    if (!ch.up) {
      const value = {
        login: false,
        unknown: true,
        channelUp: false,
        port,
        message: `专用 Edge 未开启（端口 ${port}）；登录探测不主动拉起浏览器，请点「打开登录页」后再刷新`,
        checkedAt,
      };
      this._cache = { at: t, value };
      return value;
    }
    if (!ch.edge) {
      const value = {
        login: false,
        unknown: true,
        channelUp: true,
        port,
        message: `端口 ${port} 被非 Edge 浏览器占用（${ch.browser || '未知'}）；请改 edgePort 或关闭占用程序`,
        checkedAt,
      };
      this._cache = { at: t, value };
      return value;
    }
    const cdp = this._cdpFactory({ port });
    try {
      const cookies = await this._readCookiesVia(cdp, { createPage: true });
      this._cookies = cookies;
      this._cookiesAt = t;
      const j = judgeLogin(cookies);
      const value = {
        login: j.login,
        channelUp: true,
        port,
        sessionPresent: j.sessionPresent,
        cookieCount: j.cookieCount,
        cookieNames: j.cookieNames,
        loginCookie: LOGIN_COOKIE,
        message: j.login ? '已检测到头条登录 cookie（值不显示）' : '专用 Edge 在线但未检测到登录 cookie；请点「打开登录页」登录',
        checkedAt,
      };
      this._cache = { at: t, value };
      return value;
    } catch (e) {
      const value = {
        login: false,
        unknown: true,
        channelUp: true,
        port,
        message: `读专用 Edge cookie 失败：${String(e?.message ?? e).slice(0, 160)}`,
        checkedAt,
      };
      this._cache = { at: t, value };
      return value;
    } finally {
      await cdp.close().catch(() => {});
    }
  }

  /** 仅供 API 层拼请求头：内存里的 cookie 头（不落盘、不外传）；拿不到返回 '' */
  async cookieHeader({ force = false } = {}) {
    const t = this._now();
    if (force || !this._cookies.length || t - this._cookiesAt >= LOGIN_CACHE_MS) {
      await this.status({ launch: false, force: true });
    }
    return cookieHeader(this._cookies);
  }

  async requireLogin({ launch = false } = {}) {
    const st = await this.status({ launch });
    if (!st.login) {
      const err = new Error(st.message || '头条未登录：请先在专用 Edge 打开登录页并登录');
      err.code = 'LOGIN_REQUIRED';
      err.status = 401;
      throw err;
    }
    return st;
  }

  /** 在频道已在线时拿一个页面目标并交给 fn(cdp, page)；频道没开直接抛 CHANNEL_DOWN（不拉起） */
  async withPage(fn, { launch = false, preferUrl = '' } = {}) {
    const { port } = this.cfg();
    let ch = await this.channel();
    if (!ch.up && launch) {
      await this.ensure();
      ch = await this.channel();
    }
    if (!ch.up) throw new CdpError(`专用 Edge 未开启（端口 ${port}），请先打开登录页/启动频道`, null, 'CHANNEL_DOWN');
    if (!ch.edge) throw new CdpError(`端口 ${port} 被非 Edge 浏览器占用`, null, 'PORT_BUSY_NOT_EDGE');
    const cdp = this._cdpFactory({ port });
    try {
      let pages = await cdp.pages();
      let page = preferUrl ? (pages || []).find((p) => p.type === 'page' && String(p.url || '').includes(preferUrl)) : null;
      if (!page) page = (pages || []).find((p) => p.type === 'page' && String(p.url || '').includes('toutiao.com'));
      if (!page) page = await cdp.openPage(preferUrl || 'about:blank');
      return await fn(cdp, page);
    } finally {
      await cdp.close().catch(() => {});
    }
  }
}

export { MP_HOST, LOGIN_URL };