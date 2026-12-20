/**
 * 头条读/写接口层 + 接口真实性台账 API_STATUS。
 *
 * 原则：
 *   - 每个接口在 API_STATUS 里如实标注 status（verified / reference / unverified / unconnected / local）
 *     与 access（anonymous / cookie / dom / cdp / local），面板「接口台账」与 README 同源。
 *   - 失败一律抛出（带状态码与脱敏原文），不返回空数组冒充成功。
 *   - 需要登录态的接口先走匿名/直连，失败时若专用 Edge 在线可走页面 DOM；未实现的写接口抛 UnverifiedError。
 * ============================================================================
 */
import { getJson, HttpError, shortBody, SITE, UA_DESKTOP, redact } from './http.js';

export class UnverifiedError extends Error {
  constructor(message, feature = '') {
    super(message);
    this.name = 'UnverifiedError';
    this.code = 'UNVERIFIED';
    this.status = 501;
    this.feature = feature;
  }
}

const HOT_URL = 'https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc';
const SEARCH_URL = 'https://www.toutiao.com/api/search/content/';
const ARTICLE_BASE = 'https://www.toutiao.com/article/';
const ITEM_BASE = 'https://www.toutiao.com/w/';

/**
 * 接口台账（与面板「接口台账」同源）。
 * verified     = 2026-12-19 热榜匿名探针实测；2026-12-20 文章+评论专用 Edge 匿名 DOM 实测（单篇）
 * reference    = 入口/流程有旧记录（上游参考实现 dry），登录态真发未验证
 * unverified   = 地址/选择器/返回结构未在登录态实测
 * unconnected  = 本轮明确未接入（绝不用别的通道顶替）
 * local        = 纯本地能力
 */
export const API_STATUS = Object.freeze({
  hot: {
    id: 'hot',
    label: '热榜',
    method: 'GET',
    endpoint: HOT_URL,
    access: 'anonymous',
    auth: false,
    status: 'verified',
    note: '匿名可达：data 数组 50 条，字段 Title/Url/HotValue/ClusterIdStr/Label/LabelUrl',
    probe: { at: '2026-12-19 19:40 +08:00', http: 200, ms: 295, result: 'data 50 条，字段正常' },
  },
  search: {
    id: 'search',
    label: '搜索',
    method: 'Cookie GET（pd=information）',
    endpoint: SEARCH_URL + '?keyword=…&pd=information&action_type=pagination&format=json&from=search_tab&cur_tab=1&count=…',
    access: 'cookie',
    auth: true,
    status: 'verified',
    note: '2026-12-20 登录态实测：keyword + pd=information + action_type=pagination + format=json + from=search_tab + cur_tab=1 + count 返回文章结果（标题/摘要/来源/链接，10 条）；旧参数（aid/app_name/autoload/pd=synthesis）返回 0 条或卡片流；API 空/失败仍走 so.toutiao.com 搜索页 DOM 兜底',
    probe: { at: '2026-12-20 11:20 +08:00', http: 200, result: 'pd=information count=10 文章条目（标题/摘要/来源/链接）' },
  },
  article: {
    id: 'article',
    label: '文章详情',
    method: 'CDP DOM',
    endpoint: ARTICLE_BASE + '{id}/',
    access: 'dom',
    auth: false,
    status: 'verified',
    note: '主站文章页是前端渲染（匿名 HTML 空壳），正文靠专用 Edge 页面 DOM 提取；2026-12-20 匿名实测成功（标题/作者/正文 2849 字）；热榜话题页 /trending/ 不是文章页，已明确拒绝',
    probe: { at: '2026-12-20 01:05 +08:00', http: 200, ms: 979, result: '专用 Edge DOM 提取成功：标题/作者/正文 2849 字' },
  },
  item: {
    id: 'item',
    label: '微头条/内容详情',
    method: 'CDP DOM',
    endpoint: ITEM_BASE + '{id}/',
    access: 'dom',
    auth: false,
    status: 'verified',
    note: '2026-12-20 登录态实测：/w/{id}/ 内容页 DOM 提取（h1 / .author-info / article/.weitoutiao-html；作者、时间、正文成功）',
  },
  comments: {
    id: 'comments',
    label: '评论',
    method: 'CDP DOM',
    endpoint: '文章/内容页评论区',
    access: 'dom',
    auth: false,
    status: 'verified',
    note: '从文章页 DOM 提取（.ttp-comment-item / .user-name / .content）；2026-12-20 专用 Edge 匿名实测成功（需等待评论异步加载，最多 14 秒）；未提取到会如实报错',
    probe: { at: '2026-12-20 01:05 +08:00', http: 200, result: '专用 Edge DOM 提取成功（评论列表异步加载后读取）' },
  },
  me: {
    id: 'me',
    label: '登录态/账号信息',
    method: 'CDP cookie + DOM',
    endpoint: 'https://mp.toutiao.com/profile_v4/',
    access: 'cookie+dom',
    auth: false,
    status: 'verified',
    note: '登录判定=专用 Edge profile 里 toutiao.com 域 sessionid cookie 存在（只报名字不回显值，2026-12-20 登录态实测）；昵称读取为 mp 个人页 .auth-avator-name DOM（2026-12-20 实测到账号昵称，非官方接口；页面改版时可能为空）',
  },
  weitoutiao: {
    id: 'weitoutiao',
    label: '微头条发布',
    method: 'CDP',
    endpoint: 'https://mp.toutiao.com/profile_v4/weitoutiao/publish',
    access: 'cdp',
    auth: true,
    status: 'reference',
    note: '入口/正文编辑器/发布按钮/「共 N 张」草稿图计数/「共 N 条内容」列表计数来自上游参考实现 dry 记录（曾真发被「请完善账号信息，解锁发布权益」拦，属账号资料问题）；草稿清理、图片「确定」弹窗、发布后计数核对本轮用假 CDP 测试，真机未验证',
  },
  articlePublish: {
    id: 'articlePublish',
    label: '文章发布',
    method: 'CDP DOM（文章发布页）',
    endpoint: 'https://mp.toutiao.com/profile_v4/graphic/publish',
    access: 'cdp',
    auth: true,
    status: 'verified',
    note: '2026-12-20 登录态实测：标题 textarea、.ProseMirror 正文、单图与三图封面上传（.article-cover-radio-group 单选只认真实鼠标点 label；.article-cover-add → input[type=file] → 上传弹窗「确定」；3 张 ≥1200×1200 不同图才全部保留（尺寸/去重由平台判定；图片尺寸过小等拒绝映射 COVER_REJECTED））、预览并发布 → 手机预览 → 确认发布 → /profile_v4/graphic/articles 列表核对（标题/审核中/共 N 条）；发布后「作品同步授权」一律取消。页面没有分类/标签入口；带 category/tags 的真实发布拒绝（CATEGORY_TAGS_UNSUPPORTED）。检测到草稿（继续编辑）DRAFT_EXISTS 停止不覆盖',
  },
  like: { id: 'like', label: '点赞', method: 'CDP DOM（文章 / 内容 / 视频页）', endpoint: '文章/内容页 .detail-like；视频页 .video-action-button.like', access: 'cdp', auth: true, status: 'verified', note: '2026-12-20 登录态实测：文章页 .detail-like[aria-pressed] 122↔123；/w/ 内容页 0↔1；/video/ 视频页 .video-action-button.like 的 active class 与 .like-count（约 339↔342，随线上波动）并校验状态；其它内容页未接' },
  fav: { id: 'fav', label: '收藏', method: 'CDP DOM（文章 / 内容 / 视频页）', endpoint: '文章/内容页 .detail-interaction-collect；视频页 .video-action-button.favour', access: 'cdp', auth: true, status: 'verified', note: '2026-12-20 登录态实测：文章页 .detail-interaction-collect[aria-pressed]；/w/ 内容页；/video/ 视频页 .video-action-button.favour 的 active class 与 .favour-count（63↔65，随线上波动）并校验状态；其它内容页未接' },
  comment: { id: 'comment', label: '评论', method: 'CDP DOM（文章 / 内容 / 视频页）', endpoint: '文章/内容页 .comment-textarea + .submit-btn；视频页先点 .video-action-button.comment 开抽屉', access: 'cdp', auth: true, status: 'verified', note: '2026-12-20 登录态实测：真实鼠标点击提交，文章页 47→48、/w/、/video/（抽屉内，评论 26→27）；楼中楼 replyTo=floor 在文章页与 /video/ 均实测（视频回复「青柠」成功）；评论校验必须出现原文' },
  notifications: { id: 'notifications', label: '通知/新评论源', method: 'CDP DOM（mp 页面）', endpoint: 'mp.toutiao.com/profile_v4/manage/comment/all + /personal/message', access: 'cdp', auth: true, status: 'verified', note: '2026-12-20 登录态实测：评论管理页 .all-comment-item-wrap（跳过作者=我 的自评）与消息中心 .conversation-box[data-id] 均可解析；唤醒 comment/notify 源首次轮询做基线，之后新条目入队' },
});

export function apiStatusList() {
  return Object.values(API_STATUS).map((x) => ({ ...x, probe: x.probe ? { ...x.probe } : null }));
}

/** HTML→纯文本清洗：去标签、解常见实体、压空白 */
export function cleanText(input, max = 4000) {
  let s = String(input ?? '');
  s = s.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<\/(p|div|li|h[1-6]|br|tr)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  const entities = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&ldquo;': '“', '&rdquo;': '”', '&hellip;': '…', '&mdash;': '—', '&middot;': '·' };
  s = s.replace(/&[a-z#0-9]+;/gi, (m) => entities[m.toLowerCase()] ?? m);
  s = s.replace(/&#(\d+);/g, (_m, n) => {
    const code = Number(n);
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
  });
  s = s.replace(/[ \t\f\v\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return max > 0 ? s.slice(0, max) : s;
}

const CONTENT_HOSTS = /^(?:www|m)\.toutiao\.com$/i;

/** 登录页判定：只解析主机名与路径，避免 ?utm_source=login 之类的查询串误判 */
export function isLoginUrl(href) {
  const s = String(href ?? '');
  if (!s) return false;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (host === 'sso.toutiao.com' || host === 'passport.toutiao.com') return true;
    if (/(^|\.)toutiao\.com$/i.test(host) && /^\/(?:login|passport|sso)(?:\/|$)/i.test(u.pathname)) return true;
    return false;
  } catch {
    return /^(?:sso\.toutiao\.com)|^\/*(?:login|passport)(?:\/|\?|$)/i.test(s);
  }
}

/** 页面最终落点必须是文章/内容页；被重定向到首页/话题页时抛 PAGE_MISMATCH，不返回假成功 */
export function assertLanding(href, { allowItem = false, expectedId = '' } = {}) {
  const s = String(href ?? '');
  let u = null;
  try {
    u = new URL(s);
  } catch {
    u = null;
  }
  const re = allowItem ? /^\/(?:article|group|a|w)\/(\d+)\/?$/ : /^\/(?:article|group|a)\/(\d+)\/?$/;
  const m = u && CONTENT_HOSTS.test(u.hostname) ? u.pathname.match(re) : null;
  if (!m) {
    const err = new Error(`页面落点不是文章/内容页（可能被重定向或页面改版）：${u ? u.hostname + u.pathname : s.slice(0, 120)}`);
    err.code = 'PAGE_MISMATCH';
    throw err;
  }
  if (expectedId && String(m[1]) !== String(expectedId)) {
    const err = new Error(`页面落点文章/内容 id 不一致（期望 ${String(expectedId)}，实际 ${m[1]}，可能被重定向到其他内容）`);
    err.code = 'PAGE_MISMATCH';
    throw err;
  }
  return u.pathname;
}

export function articleUrlOf(idOrUrl) {
  const raw = String(idOrUrl ?? '').trim();
  if (!raw) throw new Error('缺文章 id 或链接');
  if (/^https?:\/\//i.test(raw)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new Error('文章链接不合法：' + raw.slice(0, 80));
    }
    if (!CONTENT_HOSTS.test(u.hostname)) throw new Error('只接受 toutiao.com（www / m）域的文章链接');
    const m = u.pathname.match(/^\/(?:article|group|a)\/?(\d+)\/?$/);
    if (!m) throw new Error('只接受 toutiao.com 的文章链接（/article/、/group/、/a/）；热榜话题页 /trending/ 等不是文章页');
    return { url: `https://www.toutiao.com/${u.pathname.replace(/^\/+/, '').replace(/\/?$/, '/')}`, id: m[1] };
  }
  if (!/^\d{6,}$/.test(raw)) throw new Error('文章 id 应为数字串或 toutiao.com 文章链接');
  return { url: `${ARTICLE_BASE}${raw}/`, id: raw };
}

export function itemUrlOf(idOrUrl) {
  const raw = String(idOrUrl ?? '').trim();
  if (!raw) throw new Error('缺内容 id 或链接');
  if (/^https?:\/\//i.test(raw)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new Error('内容链接不合法：' + raw.slice(0, 80));
    }
    if (!CONTENT_HOSTS.test(u.hostname)) throw new Error('只接受 toutiao.com（www / m）域的内容链接');
    const m = u.pathname.match(/^\/(?:w|article|group|a)\/?(\d+)\/?$/);
    if (!m) throw new Error('只接受 toutiao.com 的内容链接（/w/、/article/、/group/、/a/）；热榜话题页 /trending/ 不是内容页');
    return { url: `https://www.toutiao.com/${u.pathname.replace(/^\/+/, '').replace(/\/?$/, '/')}`, id: m[1] };
  }
  if (!/^\d{6,}$/.test(raw)) throw new Error('内容 id 应为数字串或 toutiao.com 内容链接');
  return { url: `${ITEM_BASE}${raw}/`, id: raw };
}

// ── 页面提取脚本（带 /*TT:tag*/ 标记，便于测试用假 CDP 识别）─────────────
export const DOM_SCRIPTS = {
  article: `/*TT:articleDom*/(() => {
    const pick = (sels, root = document) => { for (const s of sels) { const el = root.querySelector(s); if (el && String(el.innerText || '').trim()) return String(el.innerText).trim(); } return ''; };
    const title = pick(['h1', 'h1[class*="title"]']) || String(document.title || '').replace(/\\s*[-_|].*$/, '');
    // 作者/时间只在文章头（article-meta / article-detail）里找，避免抓成评论区或相关推荐里的用户
    const meta = document.querySelector('[class*="article-meta"]') || document.querySelector('[class*="article-detail"]') || document.querySelector('article');
    let author = meta ? pick(['.name', '[class*="author"]', '[class*="user-name"]'], meta) : '';
    let time = meta ? pick(['[class*="time"]', 'time'], meta) : '';
    // /w/ 微头条内容页：.author-info 内是 作者 + 时间（两行）
    const ai = document.querySelector('.author-info');
    if (ai) {
      const rawAi = String(ai.innerText || '').split(/\\n+/).map((s) => s.trim()).filter(Boolean);
      if (rawAi[0]) author = rawAi[0].slice(0, 80);
      const tm = String(ai.innerText || '').match(/\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}(?:\\s+\\d{1,2}:\\d{2})?/);
      if (tm) time = tm[0];
    }
    const body = pick(['article', '.weitoutiao-html', '[class*="article-content"]', '[class*="articleContent"]', '[class*="article_content"]']);
    return JSON.stringify({ title, author, time, body, href: String(location.href || ''), docTitle: String(document.title || '') });
  })()`,
  interactState: `/*TT:interactState*/(() => {
    const like = document.querySelector('.detail-like');
    const fav = document.querySelector('.detail-interaction-collect');
    const ta = document.querySelector('.comment-textarea');
    const btn = document.querySelector('.submit-btn');
    const comments = [...document.querySelectorAll('.ttp-comment-item .content')].map((e) => String(e.innerText || '').trim()).filter(Boolean).slice(0, 100);
    return JSON.stringify({
      href: String(location.href || ''), title: String(document.title || ''),
      like: like ? { pressed: like.getAttribute('aria-pressed'), label: like.getAttribute('aria-label') || '', text: String(like.innerText || '').trim() } : null,
      fav: fav ? { pressed: fav.getAttribute('aria-pressed'), label: fav.getAttribute('aria-label') || '', text: String(fav.innerText || '').trim() } : null,
      input: !!ta, textareaText: ta ? String(ta.innerText || '').trim() : '',
      button: btn ? { cls: String(btn.className || ''), text: String(btn.innerText || '').trim() } : null,
      comments,
    });
  })()`,
  search: `/*TT:searchDom*/(() => {
    const nav = /^(综合|资讯|视频|图片|用户|小视频|微头条|音乐|去抖音搜|查看更多|下一页|上一页|综合排序|最新|最热)$/;
    const decodeJump = (href) => {
      let out = String(href || '');
      for (let i = 0; i < 3; i++) {
        let u; try { u = new URL(out, location.href); } catch { break; }
        if (!/\\/search\\/jump/.test(u.pathname)) break;
        const inner = u.searchParams.get('url') || '';
        if (!inner) break;
        let d; try { d = decodeURIComponent(inner); } catch { d = inner; }
        if (d === out) break;
        out = d;
      }
      return out;
    };
    const generic = /^(家常|方便|下饭菜|名家|在家做大厨|查看详情|更多|白米饭-精选菜谱)$/;
    const map = new Map();
    for (const a of [...document.querySelectorAll('a[href]')]) {
      const t = String(a.innerText || '').replace(/\\s+/g, ' ').trim();
      if (!t || t.length < 2 || nav.test(t)) continue;
      if (a.closest('.cs-list')) continue; // 头条热榜卡片不是搜索结果
      const href = a.getAttribute('href') || '';
      if (!/^https?:|^\\/search\\/jump/.test(href)) continue;
      const url = decodeJump(href);
      if (!/^https?:\\/\\//.test(url)) continue;
      if (/toutiao\\.com\\/(trending|search)\\//.test(url)) continue;
      if (/douyin\\.com\\/search|ixigua\\.com\\/search/.test(url)) continue;
      if (/^https?:\\/\\/[^/]+\\/?$/.test(url)) continue;
      if (/^\\d{1,2}:\\d{2}$/.test(t)) continue; // 视频时长不是标题
      if (/^(查看更多|去抖音搜|更多)/.test(t)) continue;
      if (generic.test(t)) continue; // 菜品标签/引导词（家常/方便/在家做大厨…）
      const key = url.replace(/#.*$/, '');
      const card = a.closest('li, [class*="result"], .cs-view') || a.parentElement;
      const ct = card ? String(card.innerText || '').replace(/\\s+/g, ' ').trim() : '';
      const cand = { title: t.slice(0, 120), url, excerpt: ct && ct.length > t.length ? ct.replace(t, '').trim().slice(0, 120) : '' };
      const prev = map.get(key);
      // 同一 URL 的多个锚点：优先保留更长、信息更多的标题（菜名 > 标签）
      if (!prev || cand.title.length > prev.title.length) map.set(key, cand);
      if (map.size >= 60) break;
    }
    const items = [...map.values()].slice(0, 40);
    return JSON.stringify({ items, href: String(location.href || ''), title: String(document.title || '') });
  })()`,
  comments: `/*TT:commentsDom*/(() => {
    const nodes = [...document.querySelectorAll('.ttp-comment-item, [class*="comment-item"], [class*="commentItem"], [class*="comment_item"], .comment-item')];
    const items = nodes.slice(0, 80).map((el, i) => {
      const authorEl = el.querySelector('.user-name, [class*="user-name"], [class*="userName"], [class*="author"]');
      const textEl = el.querySelector('.content, [class*="comment-content"], [class*="commentContent"]');
      const raw = textEl ? String(textEl.innerText || '').trim() : String(el.innerText || '').trim();
      // 去掉纯表情/空文本；正文优先取评论内容节点，避免把作者、点赞数、回复按钮混进评论正文
      const text = raw.split(/\\n+/).map((s) => s.trim()).filter(Boolean).join(' ').slice(0, 500);
      return { floor: i + 1, author: authorEl ? String(authorEl.innerText || '').trim().slice(0, 40) : '', text };
    }).filter((x) => x.text);
    return JSON.stringify({ count: nodes.length, items, href: String(location.href || '') });
  })()`,
  commentInbox: `/*TT:commentInboxDom*/(() => {
    const items = [];
    for (const el of [...document.querySelectorAll('.all-comment-item-wrap')].slice(0, 40)) {
      const pickT = (sel) => { const e = el.querySelector(sel); return e ? String(e.innerText || '').trim() : ''; };
      const author = pickT('.comment-item-title');
      if (!author || author === '我') continue; // 自己发的评论不算「收到新评论」
      const content = pickT('.comment-item-content');
      const extra = pickT('.comment-item-header-extra');
      const a = el.querySelector('.comment-item-header-extra-title');
      const href = a ? String(a.getAttribute('href') || '') : '';
      const contentTitle = a ? String(a.getAttribute('title') || a.innerText || '').trim() : '';
      const timer = pickT('.comment-item-timer');
      if (!content) continue;
      items.push({ author: author.slice(0, 60), content: content.slice(0, 300), extra: extra.slice(0, 120), contentTitle: contentTitle.slice(0, 120), href, timer: timer.slice(0, 40) });
    }
    return JSON.stringify({ count: items.length, items, href: String(location.href || '') });
  })()`,
  notifyInbox: `/*TT:notifyInboxDom*/(() => {
    const items = [];
    for (const el of [...document.querySelectorAll('.conversation-box[data-id]')].slice(0, 40)) {
      const id = String(el.getAttribute('data-id') || '').trim();
      const pickT = (sel) => { const e = el.querySelector(sel); return e ? String(e.innerText || '').trim() : ''; };
      const source = pickT('.name') || pickT('.conversation-box-primary');
      const text = pickT('.recent-msg');
      const time = pickT('.time');
      if (!id || !(source || text)) continue;
      items.push({ id, source: source.slice(0, 60), text: text.slice(0, 300), time: time.slice(0, 40) });
    }
    return JSON.stringify({ count: items.length, items, href: String(location.href || '') });
  })()`,
  profile: `/*TT:profileDom*/(() => {
    const pick = (sels) => { for (const s of sels) { const el = document.querySelector(s); if (el && String(el.innerText || '').trim()) return String(el.innerText).trim().slice(0, 60); } return ''; };
    return JSON.stringify({ nickname: pick(['.auth-avator-name', '.user-name .name', '.user-name', '.userName', '[class*="nickname"]', '[class*="user-name"]', '[class*="name"]']), href: String(location.href || '') });
  })()`,
  bodyText: `/*TT:bodyText*/(() => String(document.body ? document.body.innerText || '' : ''))()`,
  location: `/*TT:location*/(() => String(location.href || ''))()`,
};

export class ToutiaoApi {
  constructor({ auth, dataDir, settingsProvider, fetchImpl, now } = {}) {
    this.auth = auth;
    this.dataDir = String(dataDir ?? '');
    this._settingsProvider = typeof settingsProvider === 'function' ? settingsProvider : async () => ({});
    this._fetch = fetchImpl || fetch;
    this._now = now || (() => Date.now());
    const self = this;
    // 统一风控入口：失败观察（命中即熔断）与写前断言
    this.risk = {
      async observeError(err, source = 'api') {
        const { observeError } = await import('./risk.js');
        const s = (await self._settingsProvider()) || {};
        return observeError(self.dataDir, err, { source, minutes: Number(s.riskCooldownMinutes) || 30 });
      },
      async assertWritable() {
        const { assertWritable } = await import('./risk.js');
        return assertWritable(self.dataDir);
      },
      async current() {
        const { currentRisk } = await import('./risk.js');
        return currentRisk(self.dataDir);
      },
    };
  }

  async _cookie() {
    try {
      if (this.auth && typeof this.auth.cookieHeader === 'function') return await this.auth.cookieHeader();
    } catch {
      /* 拿不到 cookie 就匿名请求 */
    }
    return '';
  }

  /** 热榜（匿名 verified） */
  async hot({ limit = 50 } = {}) {
    let out;
    try {
      out = await getJson(HOT_URL, {
        headers: { Accept: 'application/json, text/plain, */*' },
        referer: SITE.referer,
        bucket: 'hot',
        ratePerMin: 24,
        fetchImpl: this._fetch,
      });
    } catch (e) {
      await this.risk.observeError(e, 'hot');
      throw e;
    }
    const j = out.data;
    if (!j || !Array.isArray(j.data)) {
      throw new HttpError('热榜接口返回结构异常：缺少 data 数组', { status: out.status, url: HOT_URL, body: shortBody(out.text, 200) });
    }
    const items = j.data
      .map((x, i) => ({
        rank: i + 1,
        title: String(x?.Title ?? '').trim(),
        hotValue: Number(x?.HotValue) || 0,
        clusterId: String(x?.ClusterIdStr ?? x?.ClusterId ?? ''),
        url: String(x?.Url ?? ''),
        label: String(x?.Label ?? ''),
        labelUrl: String(x?.LabelUrl ?? ''),
      }))
      .filter((x) => x.title);
    if (!items.length) throw new HttpError('热榜接口返回 0 条（接口结构可能变了）', { status: out.status, url: HOT_URL });
    const n = Math.max(1, Math.min(items.length, Number(limit) || 50));
    return items.slice(0, n);
  }

  /** 搜索：优先 Web API（直连 unverified）；API 返回空/失败时走今日头条搜索页 DOM 兜底（so.toutiao.com） */
  async search(keyword, opts = {}) {
    try {
      const items = await this._searchApi(keyword, opts);
      this._lastSearchSource = 'api';
      return items;
    } catch (e) {
      if (this.auth && typeof this.auth.withPage === 'function') {
        try {
          const items = await this.domSearch(keyword, opts);
          this._lastSearchSource = 'dom';
          return items;
        } catch {
          /* DOM 兜底也失败：抛回 API 的原始错误（带 unverified 说明） */
        }
      }
      throw e;
    }
  }

  /** 搜索页 DOM 兜底（so.toutiao.com/search；登录态下实测可用，最多 12 秒） */
  async domSearch(keyword, { limit = 20 } = {}) {
    const kw = String(keyword ?? '').trim();
    if (!kw) throw new Error('缺搜索关键词 keyword');
    const url = `https://so.toutiao.com/search/?dvpf=pc&keyword=${encodeURIComponent(kw)}`;
    const { parsed } = await this._domAt(url, DOM_SCRIPTS.search, {
      preferUrl: 'so.toutiao.com',
      label: '搜索页',
      readyExpr: `document.querySelectorAll('a[href*="/search/jump"]').length >= 3`,
      waitMs: 12000,
    });
    const list = Array.isArray(parsed?.items) ? parsed.items : [];
    const out = [];
    const seen = new Set();
    for (const x of list) {
      const title = cleanText(x?.title ?? '', 200);
      const link = String(x?.url ?? '').trim();
      if (!title || !/^https?:\/\//.test(link) || seen.has(link)) continue;
      seen.add(link);
      out.push({
        id: link,
        title,
        excerpt: cleanText(x?.excerpt ?? '', 160),
        author: '',
        url: link,
        publishedAt: 0,
      });
      if (out.length >= Math.max(1, Math.min(50, Number(limit) || 20))) break;
    }
    if (!out.length) throw new Error('搜索页未解析出任何结果（页面改版或需要验证）');
    return out;
  }

  /** Web API 搜索（Cookie GET，pd=information 组合已登录态实测 verified；空/失败由 search() 走 DOM 兜底） */
  async _searchApi(keyword, { limit = 20, offset = 0 } = {}) {
    const kw = String(keyword ?? '').trim();
    if (!kw) throw new Error('缺搜索关键词 keyword');
    const count = Math.max(1, Math.min(50, Number(limit) || 20));
    let out;
    try {
      out = await getJson(SEARCH_URL, {
        params: {
          keyword: kw,
          pd: 'information',
          action_type: 'pagination',
          format: 'json',
          from: 'search_tab',
          cur_tab: 1,
          count,
          ...(Number(offset) > 0 ? { offset: Math.max(0, Number(offset) || 0) } : {}),
        },
        headers: { Accept: 'application/json, text/plain, */*' },
        referer: SITE.referer,
        cookie: await this._cookie(),
        bucket: 'search',
        ratePerMin: 12,
        fetchImpl: this._fetch,
      });
    } catch (e) {
      await this.risk.observeError(e, 'search');
      throw e;
    }
    const j = out.data;
    if (!j || typeof j !== 'object') throw new HttpError('搜索接口返回不是对象', { status: out.status, url: SEARCH_URL, body: shortBody(out.text, 200) });
    if (Number(j.status) !== 0) {
      throw new HttpError(`搜索接口返回 status=${j.status} message=${String(j.message ?? '').slice(0, 80)}`, { status: out.status, url: SEARCH_URL, body: shortBody(out.text, 200) });
    }
    if (!Array.isArray(j.data) || j.data.length === 0) {
      throw new HttpError(
        `搜索接口返回空结果（count=${j.count ?? 0}，data=${j.data === null ? 'null' : typeof j.data}）；将尝试 so.toutiao.com 搜索页 DOM 兜底`,
        { status: out.status, url: SEARCH_URL, body: shortBody(`status=${j.status} count=${j.count ?? 0}`, 120) },
      );
    }
    const items = [];
    for (const x of j.data) {
      if (!x || typeof x !== 'object') continue;
      const rawTitle = x.title;
      const title = cleanText(typeof rawTitle === 'string' ? rawTitle : (rawTitle?.text ?? rawTitle?.marked ?? x.abstract ?? ''), 200);
      if (!title) continue;
      let url = String(x.article_url ?? x.url ?? x.share_url ?? (x.group_id ? `${ARTICLE_BASE}${x.group_id}/` : ''));
      // 旧式链接 /group/<id>/、/item/<id>/ 统一成文章页；其余外链保持原样
      url = url.replace(/^\/\//, 'https://');
      const gm = url.match(/^https?:\/\/(?:www\.|m\.)?toutiao\.com\/(?:group|item)\/(\d+)/i);
      if (gm) url = `https://www.toutiao.com/article/${gm[1]}/`;
      items.push({
        id: String(x.group_id ?? x.item_id ?? x.id_str ?? x.id ?? url),
        title,
        excerpt: cleanText(x.abstract ?? x.content ?? x.display?.abstract ?? '', 160),
        author: String(x.source ?? x.user_info?.name ?? x.media_name ?? x.display?.source ?? x.display?.site_name ?? '').slice(0, 40),
        url,
        publishedAt: Number(x.publish_time ?? x.behot_time) || 0,
      });
      if (items.length >= count) break;
    }
    if (!items.length) throw new HttpError('搜索接口返回了数据但解析不出任何带标题的条目（结构未验证）', { status: out.status, url: SEARCH_URL });
    return items;
  }

  async _domAt(url, script, { preferUrl = '', label = '页面', readyExpr = '', waitMs = 9000, launch = false } = {}) {
    return this.auth.withPage(
      async (cdp, page) => {
        await cdp.connect(page);
        await cdp.send('Page.enable');
        await cdp.send('Page.navigate', { url });
        // 等页面出现「目标内容」再提取：最多 waitMs，轮询 readyExpr（带 TT:ready 标记，假 CDP 可直接应答）；
        // 未给 readyExpr 时退回 body 有内容。所有等待都有上限，不会无限循环。
        let last = '';
        const tries = Math.max(4, Math.ceil(Math.max(1000, Number(waitMs) || 9000) / 500));
        for (let i = 0; i < tries; i++) {
          await new Promise((r) => setTimeout(r, 500));
          try {
            const raw = await cdp.eval(page, DOM_SCRIPTS.location);
            last = String(raw ?? '');
            if (readyExpr) {
              const ready = await cdp.eval(page, `/*TT:ready*/${readyExpr}`);
              if (ready === true || String(ready).trim() === 'true' || String(ready).trim() === '1') break;
            } else {
              const body = await cdp.eval(page, DOM_SCRIPTS.bodyText);
              if (body && String(body).trim().length > 20) break;
            }
          } catch {
            /* 页面导航中，继续等 */
          }
        }
        if (isLoginUrl(last)) {
          const err = new Error(`${label}跳到了登录页（${redact(last).slice(0, 80)}）：需要先在专用 Edge 登录`);
          err.code = 'LOGIN_REQUIRED';
          err.status = 401;
          throw err;
        }
        const rawOut = await cdp.eval(page, script);
        let parsed;
        try {
          parsed = JSON.parse(String(rawOut ?? ''));
        } catch {
          throw new Error(`${label}页面提取脚本返回异常（不是 JSON）：${String(rawOut ?? '').slice(0, 120)}`);
        }
        return { parsed, href: last || String(parsed?.href ?? url) };
      },
      { preferUrl: preferUrl || new URL(url).host, launch },
    );
  }

  /** 文章详情（CDP DOM；2026-12-20 匿名实测 verified） */
  async article(idOrUrl) {
    const { url, id } = articleUrlOf(idOrUrl);
    const { parsed, href } = await this._domAt(url, DOM_SCRIPTS.article, {
      preferUrl: 'www.toutiao.com',
      label: '文章页',
      readyExpr: `!!document.querySelector('article, h1') && String(document.body ? document.body.innerText : '').trim().length > 60`,
      waitMs: 9000,
    });
    assertLanding(href, { expectedId: id });
    const text = cleanText(parsed.body, 4000);
    const title = cleanText(parsed.title, 200);
    if (!title && !text) {
      throw new Error('文章页未提取到标题与正文（页面结构/选择器未验证，可能需要登录或页面改版）');
    }
    return {
      id,
      title: title || '(无标题)',
      author: cleanText(parsed.author, 80),
      publishedAt: cleanText(parsed.time, 60),
      summary: text.slice(0, 200),
      text,
      url: href && /toutiao\.com/i.test(href) ? href : url,
      source: 'dom',
      status: 'verified',
    };
  }

  /** 微头条/内容详情（CDP DOM，unverified：/w/ 路径与选择器未实测） */
  async item(idOrUrl) {
    const { url, id } = itemUrlOf(idOrUrl);
    const { parsed, href } = await this._domAt(url, DOM_SCRIPTS.article, {
      preferUrl: 'www.toutiao.com',
      label: '内容页',
      readyExpr: `!!document.querySelector('article, .weitoutiao-html, h1, [class*="article-content"], [class*="articleContent"]') && String(document.body ? document.body.innerText : '').trim().length > 30`,
      waitMs: 9000,
    });
    assertLanding(href, { allowItem: true, expectedId: id });
    const text = cleanText(parsed.body, 4000);
    const title = cleanText(parsed.title, 200);
    if (!title && !text) throw new Error('内容页未提取到标题与正文（页面结构/选择器未验证，路径 /w/{id}/ 亦未实测）');
    return {
      id,
      title: title || text.slice(0, 40) || '(无标题)',
      author: cleanText(parsed.author, 80),
      publishedAt: cleanText(parsed.time, 60),
      summary: text.slice(0, 200),
      text,
      url: href && /toutiao\.com/i.test(href) ? href : url,
      source: 'dom',
      status: 'verified',
    };
  }

  /** 评论（CDP DOM；2026-12-20 匿名实测 verified；评论异步加载，最多等 14 秒） */
  async comments(idOrUrl, { limit = 20 } = {}) {
    const raw = String(idOrUrl ?? '').trim();
    // 支持文章与微头条/内容链接；纯数字 id 仍按文章处理
    const target = /^https?:\/\//i.test(raw) && /\/w\/\d+/i.test(raw) ? itemUrlOf(raw) : articleUrlOf(raw);
    const { parsed, href } = await this._domAt(target.url, DOM_SCRIPTS.comments, {
      preferUrl: 'www.toutiao.com',
      label: '评论页',
      readyExpr: `document.querySelectorAll('.ttp-comment-item, [class*="comment-item"], [class*="commentItem"], .comment-item').length > 0`,
      waitMs: 14000,
    });
    assertLanding(href, { allowItem: true, expectedId: target.id });
    const all = Array.isArray(parsed?.items) ? parsed.items : [];
    if (!all.length) throw new Error('未提取到评论（评论区选择器未验证 / 页面未加载评论 / 确实无评论）');
    const n = Math.max(1, Math.min(all.length, Number(limit) || 20));
    return all.slice(0, n).map((x) => ({ floor: Number(x.floor) || 0, author: cleanText(x.author, 40), text: cleanText(x.text, 500) }));
  }

  /** 收到的评论（mp 评论管理页 DOM；2026-12-20 登录态实测；跳过作者=我 的自评） */
  async commentInbox({ limit = 20 } = {}) {
    const { parsed } = await this._domAt('https://mp.toutiao.com/profile_v4/manage/comment/all', DOM_SCRIPTS.commentInbox, {
      preferUrl: 'mp.toutiao.com',
      label: '评论管理',
      readyExpr: `document.querySelectorAll('.all-comment-item-wrap').length > 0`,
      waitMs: 12000,
      launch: true,
    });
    const list = Array.isArray(parsed?.items) ? parsed.items : [];
    const out = [];
    for (const x of list) {
      const author = cleanText(x?.author ?? '', 60);
      const content = cleanText(x?.content ?? '', 300);
      if (!author || !content) continue;
      const extra = cleanText(x?.extra ?? '', 80);
      const contentTitle = cleanText(x?.contentTitle ?? '', 120);
      const href = String(x?.href ?? '');
      let url = '';
      const m = href.match(/toutiao\.com\/i(\d+)/);
      if (m) {
        const cid = m[1];
        url = /微头条|内容/.test(extra) ? `https://www.toutiao.com/w/${cid}/` : `https://www.toutiao.com/article/${cid}/`;
      }
      out.push({ id: `${author}|${href}|${content}`.slice(0, 180), author, content, extra, contentTitle, time: String(x?.timer ?? ''), url });
      if (out.length >= Math.max(1, Math.min(40, Number(limit) || 20))) break;
    }
    return out;
  }

  /** 消息通知（mp 消息中心页 DOM；2026-12-20 登录态实测） */
  async notifyInbox({ limit = 20 } = {}) {
    const { parsed } = await this._domAt('https://mp.toutiao.com/profile_v4/personal/message', DOM_SCRIPTS.notifyInbox, {
      preferUrl: 'mp.toutiao.com',
      label: '消息中心',
      readyExpr: `document.querySelectorAll('.conversation-box[data-id]').length > 0`,
      waitMs: 12000,
      launch: true,
    });
    const list = Array.isArray(parsed?.items) ? parsed.items : [];
    const out = [];
    for (const x of list) {
      const id = String(x?.id ?? '').trim();
      const source = cleanText(x?.source ?? '', 60);
      const text = cleanText(x?.text ?? '', 300);
      if (!id || (!source && !text)) continue;
      out.push({ id, source, text, time: String(x?.time ?? ''), title: `${source || '通知'}：${text.slice(0, 80)}`, url: 'https://mp.toutiao.com/profile_v4/personal/message' });
      if (out.length >= Math.max(1, Math.min(40, Number(limit) || 20))) break;
    }
    return out;
  }

  /** 登录态与账号公开信息（昵称尽力而为；不回显 cookie 值） */
  async me({ launch = false } = {}) {
    const st = await this.auth.status({ launch });
    const out = {
      login: st.login,
      unknown: st.unknown === true,
      channelUp: st.channelUp === true,
      port: st.port,
      sessionPresent: st.sessionPresent === true,
      cookieCount: st.cookieCount ?? 0,
      cookieNames: Array.isArray(st.cookieNames) ? st.cookieNames : [],
      nickname: '',
      nicknameSource: '',
      message: st.message || '',
      checkedAt: st.checkedAt || new Date(this._now()).toISOString(),
    };
    if (out.login && out.channelUp && !out.unknown) {
      try {
        out.nickname = await this.auth.withPage(
          async (cdp, page) => {
            await cdp.connect(page);
            await cdp.send('Page.enable');
            await cdp.send('Page.navigate', { url: 'https://mp.toutiao.com/profile_v4/' });
            await new Promise((r) => setTimeout(r, 1500));
            const raw = await cdp.eval(page, DOM_SCRIPTS.profile);
            const j = JSON.parse(String(raw ?? '{}'));
            return String(j.nickname ?? '').slice(0, 60);
          },
          { preferUrl: 'mp.toutiao.com', launch: false },
        );
        out.nicknameSource = out.nickname ? 'dom(verified)' : '';
      } catch (e) {
        out.nicknameError = redact(String(e?.message ?? e)).slice(0, 120);
      }
    }
    return out;
  }

  // ── 写接口：文章页 CDP 真实互动（2026-12-20 登录态实测）──────────────
  // 抖音式/接口式互动未接；当前只操作文章页 DOM（点赞/收藏按钮、评论框），操作后校验状态/评论是否变化，失败如实报错不假装成功。
  async _waitFor(cdp, page, expr, waitMs = 9000) {
    const tries = Math.max(2, Math.ceil((Number(waitMs) || 9000) / 500));
    for (let i = 0; i < tries; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const ok = await cdp.eval(page, `/*TT:ready*/${expr}`);
        if (ok === true || String(ok).trim() === 'true' || String(ok).trim() === '1') return true;
      } catch {
        /* 页面导航中，继续等 */
      }
    }
    return false;
  }

  /** 先确认已经导航到目标 URL（避免旧页面的按钮/评论框让等待提前通过），再等元素就绪 */
  async _waitForPage(cdp, page, url, elemExpr, waitMs = 12000) {
    let path = '';
    try {
      path = new URL(url).pathname;
    } catch {
      path = '';
    }
    const wantPath = path.replace(/\/+$/, '');
    const expr = `${path ? `(location.pathname.replace(/\/+$/, '') === ${JSON.stringify(wantPath)}) && ` : ''}(${elemExpr})`;
    return this._waitFor(cdp, page, expr, waitMs);
  }

  async _clickDom(cdp, page, sel) {
    const safe = JSON.stringify(String(sel));
    let raw = '';
    try {
      raw = await cdp.eval(page, `/*TT:clickEl*/(() => { const el = document.querySelector(${safe}); if (!el) return JSON.stringify({ ok: false }); try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} const r = el.getBoundingClientRect(); const out = { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }; try { el.click(); } catch (e) {} return JSON.stringify(out); })()`);
    } catch {
      return { ok: false };
    }
    let j = {};
    try {
      j = JSON.parse(String(raw ?? '{}'));
    } catch {
      j = {};
    }
    return j && typeof j === 'object' ? j : { ok: false };
  }

  async _readInteract(cdp, page) {
    let j = {};
    try {
      const raw = await cdp.eval(page, DOM_SCRIPTS.interactState);
      j = JSON.parse(String(raw ?? '{}'));
    } catch {
      j = {};
    }
    return j && typeof j === 'object' ? j : {};
  }

  async _openForInteract(idOrUrl) {
    let url = '';
    let id = '';
    let kind = 'article';
    const raw = String(idOrUrl ?? '').trim();
    try {
      if (/^https?:\/\//i.test(raw) && /\/w\/\d+/i.test(raw)) {
        ({ url, id } = itemUrlOf(raw));
        kind = 'item';
      } else if (/^https?:\/\//i.test(raw) && /\/video\/\d+/i.test(raw)) {
        const m = raw.match(/\/video\/(\d+)/i);
        kind = 'video';
        id = String(m[1]);
        url = `https://www.toutiao.com/video/${id}/`;
      } else {
        ({ url, id } = articleUrlOf(raw));
      }
    } catch {
      const err = new Error(`targetId 不是可互动的文章/内容/视频 id 或链接：${String(idOrUrl ?? '').slice(0, 80)}（当前真实互动支持文章页、/w/ 内容页、/video/ 视频页）`);
      err.code = 'BAD_TARGET';
      throw err;
    }
    try {
      if (this.auth && typeof this.auth.ensure === 'function') await this.auth.ensure();
    } catch {
      /* 让 withPage(launch:true) 再报具体错误 */
    }
    return { url, id, kind };
  }

  /** 视频详情页的评论在右侧抽屉里：先点 .video-action-button.comment 打开（非视频页直接返回 false） */
  async _openVideoCommentsIfAny(cdp, page) {
    try {
      const isVideo = await cdp.eval(page, `/*TT:isVideoPage*/(() => !!document.querySelector('.video-action-button.like'))()`);
      if (!(isVideo === true || String(isVideo).trim() === 'true' || String(isVideo).trim() === '1')) return false;
      await cdp.eval(page, `/*TT:openVideoComments*/(() => { const b = document.querySelector('.video-action-button.comment'); if (!b) return false; b.click(); return true; })()`);
      await new Promise((r) => setTimeout(r, 1300));
      return true;
    } catch {
      return false;
    }
  }

  async _toggleInteract(idOrUrl, kind, undo) {
    const { url } = await this._openForInteract(idOrUrl);
    return this.auth.withPage(
      async (cdp, page) => {
        await cdp.connect(page);
        await cdp.send('Page.enable');
        await cdp.send('Page.navigate', { url });
        const ready = await this._waitForPage(cdp, page, url, `!!document.querySelector('.video-action-button.like') || (!!document.querySelector('.detail-like') && !!document.querySelector('.detail-interaction-collect'))`, 12000);
        const want = !undo;
        const isVideo = await cdp.eval(page, `/*TT:isVideoPage*/(() => !!document.querySelector('.video-action-button.like'))()`);
        const isVideoPage = isVideo === true || String(isVideo).trim() === 'true' || String(isVideo).trim() === '1';
        if (isVideoPage) {
          // 视频页底部动作条：.video-action-button.like / .favour；激活时 class 含 active；计数在 .like-count / .favour-count
          const sel = kind === 'like' ? '.video-action-button.like' : '.video-action-button.favour';
          const readV = async () => {
            try {
              return JSON.parse(String((await cdp.eval(page, `/*TT:videoActionState*/(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return JSON.stringify({ ok: false }); const cnt = b.querySelector('.like-count, .favour-count'); return JSON.stringify({ ok: true, active: /(^|\\s)active(\\s|$)/.test(String(b.className || '')), count: String(cnt ? cnt.innerText : b.innerText || '').trim() }); })()`)) ?? '{}'));
            } catch {
              return { ok: false };
            }
          };
          let st = await readV();
          if (!st.ok) throw new Error('视频页未出现点赞/收藏按钮（页面改版或未加载完）');
          if (st.active === want) return { ok: true, action: kind, kind, already: true, pressed: st.active, count: st.count, pageKind: 'video' };
          const r = await this._clickDom(cdp, page, sel);
          await new Promise((res) => setTimeout(res, 1000));
          st = await readV();
          if (st.ok && st.active !== want && r && r.ok) {
            try {
              await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 });
              await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 });
            } catch { /* ignore */ }
            await new Promise((res) => setTimeout(res, 1300));
            st = await readV();
          }
          if (!st.ok || st.active !== want) throw new Error(`${kind === 'like' ? '视频点赞' : '视频收藏'}状态未变化（可能未登录/页面改版/风控）；当前 active=${st.active}`);
          return { ok: true, action: kind, kind, already: false, pressed: st.active, count: st.count, pageKind: 'video' };
        }
        let st = await this._readInteract(cdp, page);
        if (!ready && (!st.like || !st.fav)) throw new Error('文章/内容页未出现点赞/收藏按钮（页面改版或未加载完）');
        const sel = kind === 'like' ? '.detail-like' : '.detail-interaction-collect';
        const cur = kind === 'like' ? st.like : st.fav;
        const pressed = String(cur && cur.pressed) === 'true';
        if (pressed === want) return { ok: true, action: kind, kind, already: true, pressed, label: (cur && cur.label) || '' };
        const r = await this._clickDom(cdp, page, sel);
        await new Promise((res) => setTimeout(res, 900));
        st = await this._readInteract(cdp, page);
        let after = kind === 'like' ? st.like : st.fav;
        let afterPressed = String(after && after.pressed) === 'true';
        if (afterPressed !== want && r && r.ok) {
          // DOM click 未生效时再走真实鼠标事件（部分 React 按钮只认 pointer/mouse）
          try {
            await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 });
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 });
          } catch {
            /* ignore */
          }
          await new Promise((res) => setTimeout(res, 1200));
          st = await this._readInteract(cdp, page);
          after = kind === 'like' ? st.like : st.fav;
          afterPressed = String(after && after.pressed) === 'true';
        }
        if (afterPressed !== want) {
          throw new Error(`${kind === 'like' ? '点赞' : '收藏'}状态未变化（可能未登录/页面改版/风控）；当前 aria-pressed=${after && after.pressed}`);
        }
        return {
          ok: true,
          action: kind,
          kind,
          already: false,
          pressed: afterPressed,
          label: (after && after.label) || '',
          ...(kind === 'like' ? { count: String((after && after.text) || '').trim() } : {}),
        };
      },
      { launch: true, preferUrl: url },
    );
  }

  async like(id) {
    return this._toggleInteract(id, 'like', false);
  }
  async unlike(id) {
    return this._toggleInteract(id, 'like', true);
  }
  async fav(id) {
    return this._toggleInteract(id, 'fav', false);
  }
  async unfav(id) {
    return this._toggleInteract(id, 'fav', true);
  }
  /** 楼中楼回复：replyTo = tt_comments 返回的 floor（1 起整数）；会点该评论的「回复」，在它的内联输入框填字并提交，校验回复出现在该评论楼内 */
  async _commentReplyFlow(idOrUrl, t, replyTo) {
    const raw = String(replyTo ?? '').replace(/^#/, '').trim();
    const floor = Number(raw);
    if (!Number.isFinite(floor) || floor < 1 || Math.floor(floor) !== floor) throw new Error('replyTo 需要评论 floor（1 起整数，来自 tt_comments 返回的 floor）');
    const idx = Math.floor(floor) - 1;
    const { url } = await this._openForInteract(idOrUrl);
    return this.auth.withPage(
      async (cdp, page) => {
        await cdp.connect(page);
        await cdp.send('Page.enable');
        await cdp.send('Page.navigate', { url });
        try { await cdp.send('Page.bringToFront'); } catch { /* ignore */ }
        // 视频页评论在右侧抽屉：先等页面就绪，再点评论按钮打开抽屉
        await this._waitForPage(cdp, page, url, `document.querySelectorAll('.ttp-comment-item').length > 0 || !!document.querySelector('.video-action-button.like')`, 12000);
        await this._openVideoCommentsIfAny(cdp, page);
        const ready = await this._waitForPage(cdp, page, url, `document.querySelectorAll('.ttp-comment-item').length > 0`, 12000);
        if (!ready) throw new Error('评论列表未加载出来，无法定位要回复的楼层');
        // 等 React 把评论列表的事件挂上（太早点回复按钮会没反应）
        await new Promise((r) => setTimeout(r, 1200));
        const stateScript = `/*TT:replyState*/(() => { const its = [...document.querySelectorAll('.ttp-comment-item')]; const it = its[${idx}]; if (!it) return JSON.stringify({ found: false, count: its.length }); const ta = it.querySelector('.comment-textarea'); const b = it.querySelector('.submit-btn'); return JSON.stringify({ found: true, hasTa: !!ta, ta: ta ? String(ta.innerText || '').trim() : '', btn: b ? { cls: String(b.className || ''), text: String(b.innerText || '').trim() } : null, itemText: String(it.innerText || ''), author: String(it.querySelector('.user-name')?.innerText || '').trim() }); })()`;
        const read = async () => {
          try {
            return JSON.parse(String((await cdp.eval(page, stateScript)) ?? '{}'));
          } catch {
            return {};
          }
        };
        const openRaw = await cdp.eval(page, `/*TT:replyOpen*/(() => { const its = [...document.querySelectorAll('.ttp-comment-item')]; const it = its[${idx}]; if (!it) return JSON.stringify({ ok: false, err: 'no-item', count: its.length }); const author = String(it.querySelector('.user-name')?.innerText || '').trim(); const btn = it.querySelector('.reply-btn'); if (!btn) return JSON.stringify({ ok: false, err: 'no-reply-btn', author }); try { btn.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} btn.click(); const r = btn.getBoundingClientRect(); return JSON.stringify({ ok: true, author, x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`);
        let op = {};
        try {
          op = JSON.parse(String(openRaw ?? '{}'));
        } catch {
          op = {};
        }
        if (!op.ok) throw new Error(`无法打开第 ${floor} 条评论的回复框：${op.err || '未找到评论/回复按钮'}（当前评论数 ${op.count ?? '?'}）`);
        // 打开内联回复框（必要时滚动到位后用真实鼠标再点一次回复按钮）
        let st = await read();
        for (let i = 0; i < 10 && !st.hasTa; i++) {
          await new Promise((r) => setTimeout(r, 400));
          st = await read();
        }
        if (!st.hasTa) {
          try {
            const rr = await cdp.eval(page, `/*TT:replyBtnRetry*/(() => { const its = [...document.querySelectorAll('.ttp-comment-item')]; const it = its[${idx}]; const btn = it ? it.querySelector('.reply-btn') : null; if (!btn) return JSON.stringify({ ok: false }); try { btn.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} const r = btn.getBoundingClientRect(); return JSON.stringify({ ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`);
            const rj = JSON.parse(String(rr ?? '{}'));
            if (rj && rj.ok && rj.y > 0 && rj.y < 1200) {
              await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(rj.x), y: Math.round(rj.y) });
              await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(rj.x), y: Math.round(rj.y), button: 'left', clickCount: 1 });
              await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(rj.x), y: Math.round(rj.y), button: 'left', clickCount: 1 });
            }
          } catch { /* ignore */ }
          for (let i = 0; i < 8 && !st.hasTa; i++) {
            await new Promise((r) => setTimeout(r, 350));
            st = await read();
          }
        }
        if (!st.hasTa) throw new Error('点了回复但没出现内联回复输入框（页面改版/风控）');
        // 聚焦内联输入框（真实鼠标点一下）
        const frRaw = await cdp.eval(page, `/*TT:replyFocus*/(() => { const its = [...document.querySelectorAll('.ttp-comment-item')]; const it = its[${idx}]; const ta = it ? it.querySelector('.comment-textarea') : null; if (!ta) return JSON.stringify({ ok: false }); try { ta.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} ta.focus(); const r = ta.getBoundingClientRect(); return JSON.stringify({ ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`);
        let fr = {};
        try {
          fr = JSON.parse(String(frRaw ?? '{}'));
        } catch {
          fr = {};
        }
        if (fr && fr.ok) {
          try {
            await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(fr.x), y: Math.round(fr.y), button: 'left', clickCount: 1 });
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(fr.x), y: Math.round(fr.y), button: 'left', clickCount: 1 });
          } catch { /* ignore */ }
        }
        await new Promise((r) => setTimeout(r, 300));
        await cdp.send('Input.insertText', { text: t });
        await new Promise((r) => setTimeout(r, 700));
        st = await read();
        if (!String(st.ta || '').includes(t.slice(0, 8))) {
          await cdp.send('Input.insertText', { text: t });
          await new Promise((r) => setTimeout(r, 700));
          st = await read();
        }
        if (st.btn && /disable/.test(String(st.btn.cls || ''))) {
          try {
            await cdp.eval(page, `/*TT:replyCaretEnd*/(() => { const its = [...document.querySelectorAll('.ttp-comment-item')]; const it = its[${idx}]; const ta = it ? it.querySelector('.comment-textarea') : null; if (!ta) return false; ta.focus(); const r = document.createRange(); r.selectNodeContents(ta); r.collapse(false); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); return true; })()`);
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' });
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
            await new Promise((r) => setTimeout(r, 600));
            st = await read();
          } catch { /* ignore */ }
        }
        let ready2 = false;
        for (let i = 0; i < 8; i++) {
          const b = st.btn || {};
          if (b.text && !/disable/.test(String(b.cls || ''))) {
            ready2 = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 300));
          st = await read();
        }
        if (!ready2) throw new Error(`楼中楼回复已填入但第 ${floor} 条评论的提交按钮仍不可用（可能未登录/字数/风控）`);
        const brRaw = await cdp.eval(page, `/*TT:replyBtn*/(() => { const its = [...document.querySelectorAll('.ttp-comment-item')]; const it = its[${idx}]; const b = it ? it.querySelector('.submit-btn') : null; if (!b) return JSON.stringify({ ok: false }); try { b.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} const r = b.getBoundingClientRect(); return JSON.stringify({ ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`);
        let br = {};
        try {
          br = JSON.parse(String(brRaw ?? '{}'));
        } catch {
          br = {};
        }
        if (!br || !br.ok) throw new Error('找不到楼中楼回复的提交按钮');
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(br.x), y: Math.round(br.y) });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(br.x), y: Math.round(br.y), button: 'left', clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(br.x), y: Math.round(br.y), button: 'left', clickCount: 1 });
        await new Promise((r) => setTimeout(r, 3200));
        st = await read();
        const norm = (s) => String(s || '').replace(/\s+/g, '');
        const need = norm(t);
        const inItem = () => {
          const txt = norm(st.itemText);
          return txt.includes(need) || (need.length > 20 && txt.includes(need.slice(0, 20)));
        };
        if (!inItem()) {
          await new Promise((r) => setTimeout(r, 2000));
          st = await read();
        }
        if (!inItem()) {
          throw new Error(`楼中楼回复提交后未在第 ${floor} 条评论楼内确认到原文（可能需验证码/审核延迟/选择器变化）；未重复提交，请人工确认`);
        }
        return { ok: true, action: 'comment', replyTo: floor, replyToAuthor: op.author || st.author || '', text: t, verified: true, nested: true };
      },
      { launch: true, preferUrl: url },
    );
  }

  async comment(idOrUrl, { text = '', replyTo = '' } = {}) {
    const t = String(text ?? '').trim();
    if (!t) throw new Error('评论需要 text');
    if (t.length > 300) throw new Error('评论超过 300 字');
    if (replyTo) return this._commentReplyFlow(idOrUrl, t, replyTo);
    const { url } = await this._openForInteract(idOrUrl);
    return this.auth.withPage(
      async (cdp, page) => {
        await cdp.connect(page);
        await cdp.send('Page.enable');
        await cdp.send('Page.navigate', { url });
        // 视频页要先点底部评论按钮，评论抽屉里才有 .comment-textarea / .submit-btn
        await this._waitForPage(cdp, page, url, `!!document.querySelector('.video-action-button.like') || (!!document.querySelector('.comment-textarea') && !!document.querySelector('.submit-btn'))`, 12000);
        await this._openVideoCommentsIfAny(cdp, page);
        const ready = await this._waitForPage(cdp, page, url, `!!document.querySelector('.comment-textarea') && !!document.querySelector('.submit-btn')`, 9000);
        if (!ready) throw new Error('文章/内容/视频页未出现评论输入框/提交按钮（页面改版或未加载完）');
        const before = await this._readInteract(cdp, page);
        if (!before.input) throw new Error('评论输入框不可用');
        // Input.dispatchKeyEvent / insertText 只送当前激活的标签页；不先激活，真实按键可能落到别的标签页导致按钮一直 disable
        try { await cdp.send('Page.bringToFront'); } catch { /* ignore */ }
        const focusRaw = await cdp.eval(page, `/*TT:commentFocus*/(() => { const ta = document.querySelector('.comment-textarea'); if (!ta) return JSON.stringify({ ok: false }); try { ta.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} ta.focus(); const r = ta.getBoundingClientRect(); return JSON.stringify({ ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`);
        let fr = {};
        try {
          fr = JSON.parse(String(focusRaw ?? '{}'));
        } catch {
          fr = {};
        }
        if (fr && fr.ok) {
          try {
            await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(fr.x), y: Math.round(fr.y), button: 'left', clickCount: 1 });
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(fr.x), y: Math.round(fr.y), button: 'left', clickCount: 1 });
          } catch {
            /* ignore */
          }
        }
        await new Promise((r) => setTimeout(r, 300));
        await cdp.send('Input.insertText', { text: t });
        await new Promise((r) => setTimeout(r, 700));
        let typed = await this._readInteract(cdp, page);
        if (!String(typed.textareaText || '').includes(t.slice(0, 8))) {
          // 兜底：再聚焦后 insertText 一次（不清空已有内容，避免丢字）
          await cdp.eval(page, `/*TT:commentFocus2*/(() => { const ta = document.querySelector('.comment-textarea'); if (!ta) return false; ta.focus(); return true; })()`);
          await cdp.send('Input.insertText', { text: t });
          await new Promise((r) => setTimeout(r, 700));
          typed = await this._readInteract(cdp, page);
        }
        // 真实打字事件才会让 React 评论框更新状态（Input.insertText 只改 DOM，按钮仍 disable）；
        // 在末尾敲一个空格再退格，触发一次真实键盘输入，最终文本不变。
        if (typed.button && /disable/.test(String(typed.button.cls || ''))) {
          try {
            await cdp.eval(page, `/*TT:commentCaretEnd*/(() => { const ta = document.querySelector('.comment-textarea'); if (!ta) return false; ta.focus(); const r = document.createRange(); r.selectNodeContents(ta); r.collapse(false); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); return true; })()`);
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' });
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
            await new Promise((r) => setTimeout(r, 600));
            typed = await this._readInteract(cdp, page);
          } catch {
            /* ignore，下面还会等按钮并给出明确错误 */
          }
        }
        // 等提交按钮可用（class 不再含 disable）
        let ready2 = false;
        for (let i = 0; i < 8; i++) {
          const b = typed.button || {};
          if (b.text && !/disable/.test(String(b.cls || ''))) {
            ready2 = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 300));
          typed = await this._readInteract(cdp, page);
        }
        if (!ready2) throw new Error('评论已填入但提交按钮仍不可用（可能未登录/字数/敏感词）');
        // 评论提交按钮只认真实鼠标点击（DOM el.click() 在 React 上不触发提交）；按下后绝不再点第二次
        const btnRaw = await cdp.eval(page, `/*TT:commentBtn*/(() => { const b = document.querySelector('.submit-btn'); if (!b) return JSON.stringify({ ok: false }); try { b.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} const r = b.getBoundingClientRect(); return JSON.stringify({ ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`);
        let br = {};
        try {
          br = JSON.parse(String(btnRaw ?? '{}'));
        } catch {
          br = {};
        }
        if (!br || !br.ok) throw new Error('找不到评论提交按钮');
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(br.x), y: Math.round(br.y) });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(br.x), y: Math.round(br.y), button: 'left', clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(br.x), y: Math.round(br.y), button: 'left', clickCount: 1 });
        await new Promise((r) => setTimeout(r, 3200));
        let after = await this._readInteract(cdp, page);
        const norm = (s) => String(s || '').replace(/\s+/g, '');
        const need = norm(t);
        const contains = () => {
          const cs = Array.isArray(after.comments) ? after.comments : [];
          return cs.some((x) => {
            const c = norm(x);
            return c.includes(need) || (need.length > 20 && c.includes(need.slice(0, 20)));
          });
        };
        if (!contains()) {
          await new Promise((r) => setTimeout(r, 2000));
          after = await this._readInteract(cdp, page);
        }
        const afterCs = Array.isArray(after.comments) ? after.comments : [];
        // 只有「评论列表里出现原文」才算成功；列表条数变多不算（异步加载会误报）
        if (!contains()) {
          throw new Error('评论提交后评论列表里没出现原文（可能需验证码/审核延迟/选择器变化）；未重复提交，请到文章页人工确认');
        }
        return { ok: true, action: 'comment', text: t, verified: true, commentsSeen: afterCs.length };
      },
      { launch: true, preferUrl: url },
    );
  }
  async interact({ action, targetId, text, replyTo }) {
    if (action === 'like') return this.like(targetId);
    if (action === 'unlike') return this.unlike(targetId);
    if (action === 'fav') return this.fav(targetId);
    if (action === 'unfav') return this.unfav(targetId);
    if (action === 'comment') return this.comment(targetId, { text, replyTo });
    throw new Error('未知互动动作：' + String(action ?? ''));
  }
  async notifications({ limit = 10 } = {}) {
    const [comments, notify] = await Promise.all([this.commentInbox({ limit }), this.notifyInbox({ limit })]);
    return { comments, notifications: notify };
  }
}

export { UA_DESKTOP };