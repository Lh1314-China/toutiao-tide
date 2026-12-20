/**
 * 发布层：微头条（CDP，流程来自上游参考实现的头条切片，按头条潮风格重写）+ 文章（本轮明确未接入）。
 *
 * 微头条流程要点（来自上游参考实现 autopilot 段的 dry 记录）：
 *   - 入口 https://mp.toutiao.com/profile_v4/weitoutiao/publish（fresh 新页）
 *   - 「请完善账号信息，解锁发布权益」→ 账号资料问题，直接失败并带回原文
 *   - 微头条会回填上次草稿（正文 + 图片）：先探测，再尝试安全清理；清不掉明确失败并停下，绝不叠发
 *   - 正文 [contenteditable="true"]；「我知道了」提示可忽略
 *   - 图片走「图片」入口 + input[type=file]，限 9 张；上传后会弹「确定」确认框
 *   - 成功判定必须核对微头条列表「共 N 条内容」计数严格增加；读不到计数不判成功
 *   - 文章是另一个入口 graphic/publish（封面必选、单图/三图、标题 5–30 字），本轮未接入，
 *     绝不路由到微头条。
 *
 * 所有页面脚本带 /*TT:tag*\/ 标记：真机 CDP 直接执行，测试用假 CDP 按标记应答。
 * ============================================================================
 */
import { mkdir, readFile, writeFile, lstat, realpath } from 'node:fs/promises';
import { join, extname, resolve, sep } from 'node:path';
import { Cdp, ensureChannel } from './cdp.js';
import { dayKey } from './diary.js';
import { redact } from './http.js';

export const PUBLISH = Object.freeze({
  weitoutiao: {
    url: 'https://mp.toutiao.com/profile_v4/weitoutiao/publish',
    listUrl: 'https://mp.toutiao.com/profile_v4/weitoutiao',
    maxImages: 9,
    maxText: 2000,
  },
  article: {
    url: 'https://mp.toutiao.com/profile_v4/graphic/publish',
    minTitle: 5,
    maxTitle: 30,
    coverModes: ['single', 'triple'],
    maxBody: 50000,
    maxTags: 10,
  },
});

export const ARTICLE_CONNECTED = true;

const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif'];
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));

function imageMagicOk(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // jpeg
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // png
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') return true;
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  if (buf[0] === 0x42 && buf[1] === 0x4d) return true; // bmp
  return false;
}

/**
 * 图片文件校验：普通文件（非符号链接）、≤20MB、魔数匹配、且必须在 dataDir 或 settings.imageRoots 之内。
 * fail-closed：dataDir 与 imageRoots 都为空时拒绝上传（仅测试可显式传 allowAnyRoot:true 放行）。
 */
export async function assertImageAllowed(file, { dataDir = '', imageRoots = [], allowAnyRoot = false } = {}) {
  const p = String(file ?? '');
  let st;
  try {
    st = await lstat(p);
  } catch (e) {
    throw new PublishError(`图片不可读：${p}（${e.code || e.message}）`, 'VALIDATION', { file: p });
  }
  if (st.isSymbolicLink()) throw new PublishError(`拒绝符号链接图片：${p}`, 'VALIDATION', { file: p });
  if (!st.isFile()) throw new PublishError(`图片不是普通文件：${p}`, 'VALIDATION', { file: p });
  if (st.size > IMAGE_MAX_BYTES) throw new PublishError(`图片超过 20MB 上限：${p}（${st.size} B）`, 'VALIDATION', { file: p });
  let buf;
  try {
    buf = await readFile(p);
  } catch (e) {
    throw new PublishError(`图片不可读：${p}（${e.code || e.message}）`, 'VALIDATION', { file: p });
  }
  if (!buf.length) throw new PublishError(`图片是空文件：${p}`, 'VALIDATION', { file: p });
  if (!imageMagicOk(buf)) throw new PublishError(`图片内容不是受支持的图片格式（魔数校验失败）：${p}`, 'VALIDATION', { file: p });
  const roots = [];
  if (dataDir) roots.push(String(dataDir));
  if (Array.isArray(imageRoots)) for (const r of imageRoots) if (String(r ?? '').trim()) roots.push(String(r).trim());
  // fail-closed：导出 API 被直接调用且没给 dataDir/imageRoots 时，不能默认放行任意本机文件
  if (!roots.length && !allowAnyRoot) {
    throw new PublishError('图片根目录未配置：请传 dataDir 或 settings.imageRoots（无根目录约束时拒绝上传本机文件）', 'IMAGE_ROOT_REQUIRED', { file: p });
  }
  if (roots.length) {
    let realP;
    try {
      realP = await realpath(p);
    } catch (e) {
      throw new PublishError(`图片真实路径不可解析：${p}（${e.code || e.message}）`, 'VALIDATION', { file: p });
    }
    const realRoots = [];
    for (const r of roots) {
      try {
        realRoots.push(resolve(await realpath(resolve(r))));
      } catch {
        /* 不存在的根目录忽略 */
      }
    }
    const ok = realRoots.some((root) => realP === root || realP.startsWith(root.endsWith(sep) ? root : root + sep));
    if (!ok) throw new PublishError(`图片路径不在允许范围内（仅允许 dataDir 或 settings.imageRoots 下的普通文件）：${p}`, 'VALIDATION', { file: p });
  }
  return { size: st.size, realPath: roots.length ? await realpath(p) : p };
}

export class PublishError extends Error {
  constructor(message, code = 'PUBLISH_FAILED', evidence = {}) {
    super(redact(message));
    this.name = 'PublishError';
    this.code = code;
    this.evidence = evidence || {};
  }
}

// ── 纯校验 ────────────────────────────────────────────────────────────────

export function validateWeitoutiao({ text, images } = {}) {
  const errors = [];
  const warnings = [];
  const body = String(text ?? '');
  const t = body.trim();
  if (!t) errors.push('微头条正文不能为空');
  if (body.length > PUBLISH.weitoutiao.maxText) {
    errors.push(`微头条正文 ${body.length} 字超过上限 ${PUBLISH.weitoutiao.maxText} 字（上限按平台规则，真机未复核）`);
  }
  const imgs = images === undefined || images === null ? [] : images;
  if (!Array.isArray(imgs)) {
    errors.push('images 必须是本地图片路径数组');
  } else {
    if (imgs.length > PUBLISH.weitoutiao.maxImages) errors.push(`微头条图片最多 ${PUBLISH.weitoutiao.maxImages} 张，当前 ${imgs.length} 张`);
    imgs.forEach((p, i) => {
      const s = String(p ?? '').trim();
      if (!s) {
        errors.push(`第 ${i + 1} 张图片路径为空`);
        return;
      }
      if (!IMAGE_EXT.includes(extname(s).toLowerCase())) errors.push(`第 ${i + 1} 张图片扩展名不支持：${extname(s) || '(无)'}（支持 ${IMAGE_EXT.join('/')}）`);
      if (/^https?:\/\//i.test(s)) errors.push(`第 ${i + 1} 张图片是网址，只接受本地文件路径（远程图片请先下载）`);
    });
    if (imgs.length > 0 && t.length < 1) warnings.push('只有图片没有正文');
  }
  return { ok: errors.length === 0, errors, warnings, text: t, images: Array.isArray(imgs) ? imgs.map((x) => String(x ?? '').trim()).filter(Boolean) : [] };
}

export function validateArticle({ title, body, coverMode, coverImages, category, tags } = {}) {
  const errors = [];
  const warnings = [];
  const t = String(title ?? '').trim();
  const b = String(body ?? '');
  if (!t) errors.push('文章标题不能为空');
  else if (t.length < PUBLISH.article.minTitle) warnings.push(`标题 ${t.length} 字，建议 ${PUBLISH.article.minTitle}–${PUBLISH.article.maxTitle} 字`);
  if (t.length > PUBLISH.article.maxTitle) errors.push(`文章标题 ${t.length} 字超过 ${PUBLISH.article.maxTitle} 字上限`);
  if (!b.trim()) errors.push('文章正文不能为空');
  if (b.length > PUBLISH.article.maxBody) errors.push(`文章正文 ${b.length} 字超过上限 ${PUBLISH.article.maxBody} 字`);
  if (/<script\b/i.test(b) || /<script\b/i.test(t)) errors.push('标题/正文不允许包含 <script> 标签');
  const mode = String(coverMode ?? '').trim();
  const covers = Array.isArray(coverImages) ? coverImages.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  if (!mode) errors.push('文章封面必选：coverMode 需为 single（单图 1 张）或 triple（三图 3 张）');
  else if (!PUBLISH.article.coverModes.includes(mode)) errors.push(`coverMode 只能是 single / triple，当前 ${mode}`);
  else {
    const need = mode === 'triple' ? 3 : 1;
    if (covers.length !== need) errors.push(`封面模式 ${mode} 需要 ${need} 张封面图，当前 ${covers.length} 张`);
    covers.forEach((p, i) => {
      if (!IMAGE_EXT.includes(extname(p).toLowerCase())) errors.push(`第 ${i + 1} 张封面扩展名不支持：${extname(p) || '(无)'}`);
    });
  }
  const cat = String(category ?? '').trim();
  if (cat.length > 20) errors.push('分类名称过长（≤20 字）');
  const tagList = (Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(/[,，\s]+/) : []).map((x) => String(x).trim()).filter(Boolean);
  if (tagList.length > PUBLISH.article.maxTags) errors.push(`标签最多 ${PUBLISH.article.maxTags} 个，当前 ${tagList.length} 个`);
  tagList.forEach((x) => {
    if (x.length > 20) errors.push(`标签过长（≤20 字）：${x.slice(0, 24)}`);
  });
  return { ok: errors.length === 0, errors, warnings, title: t, body: b, coverMode: mode, coverImages: covers, category: cat, tags: tagList };
}

/** 从页面文本里读「共 N 张」草稿已选图数；没有返回 0 */
export function parseDraftImages(bodyText) {
  const m = String(bodyText ?? '').match(/共\s*(\d+)\s*张/);
  return m ? Number(m[1]) || 0 : 0;
}

/** 从微头条列表页文本里读「共 N 条内容」；没有返回 null */
export function parseListCount(bodyText) {
  const m = String(bodyText ?? '').match(/共\s*(\d+)\s*条内容/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function detectAccountBlock(bodyText) {
  return String(bodyText ?? '').includes('请完善账号信息');
}

export function detectLoginRedirect(url) {
  const s = String(url ?? '');
  if (!s) return false;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (host === 'sso.toutiao.com' || host === 'passport.toutiao.com') return true;
    return /(^|\.)toutiao\.com$/i.test(host) && /^\/(?:login|passport|sso)(?:\/|$)/i.test(u.pathname);
  } catch {
    return /^(?:sso\.toutiao\.com)|^\/*(?:login|passport)(?:\/|\?|$)/i.test(s);
  }
}

// ── 页面脚本（带 /*TT:tag*/ 标记）────────────────────────────────────────

export const SCRIPTS = {
  location: `/*TT:location*/(() => String(location.href || ''))()`,
  bodyText: `/*TT:bodyText*/(() => String(document.body ? document.body.innerText || '' : ''))()`,
  draftState: `/*TT:draftState*/(() => {
    const ed = document.querySelector('[contenteditable="true"]');
    const body = String(document.body ? document.body.innerText || '' : '');
    const m = body.match(/共\\s*(\\d+)\\s*张/);
    const imageCount = m ? Number(m[1]) : document.querySelectorAll('.weitoutiao-image-item, img[src^="blob:"]').length;
    // 先复制并移除 ProseMirror 占位符（「有什么新鲜事想告诉大家？」是 .syl-placeholder，不是草稿正文）
    let textLength = 0;
    if (ed) {
      const clone = ed.cloneNode(true);
      clone.querySelectorAll('.syl-placeholder, [ignoreel="true"]').forEach((x) => { try { x.remove(); } catch (e) { /* ignore */ } });
      textLength = String(clone.textContent || '').replace(/[\\u200b\\u200c\\u200d]/g, '').trim().length;
    }
    return JSON.stringify({ textLength, imageCount: Number(imageCount) || 0, editorPresent: !!ed, blocked: body.includes('请完善账号信息') });
  })()`,
  selectAllEditor: `/*TT:selectAllEditor*/(() => {
    const sels = ['[contenteditable="true"]', '.ProseMirror'];
    let el = null; let used = '';
    for (const s of sels) { const e = document.querySelector(s); if (e) { el = e; used = s; break; } }
    if (!el) return 'no-el';
    el.focus();
    const sel = window.getSelection(); const r = document.createRange();
    r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
    return (document.activeElement === el || el.contains(document.activeElement)) ? 'ok' : 'focus-miss';
  })()`,
  editorLength: `/*TT:editorLength*/(() => {
    const sels = ['[contenteditable="true"]', '.ProseMirror'];
    const realLen = (e) => { const c = e.cloneNode(true); c.querySelectorAll('.syl-placeholder, [ignoreel="true"]').forEach((x) => { try { x.remove(); } catch (err) { /* ignore */ } }); return String(c.textContent || '').replace(/[\\u200b\\u200c\\u200d]/g, '').trim().length; };
    for (const s of sels) { const e = document.querySelector(s); if (e) return JSON.stringify({ found: true, length: realLen(e), selector: s }); }
    return JSON.stringify({ found: false, length: -1, selector: '' });
  })()`,
  clickImageRemove: `/*TT:clickImageRemove*/(() => {
    const sels = ['.weitoutiao-image-item [class*="close"]', '.weitoutiao-image-item [class*="delete"]', '.weitoutiao-image-item [class*="remove"]', '[class*="image-item"] [class*="close"]', '[class*="image-item"] [class*="delete"]'];
    for (const s of sels) {
      const list = [...document.querySelectorAll(s)].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      if (list.length) { list[list.length - 1].click(); return JSON.stringify({ clicked: true, selector: s }); }
    }
    return JSON.stringify({ clicked: false, selector: '' });
  })()`,
  dismissNotice: `/*TT:dismissNotice*/(() => {
    const list = [...document.querySelectorAll('div,span,button')].filter((e) => String(e.innerText || '').trim() === '我知道了');
    list.forEach((e) => e.click());
    return list.length ? 'ok' : 'none';
  })()`,
  clickImageEntry: `/*TT:clickImageEntry*/(() => {
    const list = [...document.querySelectorAll('span,div,button,a')].filter((e) => String(e.innerText || '').trim() === '图片' && e.getBoundingClientRect().width > 8);
    const el = list[list.length - 1];
    if (el) el.click();
    return el ? 'ok' : 'none';
  })()`,
  clickConfirm: `/*TT:clickConfirm*/(() => {
    const list = [...document.querySelectorAll('button, div, span')].filter((e) => String(e.innerText || '').trim() === '确定' && e.getBoundingClientRect().width > 20);
    const b = list[list.length - 1];
    if (b) (b.closest('button') || b).click();
    return b ? 'ok' : 'none';
  })()`,
  clickPublish: `/*TT:clickPublish*/(() => {
    const T = '发布';
    const els = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter((e) => {
      const t = String(e.innerText || '').trim();
      const r = e.getBoundingClientRect();
      return t === T && r.width > 8 && r.height > 8 && r.width < 200;
    });
    const el = els[els.length - 1] || els[0];
    if (!el) return 'none';
    (el.tagName === 'BUTTON' ? el : (el.closest('button') || el)).click();
    return 'clicked';
  })()`,
  listCount: `/*TT:listCount*/(() => {
    const body = String(document.body ? document.body.innerText || '' : '');
    const m = body.match(/共\\s*(\\d+)\\s*条内容/);
    return JSON.stringify({ count: m ? Number(m[1]) : null, bodySnippet: body.slice(0, 160) });
  })()`,
};

// ── 低层原语（真机走 CDP；测试用假 CDP 对同一标记应答）─────────────────

async function getCdp(deps = {}) {
  if (deps.cdp) return { cdp: deps.cdp, owns: false };
  const port = Number(deps.port) || 9342;
  await ensureChannel({ port, profileDir: deps.profileDir, exe: deps.exe || '', url: '' });
  return { cdp: new Cdp({ port }), owns: true };
}

async function gotoFresh(cdp, url, sleepFn) {
  const host = new URL(url).host;
  try {
    const pages = await cdp.pages();
    for (const p of (pages || []).filter((x) => x.type === 'page' && String(x.url || '').includes(host))) {
      await fetch(`http://127.0.0.1:${cdp.port}/json/close/${p.id}`, { method: 'GET' }).catch(() => {});
    }
    if ((pages || []).some((x) => x.type === 'page' && String(x.url || '').includes(host))) await sleepFn(400);
  } catch {
    /* 列页面失败不阻塞：下一步 openPage 会给出真错误 */
  }
  const page = await cdp.openPage(url);
  await sleepFn(600);
  await cdp.connect(page);
  await cdp.send('Page.enable');
  try {
    await cdp.send('Page.navigate', { url });
  } catch {
    /* 有的假/旧实现 openPage 已导航 */
  }
  await sleepFn(800);
  return page;
}

async function readDraftState(cdp, page) {
  const raw = await cdp.eval(page, SCRIPTS.draftState);
  let j;
  try {
    j = JSON.parse(String(raw ?? '{}'));
  } catch {
    throw new PublishError('读取草稿状态失败（页面脚本返回异常）', 'DRAFT_READ_FAILED');
  }
  return {
    textLength: Number(j.textLength) || 0,
    imageCount: Number(j.imageCount) || 0,
    editorPresent: j.editorPresent === true,
    blocked: j.blocked === true,
  };
}

async function clearEditorText(cdp, page, sleepFn) {
  const sel = await cdp.eval(page, SCRIPTS.selectAllEditor);
  if (sel === 'no-el') throw new PublishError('找不到正文编辑器 [contenteditable="true"]，无法清空草稿', 'NO_EDITOR');
  if (sel !== 'ok') throw new PublishError('正文编辑器聚焦失败：' + sel, 'EDITOR_FOCUS');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
  await sleepFn(250);
  // 兜底：Backspace 没清掉（受控组件不吃键）时直接清 DOM 并触发 input
  await cdp.eval(
    page,
    `/*TT:clearEditorFallback*/(() => {
      const sels = ['[contenteditable="true"]', '.ProseMirror'];
      const realLen = (e) => { const c = e.cloneNode(true); c.querySelectorAll('.syl-placeholder, [ignoreel="true"]').forEach((x) => { try { x.remove(); } catch (err) { /* ignore */ } }); return String(c.textContent || '').replace(/[\\u200b\\u200c\\u200d]/g, '').trim().length; };
      for (const s of sels) { const e = document.querySelector(s); if (e) { if (realLen(e) > 0) { e.innerHTML = ''; e.dispatchEvent(new Event('input', { bubbles: true })); } return realLen(e); } }
      return -1;
    })()`,
  );
  await sleepFn(200);
}

async function clearDraftImages(cdp, page, sleepFn) {
  for (let round = 0; round < 12; round++) {
    const st = await readDraftState(cdp, page);
    if (st.imageCount <= 0) return;
    const raw = await cdp.eval(page, SCRIPTS.clickImageRemove);
    let r = {};
    try {
      r = JSON.parse(String(raw ?? '{}'));
    } catch {
      r = {};
    }
    if (!r.clicked) {
      throw new PublishError(
        `草稿里已有 ${st.imageCount} 张旧图，自动清理未成功（图片删除控件选择器未在真机校准 unverified）。已停止发布，绝不叠发；请先在专用 Edge 的微头条发布页手动清空草稿后重试`,
        'DRAFT_BLOCKED',
        { initialDraft: { imageCount: st.imageCount }, cleanAction: 'clickImageRemove:none' },
      );
    }
    await sleepFn(300);
  }
  const last = await readDraftState(cdp, page);
  if (last.imageCount > 0) {
    throw new PublishError(
      `草稿里仍有 ${last.imageCount} 张旧图，自动清理多轮未清空。已停止发布，绝不叠发；请先手动清空草稿`,
      'DRAFT_BLOCKED',
      { initialDraft: { imageCount: last.imageCount }, cleanAction: 'clickImageRemove:exhausted' },
    );
  }
}

async function prepareDraftClean(cdp, page, sleepFn) {
  const first = await readDraftState(cdp, page);
  if (first.blocked) {
    throw new PublishError('平台提示「请完善账号信息，解锁发布权益」：账号资料未完善，平台不允许发布（页面原文已带回）', 'ACCOUNT_BLOCKED', { bodySnippet: '请完善账号信息，解锁发布权益' });
  }
  if (!first.editorPresent) throw new PublishError('微头条发布页未就绪（未出现正文编辑器）', 'PAGE_NOT_READY');
  const initialDraft = { textLength: first.textLength, imageCount: first.imageCount };
  const actions = [];
  if (first.textLength > 0) {
    await clearEditorText(cdp, page, sleepFn);
    actions.push('clearText');
  }
  if (first.imageCount > 0) {
    await clearDraftImages(cdp, page, sleepFn);
    actions.push('clearImages');
  }
  const after = await readDraftState(cdp, page);
  if (after.textLength > 0 || after.imageCount > 0) {
    throw new PublishError(
      `草稿清理后仍有残留（正文 ${after.textLength} 字 / 图片 ${after.imageCount} 张），已停止发布，绝不叠发；请先在专用 Edge 里手动清空草稿`,
      'DRAFT_BLOCKED',
      { initialDraft, cleanActions: actions, residual: { textLength: after.textLength, imageCount: after.imageCount } },
    );
  }
  return { draftCleared: first.textLength > 0 || first.imageCount > 0, initialDraft, cleanActions: actions };
}

async function fillEditor(cdp, page, text, sleepFn) {
  const sel = await cdp.eval(page, SCRIPTS.selectAllEditor);
  if (sel === 'no-el') throw new PublishError('找不到正文编辑器 [contenteditable="true"]（选择器未校准）', 'NO_EDITOR');
  if (sel !== 'ok') throw new PublishError('正文编辑器聚焦失败：' + sel, 'EDITOR_FOCUS');
  await cdp.send('Input.insertText', { text: String(text) });
  await sleepFn(400);
  const raw = await cdp.eval(page, SCRIPTS.editorLength);
  let st = {};
  try {
    st = JSON.parse(String(raw ?? '{}'));
  } catch {
    st = {};
  }
  const len = Number(st.length) || -1;
  const need = Math.min(20, String(text).length);
  if (!st.found) throw new PublishError('正文编辑器在写入后消失（页面可能改版/跳转）', 'FILL_FAILED');
  if (!(len >= need)) throw new PublishError(`正文没写进去（长度 ${len} < 期望至少 ${need}）`, 'FILL_FAILED', { expected: String(text).length, actual: len });
  return len;
}

async function attachImages(cdp, page, files, sleepFn) {
  const entry = await cdp.eval(page, SCRIPTS.clickImageEntry);
  await sleepFn(500);
  await cdp.connect(page);
  await cdp.send('DOM.enable');
  let nodeId = 0;
  try {
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const q = await cdp.send('DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' });
    nodeId = Array.isArray(q?.nodeIds) ? q.nodeIds.find((x) => x) : 0;
  } catch {
    nodeId = 0;
  }
  if (!nodeId) {
    throw new PublishError('找不到图片文件输入框 input[type=file]（页面可能改版；「图片」入口结果：' + String(entry) + '）', 'UPLOAD_NO_INPUT');
  }
  await cdp.send('DOM.setFileInputFiles', { nodeId, files });
  await sleepFn(800);
  // 上传后会弹「确定」确认框（我的素材/本地上传… 取消/确定）
  const confirm = await cdp.eval(page, SCRIPTS.clickConfirm);
  await sleepFn(500);
  const st = await readDraftState(cdp, page);
  if (st.imageCount <= 0) {
    throw new PublishError(
      `图片没有进正文（编辑器里没有「共 N 张」也没有缩略图；已提交 ${files.length} 张，「确定」弹窗：${String(confirm)}）`,
      'UPLOAD_NOT_CONFIRMED',
      { clickedConfirm: confirm === 'ok', submitted: files.length },
    );
  }
  return st.imageCount;
}

async function clickPublishButton(cdp, page, sleepFn) {
  const out = await cdp.eval(page, SCRIPTS.clickPublish);
  if (out !== 'clicked') throw new PublishError('找不到「发布」按钮（选择器未校准或页面改版）', 'NO_PUBLISH_BUTTON');
  await sleepFn(300);
}

async function waitLeavePublishPage(cdp, page, { timeoutMs, pollMs, sleepFn }) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    let href = '';
    try {
      href = String((await cdp.eval(page, SCRIPTS.location)) ?? '');
    } catch {
      href = '';
    }
    if (href && !/^about:blank/.test(href) && !href.includes('/weitoutiao/publish')) return { left: true, href };
    await sleepFn(pollMs);
  }
  return { left: false, href: '' };
}

/**
 * 读微头条列表「共 N 条内容」。读不到返回 null（调用方据此决定严不严）。
 * listUrl 只允许 mp.toutiao.com 的微头条列表，防误开别处。
 */
async function readListCount(cdp, { listUrl, attempts = 12, pollMs = 600, sleepFn = DEFAULT_SLEEP, forceReload = false }) {
  const target = String(listUrl || PUBLISH.weitoutiao.listUrl);
  if (!/^https:\/\/mp\.toutiao\.com\/profile_v4\/weitoutiao\/?$/.test(target)) throw new Error('列表地址不合法');
  try {
    const pages = await cdp.pages();
    let p = (pages || []).find((x) => x.type === 'page' && String(x.url || '').includes('mp.toutiao.com/profile_v4/weitoutiao') && !String(x.url || '').includes('/publish'));
    if (!p) {
      p = await cdp.openPage(target);
      await sleepFn(800);
      await cdp.connect(p);
      await cdp.send('Page.enable');
      try {
        await cdp.send('Page.navigate', { url: target });
      } catch {
        /* ignore */
      }
    } else if (forceReload) {
      // 列表页可能是旧的（停在发布前/上一轮缓存），不重载就会读到旧计数 → 误判「没多发」
      try {
        await cdp.connect(p);
        await cdp.send('Page.enable');
        await cdp.send('Page.navigate', { url: target });
        await sleepFn(1200);
      } catch {
        /* ignore */
      }
    }
    await cdp.connect(p);
    for (let i = 0; i < attempts; i++) {
      try {
        const raw = await cdp.eval(p, SCRIPTS.listCount);
        const j = JSON.parse(String(raw ?? '{}'));
        if (j.count !== null && j.count !== undefined && Number.isFinite(Number(j.count))) return Number(j.count);
      } catch {
        /* 页面可能还在加载 */
      }
      await sleepFn(pollMs);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 发微头条。
 * @param {object} o
 * @param {string} o.text 正文
 * @param {string[]} [o.images] 本地图片 0–9 张
 * @param {boolean} [o.dry=true] true=只填表不点发布；false=真实发布（调用方须先过写闸门：confirm/allowWrites/风控/锁/额度）
 * @param {object} [o.deps] { cdp?, port?, profileDir?, exe?, sleepFn?, timeouts?, shotDir? }
 */
export async function publishWeitoutiao({ text, images = [], dry = true, deps = {} } = {}) {
  const v = validateWeitoutiao({ text, images });
  if (!v.ok) throw new PublishError('微头条校验失败：' + v.errors.join('；'), 'VALIDATION', { errors: v.errors, warnings: v.warnings });
  // 图片在干跑与真实发布前都做校验：普通文件 / 魔数 / ≤20MB / 必须在 dataDir 或 settings.imageRoots 之内
  const checkImages = async () => {
    for (let i = 0; i < v.images.length; i++) {
      try {
        await assertImageAllowed(v.images[i], { dataDir: deps.dataDir || '', imageRoots: deps.imageRoots || [], allowAnyRoot: deps.allowAnyRoot === true });
      } catch (e) {
        throw new PublishError(`第 ${i + 1} 张图片校验失败：${e.message}`, e.code || 'VALIDATION', { file: v.images[i] });
      }
    }
  };
  await checkImages();
  const sleepFn = deps.sleepFn || DEFAULT_SLEEP;
  const timeouts = { ready: 20_000, leave: 25_000, poll: 600, listPoll: 600, listAttempts: 16, ...(deps.timeouts || {}) };
  const evidence = { draftCleared: false, initialDraft: null, cleanActions: [], textLength: v.text.length, imageCount: 0, beforeCount: null, afterCount: null, shot: '' };
  let page = null;
  let cdp = null;
  let owns = false;
  try {
    const got = await getCdp(deps);
    cdp = got.cdp;
    owns = got.owns;
    page = await gotoFresh(cdp, PUBLISH.weitoutiao.url, sleepFn);

    // 等页面就绪（编辑器出现或账号拦截提示出现）
    const started = Date.now();
    let st = null;
    while (Date.now() - started < timeouts.ready) {
      let href = '';
      try {
        href = String((await cdp.eval(page, SCRIPTS.location)) ?? '');
      } catch {
        href = '';
      }
      if (detectLoginRedirect(href)) {
        throw new PublishError(`微头条发布页跳到了登录页（${redact(href).slice(0, 80)}）：请先在专用 Edge 登录后重试`, 'LOGIN_REQUIRED');
      }
      try {
        st = await readDraftState(cdp, page);
        if (st.blocked || st.editorPresent) break;
      } catch {
        st = null;
      }
      await sleepFn(timeouts.poll);
    }
    if (!st || (!st.blocked && !st.editorPresent)) {
      throw new PublishError('微头条发布页未就绪（未出现编辑器，可能未登录、被重定向或页面改版）', 'PAGE_NOT_READY');
    }
    if (st.blocked) {
      throw new PublishError('平台提示「请完善账号信息，解锁发布权益」：账号资料未完善，平台不允许发布（页面原文已带回）', 'ACCOUNT_BLOCKED', { bodySnippet: '请完善账号信息，解锁发布权益' });
    }

    // 草稿回填：先清场；清不掉就明确失败停下，绝不叠发
    const clean = await prepareDraftClean(cdp, page, sleepFn);
    evidence.draftCleared = clean.draftCleared;
    evidence.initialDraft = clean.initialDraft;
    evidence.cleanActions = clean.cleanActions;

    await fillEditor(cdp, page, v.text, sleepFn);
    try {
      await cdp.eval(page, SCRIPTS.dismissNotice);
    } catch {
      /* 提示弹窗没有就算了 */
    }

    if (v.images.length) {
      // 上传前再校验一次（缩短校验与 DOM.setFileInputFiles 之间的 TOCTOU 窗口：期间被换成符号链接/根外文件/坏文件会在此拒绝）
      await checkImages();
      evidence.imageCount = await attachImages(cdp, page, v.images, sleepFn);
    }

    if (dry) {
      return {
        ok: true,
        dry: true,
        status: 'dry-run',
        url: PUBLISH.weitoutiao.url,
        message: `干跑：正文（${v.text.length} 字）${v.images.length ? ` + 图片 ${evidence.imageCount} 张` : ''}已进编辑器，未点发布`,
        evidence,
      };
    }

    // ── 真实发布 ──────────────────────────────────────────
    evidence.beforeCount = await readListCount(cdp, { listUrl: PUBLISH.weitoutiao.listUrl, sleepFn, attempts: timeouts.listAttempts, pollMs: timeouts.listPoll, forceReload: true });
    // 统计列表可能把连接切到了列表页 → 切回投稿页再点发布
    await cdp.connect(page);
    await cdp.send('Page.enable');
    await clickPublishButton(cdp, page, sleepFn);
    const leftRes = await waitLeavePublishPage(cdp, page, { timeoutMs: timeouts.leave, pollMs: timeouts.poll, sleepFn });
    if (!leftRes.left) {
      let body = '';
      try {
        body = String((await cdp.eval(page, SCRIPTS.bodyText)) ?? '');
      } catch {
        body = '';
      }
      const snippet = redact(body.replace(/\s+/g, ' ').trim()).slice(0, 160);
      if (detectAccountBlock(body)) throw new PublishError('平台提示「请完善账号信息，解锁发布权益」：账号资料未完善，未发布成功', 'ACCOUNT_BLOCKED', { bodySnippet: snippet });
      throw new PublishError(`点了发布但还停在投稿页，判定未发布成功。页面原文：${snippet || '(读不到页面文本)'}`, 'PUBLISH_UNCONFIRMED', { bodySnippet: snippet });
    }
    // 发布后强制刷新列表再读计数；若还没跳，再等一轮（列表刷新/审核入列有延迟；不重发，只重读）
    evidence.afterCount = await readListCount(cdp, { listUrl: PUBLISH.weitoutiao.listUrl, sleepFn, attempts: timeouts.listAttempts, pollMs: timeouts.listPoll, forceReload: true });
    if (evidence.beforeCount !== null && (evidence.afterCount === null || !(evidence.afterCount > evidence.beforeCount))) {
      const retry = await readListCount(cdp, { listUrl: PUBLISH.weitoutiao.listUrl, sleepFn, attempts: Math.max(6, timeouts.listAttempts), pollMs: Math.max(800, timeouts.listPoll), forceReload: true });
      if (retry !== null && (evidence.afterCount === null || retry > evidence.afterCount)) evidence.afterCount = retry;
    }
    if (evidence.afterCount === null) {
      throw new PublishError('发布后无法核对微头条列表计数（未读到「共 N 条内容」），不判定成功；请到微头条列表人工确认', 'COUNT_UNAVAILABLE', evidence);
    }
    if (evidence.beforeCount !== null && !(evidence.afterCount > evidence.beforeCount)) {
      throw new PublishError(`点了发布、页面也跳走了，但微头条列表没多（${evidence.beforeCount} → ${evidence.afterCount}），判定未发布成功`, 'COUNT_NOT_INCREASED', evidence);
    }
    if (evidence.beforeCount === null && !(evidence.afterCount >= 1)) {
      throw new PublishError('发布前未读到列表计数，发布后读到为 0 条，无法确认成功', 'COUNT_NOT_INCREASED', evidence);
    }
    let finalUrl = leftRes.href;
    try {
      await cdp.connect(page);
      const again = String((await cdp.eval(page, SCRIPTS.location)) ?? '');
      if (again) finalUrl = again;
    } catch {
      /* 用离开时的 href */
    }
    evidence.publishedUrl = finalUrl || PUBLISH.weitoutiao.listUrl;
    evidence.checkedAt = new Date().toISOString();
    return {
      ok: true,
      dry: false,
      status: 'published',
      url: evidence.publishedUrl,
      message: `微头条已提交（列表计数已核对：${evidence.beforeCount ?? '?'} → ${evidence.afterCount}）`,
      evidence,
    };
  } catch (e) {
    const err = e instanceof PublishError ? e : new PublishError(`微头条发布失败：${redact(String(e?.message ?? e))}`, e?.code === 'CHANNEL_DOWN' || e?.code === 'NO_EDGE' || e?.code === 'PORT_BUSY_NOT_EDGE' || e?.code === 'CHANNEL_TIMEOUT' ? 'CHANNEL' : 'PUBLISH_FAILED', { cause: redact(String(e?.message ?? e)).slice(0, 200) });
    err.evidence = { ...evidence, ...(err.evidence || {}) };
    // 失败现场截图（有 cdp 与目录时）；只报相对名，不把本机绝对路径放进工具输出
    if (deps.shotDir && cdp && page && typeof cdp.shot === 'function' && deps.captureOnError !== false) {
      try {
        await mkdir(deps.shotDir, { recursive: true });
        const name = `fail-${Date.now()}.png`;
        await cdp.shot(page, join(deps.shotDir, name));
        err.evidence.shot = 'shots/' + name;
      } catch {
        /* 截图失败不影响主错误 */
      }
    }
    throw err;
  } finally {
    if (owns && cdp && typeof cdp.close === 'function') {
      try {
        await cdp.close();
      } catch {
        /* ignore */
      }
    }
  }
}

// ── 文章发布 CDP 小工具 ───────────────────────────────────────────────
async function waitEval(cdp, page, expr, attempts = 20, pollMs = 500) {
  for (let i = 0; i < attempts; i++) {
    try {
      const v = await cdp.eval(page, `/*TT:ready*/${expr}`);
      if (v === true || String(v).trim() === 'true' || String(v).trim() === '1') return true;
    } catch {
      /* 页面还在加载/重渲染 */
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

/** 真实鼠标点某个坐标（先 mouseMoved 再按下/抬起）；返回是否发出 */
async function mouseClickAt(cdp, x, y) {
  try {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y) });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    return true;
  } catch {
    return false;
  }
}

/**
 * 发文章（CDP 文章发布页；2026-12-20 登录态实测）。
 *   dry=true  → 只做校验，不打开浏览器、不发布
 *   dry=false → 打开 graphic/publish，填标题/正文/封面（单图或三图），预览并发布，再在文章列表核对标题
 * 安全：不覆盖已有草稿（检测到「继续编辑」就 DRAFT_EXISTS 停止）；发布后如弹出「作品同步授权」一律点「取消」，不代开同步。
 */
export async function publishArticle({ title, body, coverMode, coverImages = [], category = '', tags = [], dry = true, deps = {} } = {}) {
  const v = validateArticle({ title, body, coverMode, coverImages, category, tags });
  if (!v.ok) throw new PublishError('文章校验失败：' + v.errors.join('；'), 'VALIDATION', { errors: v.errors, warnings: v.warnings });
  const wantsMeta = String(v.category || '').trim() !== '' || (Array.isArray(v.tags) && v.tags.length > 0);
  const metaNote = '文章发布页没有分类/标签入口（2026-12-20 真机 DOM 核对）；真实发布若带 category/tags 会被明确拒绝，不会静默忽略';
  if (dry) {
    const warnings = [...(Array.isArray(v.warnings) ? v.warnings : []), ...(wantsMeta ? [metaNote] : [])];
    return {
      ok: true,
      dry: true,
      connected: false,
      status: 'dry-run',
      url: PUBLISH.article.url,
      message: '干跑通过：标题/正文/封面校验无误。文章真实发布已接入（CDP 文章发布页，2026-12-20 登录态实测）；本干跑未打开浏览器、未发布。' + (wantsMeta ? '注意：' + metaNote + '。' : ''),
      validation: { ...v, warnings },
      evidence: { connected: false, entry: PUBLISH.article.url, published: false, categorySupported: false, tagsSupported: false },
    };
  }
  if (wantsMeta) {
    throw new PublishError(
      `文章发布页没有分类/标签入口（${PUBLISH.article.url}，2026-12-20 真机 DOM 核对）：为避免静默忽略，带 category/tags 的真实发布已拒绝；请不传分类/标签后重试（页面本身也不显示它们）`,
      'CATEGORY_TAGS_UNSUPPORTED',
      { validation: v, categorySupported: false, tagsSupported: false },
    );
  }
  const t = String(v.title);
  const b = String(v.body);
  const images = Array.isArray(v.coverImages) ? v.coverImages : [];
  const mode = v.coverMode === 'triple' ? 'triple' : 'single';
  const needImages = mode === 'triple' ? 3 : 1;
  if (images.length !== needImages) throw new PublishError(`封面模式 ${mode} 需要 ${needImages} 张封面图（当前 ${images.length} 张）`, 'VALIDATION');
  // 封面图安全校验（根目录/符号链接/大小/魔数），与微头条同一套 fail-closed 规则
  for (let i = 0; i < images.length; i++) {
    try {
      await assertImageAllowed(images[i], { dataDir: deps.dataDir || '', imageRoots: deps.imageRoots || [], allowAnyRoot: deps.allowAnyRoot === true });
    } catch (e) {
      throw new PublishError(`第 ${i + 1} 张封面校验失败：${e.message}`, e.code || 'VALIDATION', { file: images[i] });
    }
  }
  const sleepFn = deps.sleepFn || DEFAULT_SLEEP;
  const timeouts = { ready: 20_000, step: 500, upload: 25_000, preview: 12_000, publish: 22_000, ...(deps.timeouts || {}) };
  const evidence = { connected: true, titleLength: t.length, bodyLength: b.length, coverMode: mode, coverImages: images.length, uploadedCovers: 0, previewOpened: false, published: false };
  let page = null;
  let cdp = null;
  let owns = false;
  const closeAiDrawer = async () => {
    try {
      await cdp.eval(page, `/*TT:closeAi*/(() => { const d = document.querySelector('.ai-assistant-drawer'); if (d) d.style.display = 'none'; const p = document.querySelector('.ai-assistant-panel-body'); if (p) { let e = p; for (let i = 0; i < 8 && e.parentElement; i++) { e = e.parentElement; if (e.classList && e.classList.contains('byte-drawer-wrapper')) break; } if (e !== p) e.style.display = 'none'; } return true; })()`);
    } catch {
      /* ignore */
    }
    await sleepFn(350);
  };
  try {
    // 先在 Node 侧再校验一次（缩短校验与上传之间的 TOCTOU 窗口）
    for (const p of images) await assertImageAllowed(p, { dataDir: deps.dataDir || '', imageRoots: deps.imageRoots || [], allowAnyRoot: deps.allowAnyRoot === true });
    const got = await getCdp(deps);
    cdp = got.cdp;
    owns = got.owns;
    page = await gotoFresh(cdp, PUBLISH.article.url, sleepFn);
    const titleReady = await waitEval(cdp, page, `!!([...document.querySelectorAll('textarea')].find(e => /请输入文章标题/.test(String(e.getAttribute('placeholder') || ''))))`, Math.ceil(timeouts.ready / timeouts.step), timeouts.step);
    const hrefNow = String((await cdp.eval(page, SCRIPTS.location)) ?? '');
    if (detectLoginRedirect(hrefNow)) throw new PublishError(`文章发布页跳到了登录页（${redact(hrefNow).slice(0, 80)}）：请先在专用 Edge 登录后重试`, 'LOGIN_REQUIRED');
    const draftPrompt = await cdp.eval(page, `/*TT:draftPrompt*/(() => { const b = [...document.querySelectorAll('button')].find(e => String(e.innerText || '').trim() === '继续编辑'); return !!b; })()`);
    if (draftPrompt === true) {
      throw new PublishError('文章编辑页有未保存的草稿（页面出现「继续编辑」）：为避免覆盖你的草稿已停止发布，请先在专用 Edge 的文章发布页处理草稿后重试', 'DRAFT_EXISTS');
    }
    if (!titleReady) throw new PublishError('文章发布页未就绪（未出现标题输入框，可能未登录/被重定向/页面改版）', 'PAGE_NOT_READY');

    // 1) 标题
    await cdp.eval(page, `/*TT:titleFocus*/(() => { const ta = [...document.querySelectorAll('textarea')].find(e => /请输入文章标题/.test(String(e.getAttribute('placeholder') || ''))); if (!ta) return false; try { ta.scrollIntoView({ block: 'center' }); } catch (e) {} ta.focus(); ta.select(); return true; })()`);
    await cdp.send('Input.insertText', { text: t });
    await sleepFn(600);
    let titleVal = await cdp.eval(page, `/*TT:titleVal*/(() => { const ta = [...document.querySelectorAll('textarea')].find(e => /请输入文章标题/.test(String(e.getAttribute('placeholder') || ''))); return ta ? String(ta.value || '') : ''; })()`);
    if (String(titleVal) !== t) {
      // 兜底：原生 setter + input 事件（React 受控 textarea）
      await cdp.eval(page, `/*TT:titleSet*/(() => { const ta = [...document.querySelectorAll('textarea')].find(e => /请输入文章标题/.test(String(e.getAttribute('placeholder') || ''))); if (!ta) return false; const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, ${JSON.stringify(t)}); ta.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleepFn(500);
      titleVal = await cdp.eval(page, `/*TT:titleVal*/(() => { const ta = [...document.querySelectorAll('textarea')].find(e => /请输入文章标题/.test(String(e.getAttribute('placeholder') || ''))); return ta ? String(ta.value || '') : ''; })()`);
    }
    if (String(titleVal) !== t) throw new PublishError('文章标题没写进去（输入框仍为空或被截断）', 'TITLE_NOT_FILLED', { titleGot: String(titleVal || '').slice(0, 40) });

    // 2) 正文
    const fillBodyOnce = async () => {
      await cdp.eval(page, `/*TT:bodyFocus*/(() => { const ed = document.querySelector('.ProseMirror[contenteditable="true"]'); if (!ed) return false; try { ed.scrollIntoView({ block: 'center' }); } catch (e) {} ed.focus(); const r = document.createRange(); r.selectNodeContents(ed); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); return true; })()`);
      await cdp.send('Input.insertText', { text: b });
      await sleepFn(900);
      return cdp.eval(page, `/*TT:bodyState*/(() => { const ed = document.querySelector('.ProseMirror'); const txt = ed ? String(ed.innerText || '') : ''; const bodyTxt = String(document.body ? document.body.innerText : ''); return JSON.stringify({ text: txt.slice(0, 300), len: txt.length, count: (bodyTxt.match(/共\\s*(\\d+)\\s*字/) || [])[1] || '' }); })()`);
    };
    let bodyState = JSON.parse(String((await fillBodyOnce()) ?? '{}'));
    if (!String(bodyState.text || '').includes(b.slice(0, 12))) {
      bodyState = JSON.parse(String((await fillBodyOnce()) ?? '{}'));
    }
    if (!String(bodyState.text || '').includes(b.slice(0, 12))) throw new PublishError('文章正文没写进去（编辑器里没看到正文开头）', 'BODY_NOT_FILLED', { bodyLen: String(bodyState.text || '').length });

    // 3) 封面：选模式 → 添加 → 设文件 → 上传弹窗点「确定」→ 数封面图
    if (!(await waitEval(cdp, page, `!!document.querySelector('.article-cover-add') || document.querySelectorAll('.article-cover-images img').length > 0`, 10, timeouts.step))) {
      throw new PublishError('文章页未出现封面区（页面改版或未加载完）', 'COVER_NOT_READY');
    }
    const existingCovers = Number(await cdp.eval(page, `document.querySelectorAll('.article-cover-images img').length`)) || 0;
    if (existingCovers > 0) throw new PublishError(`文章封面区已有 ${existingCovers} 张旧图（可能是未保存草稿）：为避免混用/覆盖已停止，请先在专用 Edge 清理草稿封面后重试`, 'DRAFT_EXISTS');
    const modeVal = mode === 'triple' ? '3' : '2';
    const modeLabel = mode === 'triple' ? '三图' : '单图';
    // 封面模式：React 单选只认真实鼠标点 label；DOM click 会只改 input.checked 而视觉/状态仍是旧的（单图 → 传 3 张只留 1 张）
    const modeCheckExpr = `/*TT:coverModeNow*/(() => { const labels = [...document.querySelectorAll('.article-cover-radio-group label')]; const t = labels.find(l => String(l.innerText || '').trim() === ${JSON.stringify(modeLabel)}); return !!(t && t.querySelector('.byte-radio-inner.checked')); })()`;
    const modeRectExpr = `/*TT:coverModeRect*/(() => { const labels = [...document.querySelectorAll('.article-cover-radio-group label')]; const t = labels.find(l => String(l.innerText || '').trim() === ${JSON.stringify(modeLabel)}); if (!t) return JSON.stringify({ ok: false }); try { t.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} const r = t.getBoundingClientRect(); return JSON.stringify({ ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`;
    let modeNow = await cdp.eval(page, modeCheckExpr);
    for (let attempt = 0; attempt < 2 && modeNow !== true; attempt++) {
      const rrRaw = await cdp.eval(page, modeRectExpr);
      let rr = {};
      try {
        rr = JSON.parse(String(rrRaw ?? '{}'));
      } catch {
        rr = {};
      }
      if (!rr || !rr.ok) throw new PublishError(`找不到文章封面模式「${modeLabel}」`, 'COVER_NOT_READY');
      await mouseClickAt(cdp, rr.x, rr.y);
      await sleepFn(700);
      modeNow = await cdp.eval(page, modeCheckExpr);
    }
    if (modeNow !== true) throw new PublishError(`封面模式没切换成「${modeLabel}」（真实鼠标点了 label 但视觉仍未选中）`, 'COVER_MODE_FAILED');
    await cdp.eval(page, `/*TT:coverOpen*/(() => { const el = document.querySelector('.article-cover-add'); if (!el) return false; try { el.scrollIntoView({ block: 'center' }); } catch (e) {} el.click(); return true; })()`);
    const fileReady = await waitEval(cdp, page, `document.querySelectorAll('input[type=file]').length > 0`, 12, timeouts.step);
    if (!fileReady) throw new PublishError('点了添加封面但没出现文件输入框', 'COVER_UPLOAD_FAILED');
    const obj = await cdp.send('Runtime.evaluate', { expression: `(() => { const fs = [...document.querySelectorAll('input[type=file]')]; return fs.find(e => e.id !== 'upload-drag-input') || fs[0] || null; })()`, returnByValue: false });
    const objectId = obj && obj.result && obj.result.objectId;
    if (!objectId) throw new PublishError('找不到可用的封面上传 input[type=file]', 'COVER_UPLOAD_FAILED');
    await cdp.send('DOM.setFileInputFiles', { files: images, objectId });
    // 等上传完成弹窗（出现「确定」且正文含「已上传」）
    const uploadReady = await waitEval(cdp, page, `[...document.querySelectorAll('button, .byte-btn')].some(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && String(e.innerText || '').trim() === '确定'; }) && /已上传|上传成功|图片尺寸过小|上传失败|格式不支持|图片过大|不超过/.test(String(document.body ? document.body.innerText : ''))`, Math.ceil(timeouts.upload / timeouts.step), timeouts.step);
    if (!uploadReady) {
      const snip = redact(String((await cdp.eval(page, SCRIPTS.bodyText)) ?? '').replace(/\s+/g, ' ')).slice(0, 160);
      throw new PublishError(`封面上传未完成（没等到上传完成弹窗）：页面原文 ${snip || '(读不到)'}`, 'COVER_UPLOAD_FAILED');
    }
    // 上传弹窗的校验提示（图片过小/格式不符/上传失败）要明确报出来，不能只看「已上传」就往下点
    const uploadMsg = String((await cdp.eval(page, `/*TT:uploadMsg*/(() => { const t = String(document.body ? document.body.innerText : ''); const i = t.indexOf('已上传'); return i >= 0 ? t.slice(i, i + 260).replace(/\\s+/g, ' ') : ''; })()`)) ?? '');
    if (/图片尺寸过小|上传失败|格式不支持|图片过大|不超过/.test(uploadMsg)) {
      throw new PublishError('封面上传被拒：' + uploadMsg.slice(0, 140), 'COVER_REJECTED', { uploadMsg });
    }
    await sleepFn(700);
    // 用真实鼠标点上传弹窗的「确定」（DOM click 在弹窗动画/React 上偶发不生效）；若对话框还在再 DOM 兜底一次
    const coverBtnRaw = await cdp.eval(page, `/*TT:coverConfirm*/(() => { const btns = [...document.querySelectorAll('button, .byte-btn')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && String(e.innerText || '').trim() === '确定'; }); const b = btns[btns.length - 1]; if (!b) return JSON.stringify({ ok: false }); try { b.scrollIntoView({ block: 'center' }); } catch (e) {} const r = b.getBoundingClientRect(); return JSON.stringify({ ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`);
    let cb = {};
    try {
      cb = JSON.parse(String(coverBtnRaw ?? '{}'));
    } catch {
      cb = {};
    }
    if (!cb.ok) throw new PublishError('找不到封面上传弹窗的「确定」按钮', 'COVER_UPLOAD_FAILED');
    await mouseClickAt(cdp, cb.x, cb.y);
    await sleepFn(1600);
    let coverCount = 0;
    for (let i = 0; i < 12 && coverCount < needImages; i++) {
      coverCount = Number(await cdp.eval(page, `document.querySelectorAll('.article-cover-images img').length`)) || 0;
      if (coverCount >= needImages) break;
      await sleepFn(600);
    }
    if (coverCount < needImages) {
      // 上传弹窗可能还开着：再点一次弹窗里的「确定」（仅鼠标没点上时才会走到这里）
      const still = await cdp.eval(page, `/*TT:coverConfirmStill*/(() => { const btns = [...document.querySelectorAll('button, .byte-btn')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && String(e.innerText || '').trim() === '确定'; }); const b = btns[btns.length - 1]; if (!b) return false; b.click(); return true; })()`);
      if (still === true) await sleepFn(2800);
      coverCount = Number(await cdp.eval(page, `document.querySelectorAll('.article-cover-images img').length`)) || 0;
    }
    evidence.uploadedCovers = coverCount;
    if (coverCount < needImages) throw new PublishError(`封面确认后封面图数量不对（需要 ${needImages} 张，实际 ${coverCount} 张）`, 'COVER_UPLOAD_FAILED');

    // 4) 预览并发布（关闭 AI 助手抽屉，避免挡住确认按钮）
    const openPrev = await cdp.eval(page, `/*TT:openPreview*/(() => { const b = [...document.querySelectorAll('button')].find(e => String(e.innerText || '').trim() === '预览并发布'); if (!b) return false; try { b.scrollIntoView({ block: 'center' }); } catch (e) {} b.click(); return true; })()`);
    if (openPrev !== true) throw new PublishError('找不到「预览并发布」按钮（页面改版）', 'PUBLISH_BUTTON_MISSING');
    const previewReady = await waitEval(cdp, page, `[...document.querySelectorAll('button')].some(e => String(e.innerText || '').trim() === '确认发布')`, Math.ceil(timeouts.preview / timeouts.step), timeouts.step);
    if (!previewReady) {
      const snip = redact(String((await cdp.eval(page, SCRIPTS.bodyText)) ?? '').replace(/\s+/g, ' ')).slice(0, 200);
      throw new PublishError(`点了预览并发布但没出现「确认发布」：页面原文 ${snip || '(读不到)'}`, 'PREVIEW_FAILED');
    }
    evidence.previewOpened = true;
    await closeAiDrawer();
    const confRaw = await cdp.eval(page, `/*TT:confirmBtn*/(() => { const b = [...document.querySelectorAll('button')].find(e => String(e.innerText || '').trim() === '确认发布'); if (!b) return JSON.stringify({ ok: false }); try { b.scrollIntoView({ block: 'center' }); } catch (e) {} const r = b.getBoundingClientRect(); const x = r.left + r.width / 2; const y = r.top + r.height / 2; const top = document.elementFromPoint(x, y); const onBtn = !!(top && (top === b || b.contains(top))); return JSON.stringify({ ok: true, x, y, onBtn }); })()`);
    let conf = {};
    try {
      conf = JSON.parse(String(confRaw ?? '{}'));
    } catch {
      conf = {};
    }
    if (!conf.ok) throw new PublishError('找不到「确认发布」按钮', 'PUBLISH_BUTTON_MISSING');
    if (conf.onBtn) await mouseClickAt(cdp, conf.x, conf.y);
    else await cdp.eval(page, `/*TT:confirmDom*/(() => { const b = [...document.querySelectorAll('button')].find(e => String(e.innerText || '').trim() === '确认发布'); if (b) b.click(); return !!b; })()`);
    // 5) 等跳到文章列表 & 出现新标题；若期间弹「作品同步授权」一律点取消
    let published = false;
    let finalHref = '';
    let listBody = '';
    const deadline = Date.now() + Math.max(6000, Number(timeouts.publish) || 22000);
    while (Date.now() < deadline) {
      await sleepFn(900);
      try {
        const st = JSON.parse(String((await cdp.eval(page, `/*TT:afterPublish*/(() => { const body = String(document.body ? document.body.innerText : ''); const href = String(location.href || ''); const sync = /作品同步授权/.test(body); return JSON.stringify({ href, sync, head: body.slice(0, 4000) }); })()`)) ?? '{}'));
        finalHref = st.href || finalHref;
        if (st.sync) {
          // 不代开多平台同步：点「取消」
          await cdp.eval(page, `/*TT:syncCancel*/(() => { const btns = [...document.querySelectorAll('button')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && String(e.innerText || '').trim() === '取消'; }); const b = btns[btns.length - 1]; if (b) b.click(); return !!b; })()`);
          await sleepFn(800);
        }
        listBody = String(st.head || '');
        if (/\/profile_v4\/graphic\/articles/.test(finalHref) || (listBody.includes(t) && /(审核中|已发布)/.test(listBody) && /共\s*\d+\s*条内容/.test(listBody))) {
          published = true;
          break;
        }
      } catch {
        /* 页面导航中 */
      }
    }
    if (!published) {
      const snip = redact(listBody.replace(/\s+/g, ' ')).slice(0, 200);
      throw new PublishError(`点了确认发布，但没在文章列表确认到新标题（可能被拦截/需要验证/仍在保存）；未重复点击。页面：${snip || '(读不到)'}`, 'PUBLISH_UNCONFIRMED', { href: finalHref });
    }
    evidence.published = true;
    evidence.listUrl = finalHref || 'https://mp.toutiao.com/profile_v4/graphic/articles';
    evidence.checkedAt = new Date().toISOString();
    const statusText = /审核中/.test(listBody) ? '审核中' : /已发布/.test(listBody) ? '已发布' : '已提交';
    return {
      ok: true,
      dry: false,
      connected: true,
      status: 'published',
      url: evidence.listUrl,
      message: `文章已提交（后台文章列表可见：《${t.slice(0, 20)}》${statusText}）`,
      evidence,
    };
  } catch (e) {
    const err = e instanceof PublishError ? e : new PublishError(`文章发布失败：${redact(String(e?.message ?? e))}`, e?.code === 'CHANNEL_DOWN' || e?.code === 'NO_EDGE' || e?.code === 'PORT_BUSY_NOT_EDGE' || e?.code === 'CHANNEL_TIMEOUT' ? 'CHANNEL' : 'PUBLISH_FAILED', { cause: redact(String(e?.message ?? e)).slice(0, 200) });
    err.evidence = { ...evidence, ...(err.evidence || {}) };
    if (deps.shotDir && cdp && page && typeof cdp.shot === 'function' && deps.captureOnError !== false) {
      try {
        await mkdir(deps.shotDir, { recursive: true });
        const name = `fail-art-${Date.now()}.png`;
        await cdp.shot(page, join(deps.shotDir, name));
        err.evidence.shot = 'shots/' + name;
      } catch {
        /* ignore */
      }
    }
    throw err;
  } finally {
    if (owns && cdp && typeof cdp.close === 'function') {
      try {
        await cdp.close();
      } catch {
        /* ignore */
      }
    }
  }
}

// ── 发布额度账本（跨天清零，成功才计数）────────────────────────────────

export const PUBLISH_STATE_FILE = 'publish-state.json';

export async function readPublishState(dataDir, now = new Date()) {
  const today = dayKey(now);
  let st = { day: today, success: { weitoutiao: 0, article: 0 }, attempts: { weitoutiao: 0, article: 0 } };
  try {
    const j = JSON.parse(await readFile(join(String(dataDir ?? ''), PUBLISH_STATE_FILE), 'utf8'));
    if (j && typeof j === 'object') {
      st = {
        day: String(j.day || today),
        success: { weitoutiao: Number(j.success?.weitoutiao) || 0, article: Number(j.success?.article) || 0 },
        attempts: { weitoutiao: Number(j.attempts?.weitoutiao) || 0, article: Number(j.attempts?.article) || 0 },
      };
    }
  } catch {
    /* 首次使用或坏文件：按空账本 */
  }
  if (st.day !== today) {
    st = { day: today, success: { weitoutiao: 0, article: 0 }, attempts: { weitoutiao: 0, article: 0 } };
  }
  return st;
}

export async function recordPublishAttempt(dataDir, { kind = 'weitoutiao', ok = false, at = new Date() } = {}) {
  const st = await readPublishState(dataDir, at);
  if (kind !== 'weitoutiao' && kind !== 'article') throw new Error('未知发布类型：' + kind);
  st.attempts[kind] = (Number(st.attempts[kind]) || 0) + 1;
  if (ok) st.success[kind] = (Number(st.success[kind]) || 0) + 1;
  await mkdir(dataDir, { recursive: true });
  const text = JSON.stringify(st, null, 2);
  JSON.parse(text);
  await writeFile(join(String(dataDir ?? ''), PUBLISH_STATE_FILE), text, 'utf8');
  return st;
}