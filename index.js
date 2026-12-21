/**
 * 头条潮（toutiao-tide）—— 把今日头条接进 DSH。
 *
 * 公开入口：
 *   inject = ['tools']；apply(ctx, config) 注册 12 个工具、30 条 /__tt/* 路由、面板与后台定时器。
 * 纯工具函数导出（供测试与复用）：
 *   toToolParameters / losslessJson / dataDirOf / createApp
 * ============================================================================
 */
import { join, isAbsolute, normalize as pathNormalize } from 'node:path';
import { homedir } from 'node:os';
import { mkdir } from 'node:fs/promises';

import { DEFAULTS, WAKE_TYPES, SESSION_ID_RE, QUIET_HOURS_RE, loadSettings, saveSettings } from './lib/settings.js';
import { errorText, redact } from './lib/http.js';
import { SingleFlightError, KeyedLock, createLocks } from './lib/lock.js';
import { RiskCooldownError, currentRisk, clearRisk, readRiskState, readRiskLog, observeError, assertWritable } from './lib/risk.js';
import { appendRunLog, readRunLog } from './lib/runlog.js';
import { dayKey, readDiary, listDiaryDays, listArchiveMonths, readArchive, readSay } from './lib/diary.js';
import { readMemory, memoryStats } from './lib/memory.js';
import { readHistory, mergeIntoHistory, buildHistoryView, computeXp, markHistory } from './lib/history.js';
import { interactionState, recordInteraction, undoInteraction, likeFavPrecheck, hasInteraction } from './lib/likes.js';
import { ToutiaoAuth } from './lib/auth.js';
import { Cdp } from './lib/cdp.js';
import { LOGIN_URL, captureLoginQr, findLoginTarget } from './lib/loginqr.js';
import { ToutiaoApi, UnverifiedError, API_STATUS, apiStatusList } from './lib/api.js';
import { PUBLISH, ARTICLE_CONNECTED, PublishError, publishWeitoutiao, publishArticle, validateWeitoutiao, validateArticle, readPublishState, recordPublishAttempt } from './lib/publish.js';
import { readWake, readPending, queueEvents, ackEvents, markDelivered, canWake, buildWakeText, pollInbox, recordWake, appendWakeLog, readWakeLog, inQuietHours } from './lib/inbox.js';
import { modelStatus, routeStatus, testModel, setModelKey, clearModelKey, bindUnboundModelKey, secretStatus } from './lib/model.js';
import { readPatrolState, runPatrol } from './lib/patrol.js';
import { readGuardState, readGuardLog, runGuard } from './lib/guard.js';

export const VERSION = '0.1.1';
export const PLUGIN_NAME = 'toutiao-tide';

export const inject = ['tools'];

// ═══════════════════════════════════════════════════════════════════════════
// 工具参数 schema：把简写表编成标准 JSON Schema；属性节点绝不保留 `required` 布尔
// ═══════════════════════════════════════════════════════════════════════════

const JSON_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

/** 编一个属性节点（标准 JSON Schema 子集），丢弃不认识/不合法的键 */
export function toPropertySchema(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return { type: 'string' };
  let type = node.type;
  if (!JSON_SCHEMA_TYPES.has(type)) {
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) type = 'object';
    else if (node.items) type = 'array';
    else if (typeof node.default === 'boolean') type = 'boolean';
    else if (typeof node.default === 'number') type = 'number';
    else if (Array.isArray(node.enum) && node.enum.length && typeof node.enum[0] === 'number') type = 'number';
    else if (Array.isArray(node.enum) && node.enum.length && typeof node.enum[0] === 'boolean') type = 'boolean';
    else type = 'string';
  }
  const out = { type };
  if (typeof node.description === 'string' && node.description) out.description = node.description;
  if (Array.isArray(node.enum) && node.enum.length) out.enum = node.enum.filter((v) => v !== undefined);
  if (node.default !== undefined) out.default = node.default;
  if (type === 'array') out.items = node.items ? toPropertySchema(node.items) : { type: 'string' };
  if (type === 'object') {
    const props = {};
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const [k, v] of Object.entries(node.properties)) props[k] = toPropertySchema(v);
    }
    out.properties = props;
    const req = Array.isArray(node.required) ? [...new Set(node.required.filter((k) => typeof k === 'string' && k in props))] : [];
    if (req.length) out.required = req;
    if (typeof node.additionalProperties === 'boolean') out.additionalProperties = node.additionalProperties;
  }
  return out;
}

/**
 * 把简写表（{ 参数: { type, description, required?, default?, enum?, items? } }）
 * 或已是标准 { type:'object', properties, required? } 的 schema 规整成标准 JSON Schema。
 * 防坑：简写表里的 `required: true` 只进顶层 required 数组，绝不留在属性节点里（防 title 等字段撞保留字）。
 */
export function toToolParameters(spec) {
  if (spec && typeof spec === 'object' && !Array.isArray(spec) && spec.type === 'object' && spec.properties && typeof spec.properties === 'object' && !Array.isArray(spec.properties)) {
    const out = { type: 'object', properties: {} };
    for (const [k, v] of Object.entries(spec.properties)) out.properties[k] = toPropertySchema(v);
    const req = Array.isArray(spec.required) ? [...new Set(spec.required.filter((k) => typeof k === 'string' && k in out.properties))] : [];
    if (req.length) out.required = req;
    out.additionalProperties = typeof spec.additionalProperties === 'boolean' ? spec.additionalProperties : false;
    return out;
  }
  const shorthand = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {};
  const properties = {};
  const required = [];
  for (const [k, v] of Object.entries(shorthand)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      properties[k] = { type: 'string' };
      continue;
    }
    // 简写表里 required:true 才是「必填标记」并挪到顶层；嵌套对象的 required:['x'] 数组是标准 JSON Schema，原样保留
    const reqVal = v.required;
    if (reqVal === true) {
      const { required: _drop, ...rest } = v;
      properties[k] = toPropertySchema(rest);
      required.push(k);
    } else {
      properties[k] = toPropertySchema(v);
    }
  }
  const out = { type: 'object', properties };
  if (required.length) out.required = required;
  out.additionalProperties = false;
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// 工具输出：无损 JSON（对象里的 undefined 键剥掉，数组里的 undefined 变 null，NaN/Infinity → null）
// ═══════════════════════════════════════════════════════════════════════════

export function losslessJson(value) {
  const text = JSON.stringify(value, (_k, v) => {
    if (v === undefined) return undefined;
    if (typeof v === 'number' && !Number.isFinite(v)) return null;
    if (typeof v === 'bigint') return v.toString();
    return v;
  });
  return text === undefined ? null : JSON.parse(text);
}

// ═══════════════════════════════════════════════════════════════════════════
// 路径与小工具
// ═══════════════════════════════════════════════════════════════════════════

/** 解析可写的绝对数据目录：config.dataDir > $DSH_HOME/toutiao-tide > ~/.dsh/toutiao-tide */
export function dataDirOf(config = {}) {
  const fromConfig = typeof config?.dataDir === 'string' ? config.dataDir.trim() : '';
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  const pick = fromConfig || (fromEnv ? join(fromEnv, PLUGIN_NAME) : join(homedir(), '.dsh', PLUGIN_NAME));
  if (!isAbsolute(pick)) throw new Error(`数据目录必须是绝对路径：${pick}（请在插件 config 里把 dataDir 改成绝对路径）`);
  return pathNormalize(pick);
}

export class GateError extends Error {
  constructor(message, code = 'GATE', status = 403) {
    super(message);
    this.name = 'GateError';
    this.code = code;
    this.status = status;
  }
}

export const TOOL_NAMES = [
  'tt_hot',
  'tt_search',
  'tt_article',
  'tt_item',
  'tt_comments',
  'tt_me',
  'tt_open_login',
  'tt_post_weitoutiao',
  'tt_post_article',
  'tt_interact',
  'tt_inbox_pending',
  'tt_inbox_ack',
];

/** 统一写闸门（工具与面板共用）：干跑默认；真实写需 confirm===true + allowWrites===true + 未在风控冷却 */
async function passWriteGate({ dry, confirm, settings, dataDir }) {
  const isDry = dry === undefined || dry === null ? true : Boolean(dry);
  if (isDry) return { dry: true };
  if (confirm !== true) throw new GateError('真实写必须显式 confirm:true（干跑默认；未确认不执行）', 'CONFIRM_REQUIRED', 400);
  if (settings?.allowWrites !== true) throw new GateError('写总开关 allowWrites 未开启：真实写被拒绝（干跑不受影响）', 'WRITES_DISABLED', 403);
  assertWritable(dataDir); // 冷却中抛 RiskCooldownError（423）
  return { dry: false };
}

function clampInt(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function sanitizeGuardState(st) {
  const answered = {};
  const entries = Object.entries(st?.answered || {}).slice(-40);
  for (const [k, v] of entries) {
    answered[k] = { at: v?.at ?? '', ok: v?.ok === true, dry: v?.dry === true, verified: v?.verified === true, target: v?.target ?? '' };
  }
  return { day: st?.day ?? '', repliedToday: Number(st?.repliedToday) || 0, lastScan: st?.lastScan ?? '', lastResult: st?.lastResult ?? '', answered };
}

// ═══════════════════════════════════════════════════════════════════════════
// 应用主体（不依赖 DSH 运行时；apply 只是把工具/路由/定时器接到 ctx 上）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * @param {object} config 插件 config（dataDir 等）
 * @param {object} opts  测试注入：{ dataDir, auth, api, locks, cdpFactory, fetchImpl, env, now, publishDeps, timers }
 */
export function createApp(config = {}, opts = {}) {
  const dataDir = opts.dataDir || dataDirOf(config);
  const env = opts.env || process.env;
  const locks = opts.locks || createLocks();
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const nowDate = () => new Date(nowFn());
  const modelOpts = () => ({ dataDir, env, profile: cached.modelProfile || '', dshHome: opts.dshHome || env.DSH_HOME || '' });
  const publishDeps = () => ({
    port: cached.edgePort,
    profileDir: profileDir(),
    exe: cached.edgeExe || '',
    shotDir: join(dataDir, 'shots'),
    dataDir,
    imageRoots: Array.isArray(cached.imageRoots) ? cached.imageRoots : [],
    ...(opts.publishDeps || {}),
  });

  let cached = { ...DEFAULTS };
  const refresh = async () => {
    cached = await loadSettings(dataDir);
    return cached;
  };
  const profileDir = () => String(cached.edgeProfileDir || '').trim() || join(dataDir, 'edge-profile');

  const auth = opts.auth || new ToutiaoAuth({
    settings: () => cached,
    profileDir: () => profileDir(),
    cdpFactory: opts.cdpFactory,
    fetchImpl: opts.fetchImpl,
    now: opts.now,
    channelVersionImpl: opts.channelVersionImpl,
    ensureChannelImpl: opts.ensureChannelImpl,
  });
  const api = opts.api || new ToutiaoApi({
    auth,
    dataDir,
    settingsProvider: async () => {
      await refresh();
      return cached;
    },
    fetchImpl: opts.fetchImpl,
    now: opts.now,
  });

  const sessionController = () => {
    try {
      const sc = opts.sessionController ?? (opts.ctx && typeof opts.ctx.get === 'function' ? opts.ctx.get('sessionController') : null);
      return sc && typeof sc.prompt === 'function' ? sc : null;
    } catch {
      return null;
    }
  };

  const listSessionBriefs = async () => {
    try {
      const sc = opts.sessionController ?? (opts.ctx && typeof opts.ctx.get === 'function' ? opts.ctx.get('sessionController') : null);
      if (!sc || typeof sc.list !== 'function') return { available: false, items: [], note: 'sessionController 不可用（无会话列表）' };
      const list = await sc.list({}, AbortSignal.timeout(8000));
      const arr = Array.isArray(list) ? list : Array.isArray(list?.items) ? list.items : [];
      return {
        available: true,
        items: arr.slice(0, 60).map((x) => {
          const st = x?.state ?? x?.status ?? (x?.running === true ? 'running' : '');
          return { id: String(x?.id ?? ''), title: String(x?.title ?? x?.name ?? '').slice(0, 80), state: String(st) };
        }),
        note: '',
      };
    } catch (e) {
      return { available: false, items: [], note: '列会话失败：' + errorText(e) };
    }
  };

  // ── 日志小工具 ─────────────────────────────────────────────
  const logRun = async (entry) => {
    try {
      await appendRunLog(dataDir, entry);
    } catch {
      /* 运行日志失败不影响主流程 */
    }
  };

  // ── 工具实现 ───────────────────────────────────────────────
  const toolImpl = {
    async tt_hot(args = {}) {
      const limit = clampInt(args.limit, 1, 50, 50);
      const items = await api.hot({ limit });
      return { ok: true, count: items.length, items, source: 'hot-board', status: 'verified', url: 'https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc' };
    },

    async tt_search(args = {}) {
      const keyword = String(args.keyword ?? '').trim();
      if (!keyword) throw new GateError('缺搜索关键词 keyword', 'BAD_ARGS', 400);
      const limit = clampInt(args.limit, 1, 50, 20);
      try {
        const items = await api.search(keyword, { limit });
        const dom = api._lastSearchSource === 'dom';
        return {
          ok: true,
          keyword,
          count: items.length,
          items,
          source: dom ? 'dom' : 'api',
          status: dom ? 'dom-fallback' : 'verified',
          note: dom
            ? 'API 直连返回空/失败，已走今日头条搜索页 DOM 兜底（so.toutiao.com，2026-12-20 实测；标题/链接为页面解析，作者/摘要可能为空）'
            : '搜索 Web API（pd=information）2026-12-20 登录态实测：返回标题/摘要/来源/链接；外链与 /group/ 旧链接会归一化',
        };
      } catch (e) {
        throw new Error(`搜索失败：${errorText(e)}`);
      }
    },

    async tt_article(args = {}) {
      const id = String(args.id ?? '').trim();
      if (!id) throw new GateError('缺文章 id 或链接', 'BAD_ARGS', 400);
      try {
        const a = await api.article(id);
        await mergeIntoHistory(dataDir, [{ id: 'article:' + (a.id || id), kind: 'article', title: a.title, excerpt: a.summary, author: a.author, url: a.url, at: nowDate().toISOString(), source: 'tool', read: true }]).catch(() => {});
        return { ok: true, article: a, status: 'verified' };
      } catch (e) {
        throw new Error(`读取文章失败：${errorText(e)}`);
      }
    },

    async tt_item(args = {}) {
      const id = String(args.id ?? '').trim();
      if (!id) throw new GateError('缺内容 id 或链接', 'BAD_ARGS', 400);
      try {
        const it = await api.item(id);
        await mergeIntoHistory(dataDir, [{ id: 'item:' + (it.id || id), kind: 'item', title: it.title, excerpt: it.summary, author: it.author, url: it.url, at: nowDate().toISOString(), source: 'tool', read: true }]).catch(() => {});
        return { ok: true, item: it, status: 'verified' };
      } catch (e) {
        throw new Error(`读取内容失败：${errorText(e)}`);
      }
    },

    async tt_comments(args = {}) {
      const id = String(args.id ?? '').trim();
      if (!id) throw new GateError('缺文章/内容 id 或链接', 'BAD_ARGS', 400);
      const limit = clampInt(args.limit, 1, 50, 20);
      try {
        const items = await api.comments(id, { limit });
        return { ok: true, count: items.length, items, status: 'verified', note: '页面 DOM 提取（2026-12-20 实测，评论异步加载最多等 14 秒）' };
      } catch (e) {
        throw new Error(`读取评论失败：${errorText(e)}`);
      }
    },

    async tt_me() {
      await refresh();
      const me = await api.me({ launch: false });
      return { ok: true, ...me };
    },

    async tt_open_login() {
      await refresh();
      try {
        const r = await auth.openLogin();
        return { ok: true, ...r };
      } catch (e) {
        throw new Error(`打开登录页失败：${errorText(e)}`);
      }
    },

    async tt_post_weitoutiao(args = {}) {
      const s = await refresh();
      const confirm = args.confirm === true;
      const gate = await passWriteGate({ dry: args.dry, confirm: args.confirm, settings: s, dataDir });
      const text = String(args.text ?? '');
      const images = Array.isArray(args.images) ? args.images.map((x) => String(x ?? '')) : [];
      const run = async () => {
        if (!gate.dry) {
          const st = await readPublishState(dataDir, nowDate());
          const cap = Number(s.postPerDay) || 0;
          if (cap > 0 && st.success.weitoutiao >= cap) throw new GateError(`今日微头条已达上限 ${cap} 条（publish-state.json）`, 'QUOTA', 429);
        }
        let result;
        try {
          result = await publishWeitoutiao({ text, images, dry: gate.dry, deps: publishDeps() });
        } catch (e) {
          const err = e instanceof PublishError ? e : new PublishError('微头条发布失败：' + errorText(e), 'PUBLISH_FAILED');
          if (!gate.dry) {
            await recordPublishAttempt(dataDir, { kind: 'weitoutiao', ok: false, at: nowDate() }).catch(() => {});
            await mergeIntoHistory(dataDir, [{ id: `published:wt:${nowFn()}:fail`, kind: 'published', title: text.trim().slice(0, 40) || '(无正文)', excerpt: text.trim().slice(0, 160), url: err.evidence?.publishedUrl || '', at: nowDate().toISOString(), source: 'tool', ok: false, note: `${err.code}: ${redact(err.message).slice(0, 120)}` }]).catch(() => {});
          }
          observeError(dataDir, err, { source: 'publish.weitoutiao', minutes: Number(s.riskCooldownMinutes) || 30, now: nowFn() });
          await logRun({ kind: 'publish', action: 'weitoutiao', mode: gate.dry ? 'dry' : 'real', ok: false, code: err.code || '', error: err.message, textLength: text.length, images: images.length });
          throw err;
        }
        if (!gate.dry) {
          await recordPublishAttempt(dataDir, { kind: 'weitoutiao', ok: true, at: nowDate() });
          const at = nowDate().toISOString();
          await mergeIntoHistory(dataDir, [{ id: `published:wt:${nowFn()}`, kind: 'published', title: text.trim().slice(0, 40), excerpt: text.trim().slice(0, 200), url: result.url || result.evidence?.publishedUrl || '', at, day: dayKey(nowDate()), source: 'tool', ok: true, read: true, note: `微头条已发布（计数 ${result.evidence?.beforeCount ?? '?'} → ${result.evidence?.afterCount ?? '?'}）` }]).catch(() => {});
          await queueEvents(dataDir, [{ id: `publish:wt:${nowFn()}`, type: 'publish', title: `微头条发布成功：${text.trim().slice(0, 30)}`, url: result.url || '', at }], nowDate()).catch(() => {});
        }
        await logRun({ kind: 'publish', action: 'weitoutiao', mode: gate.dry ? 'dry' : 'real', ok: true, status: result.status, textLength: text.length, images: images.length, beforeCount: result.evidence?.beforeCount ?? null, afterCount: result.evidence?.afterCount ?? null });
        return { ok: true, ...result };
      };
      if (gate.dry) return run();
      try {
        locks.acquireOrThrow('publish', '发布');
        return await run();
      } finally {
        locks.release('publish');
      }
    },

    async tt_post_article(args = {}) {
      const s = await refresh();
      const gate = await passWriteGate({ dry: args.dry, confirm: args.confirm, settings: s, dataDir });
      const payload = { title: args.title, body: args.body, coverMode: args.coverMode, coverImages: args.coverImages, category: args.category, tags: args.tags, dry: gate.dry };
      const run = async () => {
        try {
          const result = await publishArticle({ ...payload, deps: publishDeps() });
          if (!gate.dry) {
            await recordPublishAttempt(dataDir, { kind: 'article', ok: true, at: nowDate() }).catch(() => {});
            const at = nowDate().toISOString();
            const title40 = String(args.title ?? '').trim().slice(0, 40);
            await mergeIntoHistory(dataDir, [{ id: `published:art:${nowFn()}`, kind: 'published', title: title40, excerpt: String(args.body ?? '').trim().slice(0, 60), at, source: 'tool', ok: true, url: result.url || '' }]).catch(() => {});
            await queueEvents(dataDir, [{ id: `publish:art:${nowFn()}`, type: 'publish', title: `文章发布成功：${title40.slice(0, 30)}`, url: result.url || '', at }]).catch(() => {});
          }
          await logRun({ kind: 'publish', action: 'article', mode: gate.dry ? 'dry' : 'real', ok: true, connected: !!result.connected, status: result.status, titleLength: String(args.title ?? '').trim().length });
          return { ok: true, ...result };
        } catch (e) {
          const err = e instanceof PublishError ? e : new PublishError('文章发布失败：' + errorText(e), 'PUBLISH_FAILED');
          if (err.code === 'VALIDATION') {
            await logRun({ kind: 'publish', action: 'article', mode: gate.dry ? 'dry' : 'real', ok: false, code: err.code, error: err.message });
            throw err;
          }
          if (!gate.dry) {
            await recordPublishAttempt(dataDir, { kind: 'article', ok: false, at: nowDate() }).catch(() => {});
            await mergeIntoHistory(dataDir, [{ id: `published:art:${nowFn()}:fail`, kind: 'published', title: String(args.title ?? '').trim().slice(0, 40) || '(无标题)', excerpt: String(args.body ?? '').trim().slice(0, 160), at: nowDate().toISOString(), source: 'tool', ok: false, note: `${err.code}: ${redact(err.message).slice(0, 120)}` }]).catch(() => {});
          }
          observeError(dataDir, err, { source: 'publish.article', minutes: Number(s.riskCooldownMinutes) || 30, now: nowFn() });
          await logRun({ kind: 'publish', action: 'article', mode: gate.dry ? 'dry' : 'real', ok: false, code: err.code || '', error: err.message });
          throw err;
        }
      };
      if (gate.dry) return run();
      try {
        locks.acquireOrThrow('publish', '发布');
        const st = await readPublishState(dataDir, nowDate());
        const cap = Number(s.articlePerDay) || 0;
        if (cap > 0 && st.success.article >= cap) throw new GateError(`今日文章已达上限 ${cap} 篇`, 'QUOTA', 429);
        return await run();
      } finally {
        locks.release('publish');
      }
    },

    async tt_interact(args = {}) {
      const s = await refresh();
      const action = String(args.action ?? '').trim();
      const targetId = String(args.targetId ?? '').trim();
      const text = String(args.text ?? '').trim();
      const replyTo = args.replyTo === undefined || args.replyTo === null ? '' : String(args.replyTo).trim();
      if (!['like', 'unlike', 'fav', 'unfav', 'comment'].includes(action)) throw new GateError('action 只能是 like / unlike / fav / unfav / comment', 'BAD_ARGS', 400);
      if (!targetId) throw new GateError('缺目标 id（targetId 为文章/内容 id 或链接）', 'BAD_ARGS', 400);
      if (action === 'comment') {
        if (!text) throw new GateError('评论需要 text', 'BAD_ARGS', 400);
        if (text.length > 300) throw new GateError('评论超过 300 字', 'BAD_ARGS', 400);
        if (replyTo && !/^#?\d+$/.test(replyTo)) throw new GateError('replyTo 需要评论 floor（1 起整数，来自 tt_comments 返回的 floor）', 'BAD_ARGS', 400);
      }
      const gate = await passWriteGate({ dry: args.dry, confirm: args.confirm, settings: s, dataDir });
      const note = apiStatusList().find((x) => x.id === (action === 'comment' ? 'comment' : action.startsWith('un') ? action.slice(2) : action))?.note || '';
      if (gate.dry) {
        return { ok: true, dry: true, action, targetId, ...(replyTo ? { replyTo } : {}), status: 'dry-run', message: `干跑：未执行真实互动（${action}）。真实写走文章页 / /w/ 内容页 / /video/ 视频页 CDP 页面操作（已实测 like/unlike/fav/unfav/comment；视频页评论在右侧抽屉，会先点评论按钮；楼中楼用 replyTo=评论 floor）。`, unverified: false, note };
      }
      const kind = action === 'comment' ? 'comment' : action.startsWith('un') ? action.slice(2) : action;
      const undo = action.startsWith('un');
      return locks.run('interact', '互动', async () => {
        const st = await interactionState(dataDir, nowDate());
        if (kind === 'like' || kind === 'fav') {
          const pre = likeFavPrecheck(st, { likePerDay: s.likePerDay, favPerDay: s.favPerDay }, kind, targetId, undo);
          if (!pre.ok) throw new GateError(pre.message, pre.reason === 'duplicate' ? 'DUPLICATE' : 'QUOTA', pre.reason === 'duplicate' ? 409 : 429);
        } else if (kind === 'comment') {
          const cap = Number(s.commentPerDay) || 0;
          if (cap > 0 && st.counts.comment >= cap) throw new GateError(`今日评论已达上限 ${cap} 条`, 'QUOTA', 429);
        }
        try {
          const r = await api.interact({ action, targetId, text, replyTo });
          const at = nowDate();
          if (kind === 'comment') {
            await recordInteraction(dataDir, { kind: 'comment', id: `${targetId}#${nowFn()}`, at, note: text.slice(0, 60) }).catch(() => {});
            await markHistory(dataDir, targetId, { commented: true }).catch(() => {});
          } else if (undo) {
            await undoInteraction(dataDir, { kind, id: targetId, at }).catch(() => {});
            await markHistory(dataDir, targetId, { [kind === 'like' ? 'liked' : 'faved']: false }).catch(() => {});
          } else {
            await recordInteraction(dataDir, { kind, id: targetId, at }).catch(() => {});
            await markHistory(dataDir, targetId, { [kind === 'like' ? 'liked' : 'faved']: true }).catch(() => {});
          }
          await logRun({ kind: 'interact', action, targetId: redact(targetId).slice(0, 80), ok: true });
          return { ok: true, dry: false, action, targetId, status: 'done', result: losslessJson(r ?? {}) };
        } catch (e) {
          observeError(dataDir, e, { source: 'interact.' + action, minutes: Number(s.riskCooldownMinutes) || 30, now: nowFn() });
          await logRun({ kind: 'interact', action, targetId: redact(targetId).slice(0, 80), ok: false, code: e?.code || '', error: errorText(e) });
          if (e && e.code === 'BAD_TARGET') throw new GateError(errorText(e), 'BAD_TARGET', 400);
          throw e;
        }
      });
    },

    async tt_inbox_pending() {
      const { items } = await readPending(dataDir);
      return { ok: true, count: items.length, pending: items };
    },

    async tt_inbox_ack(args = {}) {
      const all = args.all === true;
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
      if (!all && !ids.length) throw new GateError('tt_inbox_ack 需要 ids 数组或 all:true', 'BAD_ARGS', 400);
      const r = await ackEvents(dataDir, { ids, all });
      return { ok: true, ...r };
    },
  };

  // ── 会话控制器调用（对齐 DSH sessionController API）─────────────
  // 只读探测：state({ sessionId }, signal)；超时/失败按「未知」处理，绝不把拒绝留给宿主。
  const readSessionBusy = async (sc, sessionId) => {
    if (!sc || typeof sc.state !== 'function') return null;
    try {
      return await sc.state({ sessionId: String(sessionId) }, AbortSignal.timeout(8000));
    } catch {
      return null;
    }
  };

  const buildPromptRequest = (sessionId, text, tag) => ({
    requestId: `toutiao-tide-${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: String(sessionId),
    mode: 'queue',
    content: [{ type: 'text', text: String(text) }],
  });

  // ── 唤醒投递 ───────────────────────────────────────────────
  const deliverWake = async ({ manual = false } = {}) => {
    const s = await refresh();
    const sc = sessionController();
    if (!sc) return { status: 409, body: { ok: false, code: 'NO_SESSION_CONTROLLER', error: 'sessionController 不可用，无法投递（事件保留在队列）' } };
    if (!SESSION_ID_RE.test(String(s.wakeSessionId || ''))) return { status: 400, body: { ok: false, code: 'NO_SESSION', error: '未绑定负责会话 id（需 session-… 格式）' } };
    const st = await readWake(dataDir);
    if (!st.pending.length) return { status: 200, body: { ok: true, delivered: 0, message: '队列为空，没有可投递的动态' } };
    if (!manual) {
      const chk = canWake({ settings: s, state: st, now: nowDate(), pendingCount: st.pending.length });
      if (!chk.ok) return { status: 200, body: { ok: false, skipped: true, why: chk.why, pending: st.pending.length } };
    }
    const busy = await readSessionBusy(sc, s.wakeSessionId);
    if (busy && (busy.running === true || busy.busy === true || busy.status === 'running')) {
      return { status: 409, body: { ok: false, code: 'SESSION_BUSY', error: '负责会话正忙，稍后再投递（事件保留在队列）' } };
    }
    const ids = st.pending.map((x) => String(x.id));
    const text = buildWakeText({ count: st.pending.length, items: st.pending, maxItems: s.wakeMaxItems });
    try {
      const r = await sc.prompt(buildPromptRequest(s.wakeSessionId, text, 'wake'), AbortSignal.timeout(20000));
      if (r && (r.ok === false || r.accepted === false)) throw new Error(String(r.error || 'sessionController.prompt 返回失败'));
    } catch (e) {
      const msg = errorText(e);
      await appendWakeLog(dataDir, { type: 'wake', ok: false, sessionId: s.wakeSessionId, count: ids.length, error: msg }).catch(() => {});
      return { status: 502, body: { ok: false, code: 'WAKE_FAILED', error: '唤醒发送失败：' + msg, pending: ids.length } };
    }
    await markDelivered(dataDir, ids);
    if (!manual) await recordWake(dataDir, { now: nowDate(), sessionId: s.wakeSessionId, count: ids.length });
    await appendWakeLog(dataDir, { type: manual ? 'manual' : 'wake', ok: true, sessionId: s.wakeSessionId, count: ids.length }).catch(() => {});
    return { status: 200, body: { ok: true, delivered: ids.length, sessionId: s.wakeSessionId, maxItems: s.wakeMaxItems, text } };
  };

  // ── 聚合数据（面板 /__tt/pond）──────────────────────────────
  const buildPond = async () => {
    const s = await refresh();
    const _errors = [];
    const safe = async (name, fn, fallback) => {
      try {
        return await fn();
      } catch (e) {
        _errors.push(`${name}: ${errorText(e)}`);
        return fallback;
      }
    };
    const now = nowDate();
    const history = await safe('history', () => readHistory(dataDir), []);
    const stLikes = await safe('likes', () => interactionState(dataDir, now), { counts: { like: 0, fav: 0, comment: 0 }, totals: { like: 0, fav: 0, comment: 0 } });
    const view = buildHistoryView(history, { now });
    const xp = computeXp(history, stLikes.totals);
    const account = await safe('account', () => auth.status({ launch: false }), { login: false, unknown: true, channelUp: false, port: s.edgePort, message: '账号探测失败', checkedAt: now.toISOString() });
    const patrolState = await safe('patrol', () => readPatrolState(dataDir, now), { day: dayKey(now), runsToday: 0, pickedToday: 0, lastRun: '', lastResult: '还没巡检过', lastErrors: [] });
    const guardState = await safe('guard', () => readGuardState(dataDir, now), { day: dayKey(now), repliedToday: 0, lastScan: '', lastResult: '还没守护过', answered: {}, seen: [] });
    const guardLog = await safe('guardLog', () => readGuardLog(dataDir, { limit: 12 }), []);
    const runLog = await safe('runLog', () => readRunLog(dataDir, { limit: 24 }), []);
    const memory = await safe('memory', () => readMemory(dataDir, 60), []);
    const mStats = await safe('memoryStats', () => memoryStats(dataDir, now), { total: 0, today: 0, max: 500 });
    const diaryToday = await safe('diary', () => readDiary(dataDir, now), '');
    const diaryDays = await safe('diaryDays', () => listDiaryDays(dataDir, 14), []);
    const archiveMonths = await safe('archiveMonths', () => listArchiveMonths(dataDir), []);
    const say = await safe('say', () => readSay(dataDir), { text: '', at: '' });
    const wakeState = await safe('wake', () => readWake(dataDir), { pending: [], lastResult: '', lastWait: '' });
    const wakeLog = await safe('wakeLog', () => readWakeLog(dataDir, { limit: 10 }), []);
    const model = await safe('model', () => modelStatus(s, { dataDir, env, profile: s.modelProfile, dshHome: opts.dshHome || env.DSH_HOME || '' }), null);
    const publishState = await safe('publishState', () => readPublishState(dataDir, now), { day: dayKey(now), success: { weitoutiao: 0, article: 0 }, attempts: { weitoutiao: 0, article: 0 } });
    const risk = currentRisk(dataDir, { now: nowFn() });
    return {
      ok: true,
      version: VERSION,
      now: now.toISOString(),
      dataDir,
      settings: s,
      meta: {
        plugin: PLUGIN_NAME,
        version: VERSION,
        edgePort: s.edgePort,
        profileDir: profileDir(),
        wakeTypes: WAKE_TYPES,
        commentModes: [
          { id: 'off', label: '只扫不回' },
          { id: 'whitelist', label: '只回白名单' },
          { id: 'all', label: '回所有非垃圾评论' },
        ],
        articleConnected: ARTICLE_CONNECTED,
        writeReady: s.allowWrites === true,
      },
      account,
      channel: { port: s.edgePort, up: account?.channelUp === true },
      history: view,
      memory,
      memoryStats: mStats,
      diary: { today: diaryToday, days: diaryDays },
      archiveMonths,
      say,
      patrol: { state: patrolState, held: locks.isHeld('patrol') },
      guard: { state: sanitizeGuardState(guardState), log: guardLog, held: locks.isHeld('guard') },
      runLog,
      risk,
      wake: {
        settings: { wakeOn: s.wakeOn, wakeSessionId: s.wakeSessionId, wakeIntervalSec: s.wakeIntervalSec, wakeTypes: s.wakeTypes, wakeMaxItems: s.wakeMaxItems, wakeMinGapSec: s.wakeMinGapSec, wakeMaxPerHour: s.wakeMaxPerHour, wakePaused: s.wakePaused },
        pending: wakeState.pending,
        pendingCount: wakeState.pending.length,
        state: { lastPollAt: wakeState.lastPollAt, lastError: wakeState.lastError, lastResult: wakeState.lastResult, lastWakeAt: wakeState.lastWakeAt },
        log: wakeLog,
        sessions: await listSessionBriefs(),
      },
      likes: { counts: stLikes.counts, totals: stLikes.totals },
      xp,
      publishState,
      model,
      capabilities: {
        tools: TOOL_NAMES,
        routes: ROUTES.map((r) => ({ path: r.path, method: r.method, title: r.title })),
        wakeTypes: WAKE_TYPES,
      },
      apiStatus: apiStatusList(),
      locks: { patrol: locks.isHeld('patrol'), guard: locks.isHeld('guard'), publish: locks.isHeld('publish'), interact: locks.isHeld('interact') },
      _errors,
    };
  };

  // ── HTTP 路由实现 ──────────────────────────────────────────
  const query = (req) => {
    try {
      return new URL(req?.url || '/', 'http://localhost').searchParams;
    } catch {
      return new URLSearchParams();
    }
  };
  const qs = (url) => (url && typeof url.searchParams?.get === 'function' ? url.searchParams : new URLSearchParams());

  const routeImpl = {
    async 'GET /__tt/settings'(ctxR) {
      const s = await refresh();
      const model = await modelStatus(s, modelOpts()).catch((e) => ({ ready: false, error: errorText(e) }));
      return {
        status: 200,
        body: {
          ok: true,
          settings: s,
          meta: { plugin: PLUGIN_NAME, version: VERSION, dataDir, edgePort: s.edgePort, profileDir: profileDir(), wakeTypes: WAKE_TYPES, articleConnected: ARTICLE_CONNECTED, defaults: DEFAULTS },
          model,
        },
      };
    },

    async 'POST /__tt/settings'(ctxR) {
      const body = ctxR.body && typeof ctxR.body === 'object' ? ctxR.body : {};
      return locks.run('settings', '保存设置', async () => {
        const cur = await refresh();
        const patch = { ...body };
        delete patch.modelApiKey;
        delete patch.clearModelKey;
        delete patch.bindUnboundKeyTo;
        let keySaved = false;
        let keyCleared = false;
        let keyBound = null;
        let modelKeyIgnored = false;

        if (body.clearModelKey === true) {
          const r = await clearModelKey(dataDir);
          keyCleared = r.cleared;
        }
        if (typeof body.modelApiKey === 'string' && body.modelApiKey.trim()) {
          const provider = String(patch.modelProvider ?? cur.modelProvider ?? 'auto');
          if (provider === 'auto' || !['qwen', 'zhipu', 'custom'].includes(provider)) {
            return { status: 400, body: { ok: false, code: 'KEY_NEEDS_PROVIDER', error: '模型线路为 auto 时不能保存密钥：请先选择具体 provider（qwen / zhipu / custom）再保存' } };
          }
          try {
            await setModelKey(dataDir, body.modelApiKey, provider);
            keySaved = true;
          } catch (e) {
            return { status: 400, body: { ok: false, code: 'BAD_KEY', error: e.message } };
          }
        }
        if (typeof body.bindUnboundKeyTo === 'string' && body.bindUnboundKeyTo.trim()) {
          const provider = body.bindUnboundKeyTo.trim();
          if (!['qwen', 'zhipu', 'custom'].includes(provider)) return { status: 400, body: { ok: false, code: 'BAD_PROVIDER', error: 'bindUnboundKeyTo 需为 qwen / zhipu / custom' } };
          keyBound = await bindUnboundModelKey(dataDir, provider);
        }
        const next = await saveSettings(dataDir, patch);
        cached = next;
        const model = await modelStatus(next, modelOpts()).catch((e) => ({ ready: false, error: errorText(e) }));
        return { status: 200, body: { ok: true, settings: next, keySaved, keyCleared, keyBound, modelKeyIgnored, model } };
      });
    },

    async 'GET /__tt/pond'() {
      return { status: 200, body: await buildPond() };
    },

    async 'GET /__tt/capabilities'() {
      return {
        status: 200,
        body: {
          ok: true,
          plugin: PLUGIN_NAME,
          version: VERSION,
          tools: TOOL_NAMES,
          routes: ROUTES.map((r) => ({ path: r.path, method: r.method, title: r.title })),
          wakeTypes: WAKE_TYPES,
          apiStatus: apiStatusList(),
          gates: { writeNeedsConfirm: true, writeNeedsAllowWrites: true, dryRunDefault: true, autoWriteNeedsDryRunDefaultFalse: true, articleConnected: ARTICLE_CONNECTED },
          dataFiles: ['settings.json', 'history.json', 'memory.jsonl', 'out/<day>.md', 'digest/<month>.md', 'run-log.jsonl', 'risk-state.json', 'risk-log.jsonl', 'likes.json', 'publish-state.json', 'patrol-state.json', 'guard-state.json', 'guard-log.jsonl', 'wake.json', 'wake-log.jsonl', 'say.json', 'model-secret.json（只写不读回）'],
        },
      };
    },

    async 'GET /__tt/hot'(ctxR) {
      try {
        const items = await api.hot({ limit: clampInt(qs(ctxR.url).get('limit'), 1, 50, 50) });
        return { status: 200, body: { ok: true, count: items.length, items, status: 'verified' } };
      } catch (e) {
        return { status: 502, body: { ok: false, code: e?.code || 'HOT_FAILED', error: '热榜读取失败：' + errorText(e) } };
      }
    },

    async 'GET /__tt/search'(ctxR) {
      const q = String(qs(ctxR.url).get('q') || '').trim();
      if (!q) return { status: 400, body: { ok: false, code: 'BAD_ARGS', error: '缺搜索关键词 q' } };
      try {
        const items = await api.search(q, { limit: clampInt(qs(ctxR.url).get('limit'), 1, 50, 20) });
        return { status: 200, body: { ok: true, keyword: q, count: items.length, items, status: 'unverified' } };
      } catch (e) {
        return { status: 502, body: { ok: false, code: e?.code || 'SEARCH_FAILED', error: '搜索失败（unverified 接口）：' + errorText(e) } };
      }
    },

    async 'GET /__tt/detail'(ctxR) {
      const p = qs(ctxR.url);
      const type = String(p.get('type') || 'article');
      const id = String(p.get('id') || '').trim();
      if (!id) return { status: 400, body: { ok: false, code: 'BAD_ARGS', error: '缺 id' } };
      if (!['article', 'item'].includes(type)) return { status: 400, body: { ok: false, code: 'BAD_ARGS', error: 'type 只能是 article / item' } };
      try {
        const item = type === 'article' ? await api.article(id) : await api.item(id);
        await mergeIntoHistory(dataDir, [{ id: `${type}:${item.id || id}`, kind: type, title: item.title, excerpt: item.summary, author: item.author, url: item.url, at: nowDate().toISOString(), source: 'panel', read: true }]).catch(() => {});
        return { status: 200, body: { ok: true, type, item, status: 'unverified' } };
      } catch (e) {
        return { status: 502, body: { ok: false, code: e?.code || 'DETAIL_FAILED', error: '读取详情失败：' + errorText(e) } };
      }
    },

    async 'GET /__tt/comments'(ctxR) {
      const p = qs(ctxR.url);
      const id = String(p.get('id') || '').trim();
      if (!id) return { status: 400, body: { ok: false, code: 'BAD_ARGS', error: '缺 id' } };
      try {
        const items = await api.comments(id, { limit: clampInt(p.get('limit'), 1, 50, 20) });
        return { status: 200, body: { ok: true, count: items.length, items, status: 'unverified' } };
      } catch (e) {
        return { status: 502, body: { ok: false, code: e?.code || 'COMMENTS_FAILED', error: '读取评论失败：' + errorText(e) } };
      }
    },

    async 'GET /__tt/login/status'(ctxR) {
      const p = qs(ctxR.url);
      const st = await auth.status({ launch: false, force: p.get('force') === '1' });
      return { status: 200, body: { ok: true, ...st } };
    },

    async 'POST /__tt/login/open'() {
      try {
        const r = await auth.openLogin();
        return { status: 200, body: { ok: true, ...r, note: '已用专用 Edge profile 打开今日头条登录页；可回面板点「扫码登录」直接扫面板里的二维码，或在这个窗口里自行登录（本插件不会读取你的密码，也不会替你点登录）' } };
      } catch (e) {
        return { status: 502, body: { ok: false, code: e?.code || 'OPEN_LOGIN_FAILED', error: '打开登录页失败：' + errorText(e) } };
      }
    },

    // 面板扫码：确保专用 Edge 登录页 → 截取二维码 PNG（只读，不扫码不登录）
    async 'POST /__tt/login/start'() {
      const s = await refresh();
      const port = Number(s.edgePort) || 9342;
      const before = await auth.status({ launch: false, force: true }).catch(() => null);
      if (before && before.login) {
        return { status: 200, body: { ok: true, login: true, alreadyLogin: true, message: '已登录（无需扫码）', port } };
      }
      try {
        await auth.openLogin();
      } catch (e) {
        return { status: 200, body: { ok: false, error: '打开专用 Edge 登录页失败：' + errorText(e), port } };
      }
      const r = await captureLoginQr({ port });
      if (!r || !r.ok) {
        return { status: 200, body: { ok: false, error: String((r && r.error) || '截取登录二维码失败'), port } };
      }
      return {
        status: 200,
        body: {
          ok: true,
          qr: r.qr,
          qrHash: r.qrHash || '',
          width: r.width || 0,
          height: r.height || 0,
          hint: r.hint || '',
          port,
          reused: !!r.reused,
          url: LOGIN_URL,
        },
      };
    },

    // 面板每 2 秒轮询：只查登录态 + 登录页是否还在（不截图，避免窗口最小化/缩放时反复超时）
    async 'POST /__tt/login/poll'() {
      const s = await refresh();
      const port = Number(s.edgePort) || 9342;
      const ch = await auth.channel();
      if (!ch || !ch.up) {
        return {
          status: 200,
          body: { ok: true, state: 'need_open', login: false, cookiePresent: false, verified: false, port, error: `专用 Edge 通道未启动（端口 ${port}）：请重新点「扫码登录」` },
        };
      }
      let st;
      try {
        st = await auth.status({ launch: false, force: true });
      } catch (e) {
        return {
          status: 200,
          body: { ok: true, state: 'need_open', login: false, cookiePresent: false, verified: false, port, error: String((e && e.message) || e).slice(0, 160) },
        };
      }
      if (st && st.login) {
        return { status: 200, body: { ok: true, state: 'ok', login: true, cookiePresent: true, verified: false, port, message: '扫码登录成功' } };
      }
      let targets;
      try {
        const cdp = new Cdp({ port });
        targets = await cdp.pages();
      } catch (e) {
        return { status: 200, body: { ok: true, state: 'need_open', login: false, cookiePresent: false, verified: false, port, error: String((e && e.message) || e).slice(0, 160) } };
      }
      const target = findLoginTarget(targets);
      if (!target) {
        return {
          status: 200,
          body: { ok: true, state: 'need_open', login: false, cookiePresent: false, verified: false, port, error: '登录页已不在了（可能被关闭）；请重新点「扫码登录」或「打开登录页」' },
        };
      }
      const common = { ok: true, state: 'waiting', login: false, cookiePresent: false, verified: false, port, hint: '' };
      if (st && st.message) common.error = String(st.message).slice(0, 160);
      return { status: 200, body: common };
    },

    async 'POST /__tt/patrol'() {
      const s = await refresh();
      try {
        const r = await locks.run('patrol', '巡检', () => runPatrol({ api, dataDir, settings: s, manual: true, now: nowDate(), modelOpts: modelOpts() }));
        return { status: 200, body: { ok: r.ok, lastResult: r.lastResult, lastErrors: r.lastErrors, manual: true, pool: r.pool, fresh: r.fresh, skipped: r.skipped, picked: r.picked, likes: r.likes, favs: r.favs, diary: r.diary, model: r.model, errors: r.errors, state: r.state } };
      } catch (e) {
        throw e; // 锁冲突 409 由包装层映射
      }
    },

    async 'POST /__tt/guard/scan'() {
      const s = await refresh();
      const r = await locks.run('guard', '评论守护', () => runGuard({ api, dataDir, settings: s, manual: true, now: nowDate(), modelOpts: modelOpts() }));
      return { status: 200, body: { ok: r.ok, manual: true, targetCount: r.targetCount, scanned: r.scanned, planned: r.planned, written: r.written, skipped: r.skipped, errors: r.errors, lastResult: r.lastResult } };
    },

    async 'POST /__tt/publish'(ctxR) {
      const r = await toolImpl.tt_post_weitoutiao(ctxR.body || {});
      return { status: 200, body: r };
    },

    async 'POST /__tt/publish/article'(ctxR) {
      const r = await toolImpl.tt_post_article(ctxR.body || {});
      return { status: 200, body: r };
    },

    async 'POST /__tt/interact'(ctxR) {
      const r = await toolImpl.tt_interact(ctxR.body || {});
      return { status: 200, body: r };
    },

    async 'GET /__tt/archive'(ctxR) {
      const p = qs(ctxR.url);
      const months = await listArchiveMonths(dataDir);
      if (p.get('all') === '1') {
        const latest = months[0] || '';
        const latestContent = latest ? await readArchive(dataDir, latest) : '';
        return { status: 200, body: { ok: true, months, latest, latestContent } };
      }
      const month = String(p.get('month') || months[0] || '').trim();
      if (!month) return { status: 200, body: { ok: true, months, month: '', content: '' } };
      if (!/^\d{4}-\d{2}$/.test(month)) return { status: 400, body: { ok: false, code: 'BAD_ARGS', error: 'month 格式应为 YYYY-MM' } };
      const content = await readArchive(dataDir, month);
      return { status: 200, body: { ok: true, months, month, content } };
    },

    async 'GET /__tt/runlog'(ctxR) {
      const items = await readRunLog(dataDir, { limit: clampInt(qs(ctxR.url).get('n'), 1, 200, 24) });
      return { status: 200, body: { ok: true, count: items.length, items } };
    },

    async 'GET /__tt/risk'() {
      return { status: 200, body: { ok: true, current: currentRisk(dataDir, { now: nowFn() }), state: readRiskState(dataDir), log: readRiskLog(dataDir, { limit: 20 }) } };
    },

    async 'POST /__tt/risk/clear'() {
      clearRisk(dataDir, { by: 'panel', now: nowFn() });
      return { status: 200, body: { ok: true, current: currentRisk(dataDir, { now: nowFn() }) } };
    },

    async 'GET /__tt/sessions'() {
      return { status: 200, body: { ok: true, ...(await listSessionBriefs()) } };
    },

    async 'GET /__tt/wake'() {
      const s = await refresh();
      const st = await readWake(dataDir);
      return {
        status: 200,
        body: {
          ok: true,
          settings: { wakeOn: s.wakeOn, wakeSessionId: s.wakeSessionId, wakeIntervalSec: s.wakeIntervalSec, wakeTypes: s.wakeTypes, wakeMaxItems: s.wakeMaxItems, wakeMinGapSec: s.wakeMinGapSec, wakeMaxPerHour: s.wakeMaxPerHour, wakePaused: s.wakePaused, autoPaused: s.autoPaused, quietHours: s.quietHours },
          pending: st.pending,
          pendingCount: st.pending.length,
          state: { lastPollAt: st.lastPollAt, lastError: st.lastError, lastResult: st.lastResult, lastWakeAt: st.lastWakeAt, wakes: st.wakes },
          log: await readWakeLog(dataDir, { limit: 12 }),
          sessions: await listSessionBriefs(),
          wakeTypes: WAKE_TYPES,
        },
      };
    },

    async 'POST /__tt/wake'(ctxR) {
      const body = ctxR.body && typeof ctxR.body === 'object' ? ctxR.body : {};
      const patch = {};
      for (const k of ['wakeOn', 'wakeSessionId', 'wakeIntervalSec', 'wakeTypes', 'wakeMaxItems', 'wakeMinGapSec', 'wakeMaxPerHour', 'wakePaused']) {
        if (k in body) patch[k] = body[k];
      }
      if ('wakeSessionId' in patch && typeof patch.wakeSessionId === 'string' && patch.wakeSessionId.trim() && !SESSION_ID_RE.test(patch.wakeSessionId.trim())) {
        return { status: 400, body: { ok: false, code: 'BAD_SESSION_ID', error: 'wakeSessionId 格式应为 session-…（只允许字母数字 . _ -）' } };
      }
      const next = await saveSettings(dataDir, patch);
      cached = next;
      return { status: 200, body: { ok: true, settings: { wakeOn: next.wakeOn, wakeSessionId: next.wakeSessionId, wakeIntervalSec: next.wakeIntervalSec, wakeTypes: next.wakeTypes, wakeMaxItems: next.wakeMaxItems, wakeMinGapSec: next.wakeMinGapSec, wakeMaxPerHour: next.wakeMaxPerHour, wakePaused: next.wakePaused } } };
    },

    async 'POST /__tt/wake/ack'(ctxR) {
      const body = ctxR.body && typeof ctxR.body === 'object' ? ctxR.body : {};
      const all = body.all === true;
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      if (!all && !ids.length) return { status: 400, body: { ok: false, code: 'BAD_ARGS', error: '需要 ids 数组或 all:true' } };
      const r = await ackEvents(dataDir, { ids, all });
      return { status: 200, body: { ok: true, ...r } };
    },

    async 'POST /__tt/wake/test'() {
      const s = await refresh();
      if (!SESSION_ID_RE.test(String(s.wakeSessionId || ''))) {
        return { status: 400, body: { ok: false, code: 'NO_SESSION', error: '未绑定负责会话 id（需 session-… 格式）' } };
      }
      const sc = sessionController();
      if (!sc) return { status: 409, body: { ok: false, code: 'NO_SESSION_CONTROLLER', error: 'sessionController 不可用，无法发送测试唤醒' } };
      const busy = await readSessionBusy(sc, s.wakeSessionId);
      if (busy && (busy.running === true || busy.busy === true || busy.status === 'running')) {
        return { status: 409, body: { ok: false, code: 'SESSION_BUSY', error: '负责会话正忙，稍后再试' } };
      }
      const text = '头条潮：这是一条测试唤醒（不会消耗待处理队列）。';
      try {
        const r = await sc.prompt(buildPromptRequest(s.wakeSessionId, text, 'test'), AbortSignal.timeout(20000));
        if (r && (r.ok === false || r.accepted === false)) throw new Error(String(r.error || 'sessionController.prompt 返回失败'));
      } catch (e) {
        const msg = errorText(e);
        await appendWakeLog(dataDir, { type: 'test', ok: false, sessionId: s.wakeSessionId, error: msg }).catch(() => {});
        return { status: 502, body: { ok: false, code: 'WAKE_FAILED', error: '测试唤醒发送失败：' + msg } };
      }
      await appendWakeLog(dataDir, { type: 'test', ok: true, sessionId: s.wakeSessionId, count: 0 }).catch(() => {});
      return { status: 200, body: { ok: true, sessionId: s.wakeSessionId, sent: true, message: '测试唤醒已发送（队列未消耗）' } };
    },

    async 'GET /__tt/model/routes'() {
      const s = await refresh();
      const rs = await routeStatus(s, modelOpts());
      const status = await modelStatus(s, modelOpts()).catch((e) => ({ ready: false, error: errorText(e) }));
      return { status: 200, body: { ok: true, ...rs, status } };
    },

    async 'GET /__tt/model/status'() {
      const s = await refresh();
      const status = await modelStatus(s, modelOpts()).catch((e) => ({ ready: false, error: errorText(e) }));
      return { status: 200, body: { ok: true, status } };
    },

    async 'POST /__tt/model/test'() {
      const s = await refresh();
      try {
        const r = await testModel(s, modelOpts());
        return { status: 200, body: r };
      } catch (e) {
        return { status: 200, body: { ok: false, error: '模型测试失败：' + errorText(e) } };
      }
    },

    async 'GET /__tt/api/status'() {
      return { status: 200, body: { ok: true, version: VERSION, probedAt: '2026-12-19 19:40 +08:00', api: apiStatusList() } };
    },
  };

  // ── 工具定义（名称 / 描述 / 参数简写 / 实现）────────────────
  const common = (extra = {}) => ({ dry: { type: 'boolean', description: '干跑（默认 true）：true=不产生真实写；false=真实写（需 confirm:true 且写总开关 allowWrites 开启）', default: true }, confirm: { type: 'boolean', description: '真实写必须显式传 true 确认；干跑不需要', default: false }, ...extra });

  const toolDefs = [
    {
      name: 'tt_hot',
      description: '读取今日头条热榜（匿名接口，已实测）。返回排名、标题、热度、链接等。',
      parameters: { limit: { type: 'number', description: '返回条数 1–50，默认 50', default: 50 } },
      execute: toolImpl.tt_hot,
    },
    {
      name: 'tt_search',
      description: '按关键词搜索今日头条内容。优先 Web API（pd=information，2026-12-20 登录态实测：标题/摘要/来源/链接）；API 返回空/失败时自动走今日头条搜索页 DOM 兜底（so.toutiao.com，标题/链接为页面解析，作者/摘要可能为空）。失败会如实报错并带原文。',
      parameters: { keyword: { type: 'string', description: '搜索关键词', required: true }, limit: { type: 'number', description: '返回条数 1–50，默认 20', default: 20 } },
      execute: toolImpl.tt_search,
    },
    {
      name: 'tt_article',
      description: '读取一篇头条文章的标题/作者/时间/正文（经专用 Edge 页面 DOM 提取；2026-12-20 匿名实测已通过；/trending/ 话题页会明确报错；需要专用 Edge 频道已开启）。',
      parameters: { id: { type: 'string', description: '文章数字 id 或 https://www.toutiao.com/article/… 链接', required: true } },
      execute: toolImpl.tt_article,
    },
    {
      name: 'tt_item',
      description: '读取一条微头条/内容详情的标题/作者/时间/正文（经专用 Edge 页面 DOM 提取；/w/{id}/ 路径与选择器已实测，2026-12-20）。',
      parameters: { id: { type: 'string', description: '内容数字 id 或 toutiao.com 内容链接', required: true } },
      execute: toolImpl.tt_item,
    },
    {
      name: 'tt_comments',
      description: '读取文章/内容页的评论列表（页面 DOM 提取；2026-12-20 匿名实测已通过，评论异步加载最多等 14 秒；提取不到会如实报错）。',
      parameters: { id: { type: 'string', description: '文章/内容数字 id 或链接', required: true }, limit: { type: 'number', description: '最多返回条数 1–50，默认 20', default: 20 } },
      execute: toolImpl.tt_comments,
    },
    {
      name: 'tt_me',
      description: '查看头条登录态与账号公开信息：只报登录结果、cookie 名与数量（不回显 cookie 值）以及尽力而为的昵称。不主动拉起浏览器。',
      parameters: {},
      execute: toolImpl.tt_me,
    },
    {
      name: 'tt_open_login',
      description: '打开专用 Edge（独立 profile 与调试端口）并进入 https://mp.toutiao.com/ 登录页；不替用户登录。登录后请再调 tt_me 确认。',
      parameters: {},
      execute: toolImpl.tt_open_login,
    },
    {
      name: 'tt_post_weitoutiao',
      description: '发布微头条（CDP：正文 + 最多 9 张本地图）。默认干跑只填表不点发布；真实发布需 dry:false + confirm:true + 设置 allowWrites:true + 未在风控冷却，且发布后必须核对微头条列表「共 N 条内容」计数增加才判成功。会先检查/清理回填草稿，清不掉明确失败并停下，不叠发。',
      parameters: {
        text: { type: 'string', description: '微头条正文（1–2000 字）', required: true },
        images: { type: 'array', description: '本地图片绝对路径数组（jpg/jpeg/png/webp/bmp/gif，最多 9 张），默认为空', items: { type: 'string' } },
        ...common(),
      },
      execute: toolImpl.tt_post_weitoutiao,
    },
    {
      name: 'tt_post_article',
      description: '发布头条文章。标题 5–30 字、正文必填、封面必选（single=1 张 / triple=3 张本地图，须在数据目录或 imageRoots 且过安全校验；三图需 3 张不同的大图，封面过小会被平台拒）。默认干跑只校验；真实发布需 dry:false+confirm:true+allowWrites:true，走 CDP 文章发布页（2026-12-20 登录态实测：标题/正文/单图封面/三图封面/预览并发布/文章列表核对）。发布页没有分类/标签入口：带 category/tags 的真实发布会明确拒绝（CATEGORY_TAGS_UNSUPPORTED），不静默忽略。检测到草稿会 DRAFT_EXISTS 停止，不覆盖；发布后如弹「作品同步授权」一律取消，不代开多平台同步。',
      parameters: {
        title: { type: 'string', description: '文章标题（5–30 字）', required: true },
        body: { type: 'string', description: '文章正文（纯文本或简单 HTML，不允许 <script>）', required: true },
        coverMode: { type: 'string', description: '封面模式：single（单图 1 张）或 triple（三图 3 张），文章必选', enum: ['single', 'triple'], required: true },
        coverImages: { type: 'array', description: '封面本地图片路径数组（single 需 1 张，triple 需 3 张）', items: { type: 'string' } },
        category: { type: 'string', description: '分类名称（可选，≤20 字）' },
        tags: { type: 'array', description: '标签数组（可选，最多 10 个）', items: { type: 'string' } },
        ...common(),
      },
      execute: toolImpl.tt_post_article,
    },
    {
      name: 'tt_interact',
      description: '对文章/内容/视频做点赞/取消赞/收藏/取消收藏/评论。默认干跑只校验不写；真实写需 dry:false + confirm:true + allowWrites:true。真实写走文章页、/w/ 内容页、/video/ 视频页 CDP 页面操作（2026-12-20 登录态实测：文章页与 /w/ 的 like/fav/comment/reply；/video/ 的底部动作条 like/favour 与右侧评论抽屉 comment/reply；评论支持一级评论与楼中楼 replyTo=floor）。其它内容页未接，失败会如实报错，不假装成功。',
      parameters: {
        action: { type: 'string', description: '互动动作', enum: ['like', 'unlike', 'fav', 'unfav', 'comment'], required: true },
        targetId: { type: 'string', description: '文章/内容 id 或链接', required: true },
        text: { type: 'string', description: '评论正文（action=comment 时必填，≤300 字）' },
        replyTo: { type: 'string', description: '仅 comment：楼中楼回复的评论 floor（1 起整数，来自 tt_comments 返回的 floor）；不填=发一级评论' },
        ...common(),
      },
      execute: toolImpl.tt_interact,
    },
    {
      name: 'tt_inbox_pending',
      description: '查看负责会话唤醒通道里待处理的动态（来自新热榜/发布结果等唤醒源，尚未投递给负责会话）。',
      parameters: {},
      execute: toolImpl.tt_inbox_pending,
    },
    {
      name: 'tt_inbox_ack',
      description: '确认处理完唤醒队列里的动态：传 ids 数组精确确认，或 all:true 全部确认。',
      parameters: { ids: { type: 'array', description: '要确认的事件 id 数组', items: { type: 'string' } }, all: { type: 'boolean', description: 'true=确认全部待处理事件', default: false } },
      execute: toolImpl.tt_inbox_ack,
    },
  ];

  const tools = toolDefs.map((d) => {
    const parameters = toToolParameters(d.parameters);
    return {
      name: d.name,
      description: d.description,
      parameters,
      async execute(args = {}) {
        const raw = await d.execute(args && typeof args === 'object' ? args : {});
        return losslessJson(raw === undefined ? { ok: true } : raw);
      },
    };
  });

  // ── 路由表 ──────────────────────────────────────────────────
  const ROUTES = [
    { method: 'GET', path: '/__tt/settings', title: '读设置与模型状态' },
    { method: 'POST', path: '/__tt/settings', title: '保存设置 / 保存或清除模型密钥（拓扑串行）' },
    { method: 'GET', path: '/__tt/pond', title: '面板聚合数据（不联网、不拉起 Edge）' },
    { method: 'GET', path: '/__tt/capabilities', title: '能力与接口台账' },
    { method: 'GET', path: '/__tt/hot', title: '热榜' },
    { method: 'GET', path: '/__tt/search', title: '搜索' },
    { method: 'GET', path: '/__tt/detail', title: '文章/内容详情' },
    { method: 'GET', path: '/__tt/comments', title: '评论' },
    { method: 'GET', path: '/__tt/login/status', title: '登录状态（不拉起浏览器）' },
    { method: 'POST', path: '/__tt/login/start', title: '面板扫码登录：打开登录页并截取二维码' },
    { method: 'POST', path: '/__tt/login/poll', title: '面板扫码登录：轮询登录态与登录页' },
    { method: 'POST', path: '/__tt/login/open', title: '打开专用 Edge 登录页' },
    { method: 'POST', path: '/__tt/patrol', title: '手动巡检' },
    { method: 'POST', path: '/__tt/guard/scan', title: '手动评论守护' },
    { method: 'POST', path: '/__tt/publish', title: '发布微头条（干跑默认）' },
    { method: 'POST', path: '/__tt/publish/article', title: '文章发布（默认干跑校验；真实走 CDP 文章发布页）' },
    { method: 'POST', path: '/__tt/interact', title: '互动（干跑默认）' },
    { method: 'GET', path: '/__tt/archive', title: '日记月归档' },
    { method: 'GET', path: '/__tt/runlog', title: '运行日志' },
    { method: 'GET', path: '/__tt/risk', title: '风控状态与日志' },
    { method: 'POST', path: '/__tt/risk/clear', title: '解除风控冷却' },
    { method: 'GET', path: '/__tt/sessions', title: '会话列表（唤醒绑定用）' },
    { method: 'GET', path: '/__tt/wake', title: '唤醒通道状态' },
    { method: 'POST', path: '/__tt/wake', title: '保存唤醒设置' },
    { method: 'POST', path: '/__tt/wake/ack', title: '确认唤醒事件' },
    { method: 'POST', path: '/__tt/wake/test', title: '发送测试唤醒' },
    { method: 'GET', path: '/__tt/model/routes', title: '模型线路与状态' },
    { method: 'GET', path: '/__tt/model/status', title: '模型状态（脱敏）' },
    { method: 'POST', path: '/__tt/model/test', title: '测试模型线路（脱敏）' },
    { method: 'GET', path: '/__tt/api/status', title: '接口真实性台账' },
  ];

  // ── 路由包装：读 body、写 JSON、错误映射 ────────────────────
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      if (req && req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return resolve(req.body);
      if (req && typeof req.body === 'string') {
        if (!req.body.trim()) return resolve({});
        try {
          return resolve(JSON.parse(req.body));
        } catch {
          return reject(new GateError('请求体不是合法 JSON', 'BAD_JSON', 400));
        }
      }
      let size = 0;
      const chunks = [];
      let done = false;
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        fn(v);
      };
      req.on?.('data', (c) => {
        size += c.length;
        if (size > 1_048_576) {
          finish(reject, new GateError('请求体过大（>1MB）', 'BODY_TOO_LARGE', 413));
          req.destroy?.();
          return;
        }
        chunks.push(c);
      });
      req.on?.('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) return finish(resolve, {});
        try {
          const j = JSON.parse(text);
          finish(resolve, j && typeof j === 'object' && !Array.isArray(j) ? j : {});
        } catch {
          finish(reject, new GateError('请求体不是合法 JSON', 'BAD_JSON', 400));
        }
      });
      req.on?.('error', (e) => finish(reject, e));
    });

  const sendJson = (res, status, body) => {
    const payload = JSON.stringify(losslessJson(body));
    if (res && typeof res.writeHead === 'function') {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(payload);
    } else if (res && typeof res.end === 'function') {
      res.statusCode = status;
      res.end(payload);
    }
  };

  const mapError = (e) => {
    let status = 500;
    let code = e?.code || '';
    if (e instanceof SingleFlightError || e?.code === 'BUSY') status = 409;
    else if (e instanceof RiskCooldownError) status = 423;
    else if (e instanceof UnverifiedError) status = 501;
    else if (e instanceof GateError) status = e.status || 400;
    else if (e?.name === 'HttpError') status = e.status === 401 ? 401 : 502;
    else if (e?.name === 'PublishError') status = { VALIDATION: 400, ARTICLE_UNCONNECTED: 422, LOGIN_REQUIRED: 401, ACCOUNT_BLOCKED: 409, DRAFT_BLOCKED: 409 }[e.code] || 502;
    else if (Number.isInteger(e?.status) && e.status >= 400 && e.status < 600) status = e.status;
    const body = { ok: false, code, error: errorText(e) };
    if (e?.evidence && typeof e.evidence === 'object') body.evidence = e.evidence;
    if (e?.code === 'RISK_COOLDOWN' && e.until) body.until = e.until;
    return { status, body };
  };

  /** 生成 Node 风格 handler：handler(req, res) */
  const handlers = {};
  for (const r of ROUTES) {
    const key = r.method + ' ' + r.path;
    const impl = routeImpl[key];
    handlers[r.path] = handlers[r.path] || {};
    handlers[r.path][r.method] = async (req, res) => {
      try {
        const url = new URL(req?.url || r.path, 'http://localhost');
        let body = {};
        if (r.method === 'POST') body = await readBody(req);
        const ctxR = { req, res, url, body };
        const out = await impl(ctxR);
        sendJson(res, out?.status || 200, out?.body ?? { ok: true });
      } catch (e) {
        const m = mapError(e);
        sendJson(res, m.status, m.body);
      }
    };
  }

  /** 测试与本地调用友好：直接按「方法 + 路径」调 handler，返回 {status, body} */
  const invoke = async (method, pathWithQuery, body = {}) => {
    const u = new URL(pathWithQuery, 'http://localhost');
    const table = handlers[u.pathname];
    if (!table || !table[method]) return { status: 404, body: { ok: false, code: 'NOT_FOUND', error: `未知路由 ${method} ${u.pathname}` } };
    let captured = { status: 200, body: null, ended: false };
    const res = {
      statusCode: 200,
      writeHead(s) {
        captured.status = s;
      },
      end(payload) {
        captured.ended = true;
        try {
          captured.body = payload ? JSON.parse(payload) : null;
        } catch {
          captured.body = payload;
        }
      },
    };
    const req = { url: u.pathname + u.search, method, body };
    await table[method](req, res);
    return { status: captured.status, body: captured.body };
  };

  // ── 后台定时器 ─────────────────────────────────────────────
  let ticker = null;
  let lastWakePoll = 0;
  let lastAutoCheck = 0;
  let ticking = false;
  const autoTick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      const s = await refresh();
      const nowMs = nowFn();
      // 唤醒：轮询（wakeOn 时）与投递（wakePaused 只停投递）
      if (s.wakeOn && nowMs - lastWakePoll >= Math.max(20, Number(s.wakeIntervalSec) || 45) * 1000) {
        lastWakePoll = nowMs;
        try {
          await pollInbox({ api, dataDir, settings: s, now: nowDate() });
        } catch {
          /* pollInbox 内部已记录 lastError */
        }
        if (!s.autoPaused) await deliverWake({ manual: false }).catch(() => {});
      }
      // 巡检（自动）
      if (s.autoRun && !s.autoPaused && !inQuietHours(s.quietHours, nowDate()) && !locks.isHeld('patrol')) {
        const st = await readPatrolState(dataDir, nowDate());
        const due = st.runsToday < (Number(s.runsPerDay) || 0) && (!st.lastRun || nowMs - Date.parse(st.lastRun) >= (Number(s.autoEveryMinutes) || 60) * 60_000);
        if (due) {
          await locks.run('patrol', '自动巡检', () => runPatrol({ api, dataDir, settings: s, manual: false, now: nowDate(), modelOpts: modelOpts() })).catch(() => {});
        }
      }
      // 评论守护（自动）
      if (s.guardOn && !s.autoPaused && !inQuietHours(s.quietHours, nowDate()) && !locks.isHeld('guard')) {
        const gs = await readGuardState(dataDir, nowDate());
        const due = !gs.lastScan || nowMs - Date.parse(gs.lastScan) >= (Number(s.guardPollMinutes) || 5) * 60_000;
        if (due) {
          await locks.run('guard', '评论守护', () => runGuard({ api, dataDir, settings: s, manual: false, now: nowDate(), modelOpts: modelOpts() })).catch(() => {});
        }
      }
      lastAutoCheck = nowMs;
    } catch {
      /* 定时器不向宿主抛错 */
    } finally {
      ticking = false;
    }
  };

  const startTimers = () => {
    if (ticker) return;
    if (opts.timers === false) return;
    ticker = setInterval(() => {
      autoTick().catch(() => {});
    }, opts.tickMs || 10_000);
    if (typeof ticker.unref === 'function') ticker.unref();
  };
  const stopTimers = () => {
    if (ticker) clearInterval(ticker);
    ticker = null;
  };

  const app = {
    version: VERSION,
    dataDir,
    locks,
    auth,
    api,
    refresh,
    tools,
    ROUTES,
    handlers,
    sendJson,
    invoke,
    buildPond,
    toolImpl,
    deliverWake,
    autoTick,
    startTimers,
    stopTimers,
    get settings() {
      return cached;
    },
    get timerActive() {
      return ticker !== null;
    },
    async init() {
      await refresh();
      await mkdir(dataDir, { recursive: true });
      return app;
    },
  };
  return app;
}

// ═══════════════════════════════════════════════════════════════════════════
// DSH 插件入口
// ═══════════════════════════════════════════════════════════════════════════

export function apply(ctx, config = {}) {
  let app;
  try {
    app = createApp(config || {}, { ctx });
  } catch {
    // 配置非法（如 dataDir 不是绝对路径）时回落默认目录，不让插件加载阶段抛错拖垮宿主
    app = createApp({}, { ctx });
  }
  // 注意：apply 必须保持同步且返回 undefined/清理函数——Cordis 会把 async apply 的 resolve 值当 effect，
  // 返回 app 对象会触发 TypeError: Invalid effect 导致整个插件不激活。init 放到后台异步跑，失败不阻断加载。
  try {
    Promise.resolve(app.init()).catch(() => {});
  } catch {
    /* 数据目录创建/读取失败不阻断加载：工具与路由仍注册，后续调用会如实报错 */
  }

  // 注册工具：参数走标准 JSON Schema；execute 输出经 losslessJson（无 undefined 键）
  // output.schema 必须是 object（execute 返回对象）；render 返回 text 内容块数组（与同门 xhs/zhihu 一致）
  const textOutput = {
    schema: { type: 'object', properties: {}, additionalProperties: true },
    render: (_args, value) => [
      { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
    ],
  };
  // 单个工具注册失败不中断其余工具注册，也不向宿主抛错
  const toolsSvc = ctx && ctx.tools;
  if (toolsSvc && typeof toolsSvc.register === 'function') {
    for (const t of app.tools) {
      try {
        toolsSvc.register({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          output: textOutput,
          execute: async (args) => t.execute(args),
        });
      } catch (e) {
        // 单个工具注册失败不拖垮宿主，但不能静默吞掉：留下可排查的告警
        try {
          console.warn(`[toutiao-tide] 工具注册失败（已跳过）：${t && t.name}: ${e && e.message ? e.message : e}`);
        } catch {
          /* ignore */
        }
      }
    }
  }

  // 注册路由：DSH 这一版 webServer 契约是 register({kind:'exact', path, handler})，handler 是 Node 风格 (req,res)。
  // 同一路径 GET/POST 各一个方法：一个 path 只注册一次，由分发器按 req.method 选。
  // webServer 可能比插件晚就绪：先取早的，取不到就 ctx.inject 等它。
  const uniquePaths = [...new Set(app.ROUTES.map((r) => r.path))];
  const registerRoutes = (server) => {
    const disposers = [];
    for (const p of uniquePaths) {
      const dispatch = async (req, res) => {
        try {
          const method = String(req?.method || 'GET').toUpperCase();
          const fn = app.handlers[p]?.[method];
          if (!fn) {
            app.sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: `该路径不支持 ${method}` });
            return;
          }
          await fn(req, res);
        } catch (e) {
          // 兜底：处理函数未捕获异常也不能拖垮宿主或变成未处理 rejection
          try {
            if (res && !res.writableEnded && !res.headersSent) app.sendJson(res, 500, { ok: false, code: 'INTERNAL', error: errorText(e) });
            else if (res && !res.writableEnded) res.end();
          } catch {
            /* ignore */
          }
        }
      };
      try {
        const d = server.register({ kind: 'exact', path: p, handler: dispatch });
        if (typeof d === 'function') disposers.push(d);
      } catch (e) {
        // 单条路由注册失败不影响其余路由，但留告警
        try {
          console.warn(`[toutiao-tide] 路由注册失败（已跳过）：${p}: ${e && e.message ? e.message : e}`);
        } catch {
          /* ignore */
        }
      }
    }
    return () => {
      for (const d of disposers) {
        try {
          d();
        } catch {
          /* ignore */
        }
      }
    };
  };
  // 生命周期：路由挂载、定时器都放进 ctx.effect（与同门 xiaohongshu-tide 一致；在 effect 内 ctx.inject 才会被 Cordis 跟踪）
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => {
        let routeDispose = null;
        const attachRoutes = (server) => {
          if (routeDispose || !server || typeof server.register !== 'function') return;
          routeDispose = registerRoutes(server);
        };
        try {
          const early = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
          if (early && typeof early.register === 'function') attachRoutes(early);
          else if (typeof ctx.inject === 'function') {
            ctx.inject(['webServer'], (webCtx) => {
              const late = webCtx && typeof webCtx.get === 'function' ? webCtx.get('webServer') : webCtx && webCtx.webServer;
              if (late && typeof late.register === 'function') attachRoutes(late);
            });
          }
        } catch {
          /* 宿主暂未提供 webServer：工具仍可用，面板路由等下次 */
        }
        return () => {
          if (typeof routeDispose === 'function') {
            try {
              routeDispose();
            } catch {
              /* ignore */
            }
            routeDispose = null;
          }
        };
      });
      ctx.effect(() => {
        app.startTimers();
        return () => app.stopTimers();
      });
    } catch {
      // 宿主 effect 异常时不留下孤儿定时器
      try {
        app.stopTimers();
      } catch {
        /* ignore */
      }
    }
  } else {
    app.startTimers();
  }

  // Cordis 的 apply 返回值会被当作 effect：返回 undefined（不返回 app 对象）
  return undefined;
}

export default { name: PLUGIN_NAME, version: VERSION, inject, apply,
  // 供静态检查/测试引用
  _exports: { toToolParameters, losslessJson, dataDirOf, createApp, GateError, TOOL_NAMES },
};