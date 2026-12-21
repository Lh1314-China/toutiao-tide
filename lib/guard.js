/**
 * 评论守护（默认关）：扫自己最近发布内容的评论区（来源=历史墙里 kind=published 且 ok=true 的条目），
 * 过滤垃圾评论，按 commentMode（off 只扫 / whitelist 只回白名单 / all 回所有非垃圾）与额度
 * 决定拟回复；默认干跑（guardDry=true）只记录拟回复。
 *
 * 真实回复需同时满足：guardDry===false && allowWrites===true && dryRunDefault===false，
 * 且未在评论风控冷却；回复走 api.comment（本轮未接入真实写：会如实抛 UNVERIFIED，不假装成功）。
 * 回复后可选择在评论列表里复核（verifyReplies，默认开）。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey } from './diary.js';
import { readHistory, markHistory } from './history.js';
import { recordInteraction } from './likes.js';
import { appendRunLog, scrubError } from './runlog.js';
import { callModel } from './model.js';
import { redact } from './http.js';

export const GUARD_STATE_FILE = 'guard-state.json';
export const GUARD_LOG_FILE = 'guard-log.jsonl';
export const GUARD_LOG_MAX = 200;
export const GUARD_SEEN_MAX = 300;

const JUNK_AD = ['加微信', '加V', '刷单', '返现', '兼职日结', '点击领取', '优惠券', '代写', '代办', '发票'];
const LOW_VALUE_RE = /^(?:[哈啊哦嗯好的谢谢赞棒支持顶加油继续]{1,12}|[0-9０-９]{1,8}|[!?！？。.,，~～…\s]{1,12})$/;

export const TEMPLATES = [
  '感谢留言～这条角度有意思。',
  '谢谢认真回复，观点记下了。',
  '欢迎交流，你的看法值得再展开说说。',
  '收到，感谢关注。',
];

export function blankGuardState(day) {
  return { day, repliedToday: 0, lastScan: '', lastResult: '还没守护过', answered: {}, seen: [] };
}

export async function readGuardState(dataDir, now = new Date()) {
  const today = dayKey(now);
  let st = blankGuardState(today);
  try {
    const j = JSON.parse(await readFile(join(String(dataDir ?? ''), GUARD_STATE_FILE), 'utf8'));
    if (j && typeof j === 'object') {
      st = {
        day: String(j.day || today),
        repliedToday: Number(j.repliedToday) || 0,
        lastScan: String(j.lastScan ?? ''),
        lastResult: String(j.lastResult ?? '还没守护过'),
        answered: j.answered && typeof j.answered === 'object' && !Array.isArray(j.answered) ? j.answered : {},
        seen: Array.isArray(j.seen) ? j.seen.map(String).slice(-GUARD_SEEN_MAX) : [],
      };
    }
  } catch {
    /* 首次或坏文件 */
  }
  if (st.day !== today) {
    st = { ...blankGuardState(today), answered: st.answered, seen: st.seen };
  }
  return st;
}

export async function saveGuardState(dataDir, state) {
  const dir = String(dataDir ?? '').trim();
  if (!dir) throw new Error('缺 dataDir，无法写守护状态');
  const text = JSON.stringify(state, null, 2);
  JSON.parse(text);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, GUARD_STATE_FILE), text, 'utf8');
  return state;
}

export async function appendGuardLog(dataDir, entry) {
  const dir = String(dataDir ?? '').trim();
  if (!dir) throw new Error('缺 dataDir，无法写守护日志');
  const safe = {};
  for (const [k, v] of Object.entries({ ts: new Date().toISOString(), ...entry })) safe[k] = typeof v === 'string' ? redact(v).slice(0, 400) : v;
  const line = JSON.stringify(safe);
  JSON.parse(line);
  const file = join(dir, GUARD_LOG_FILE);
  let lines = [];
  try {
    const raw = await readFile(file, 'utf8');
    lines = raw.split(/\r?\n/).filter((l) => l.trim());
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  lines.push(line);
  if (lines.length > GUARD_LOG_MAX) lines = lines.slice(-GUARD_LOG_MAX);
  await mkdir(dir, { recursive: true });
  await writeFile(file, lines.join('\n') + '\n', 'utf8');
  return safe;
}

export async function readGuardLog(dataDir, { limit = 20 } = {}) {
  try {
    const raw = await readFile(join(String(dataDir ?? ''), GUARD_LOG_FILE), 'utf8');
    const out = [];
    for (const ln of raw.split(/\r?\n/)) {
      if (!ln.trim()) continue;
      try {
        const o = JSON.parse(ln);
        if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o);
      } catch {
        /* 坏行跳过 */
      }
    }
    return out.slice(-Math.max(1, Number(limit) || 20)).reverse();
  } catch {
    return [];
  }
}

/** 垃圾/低价值评论判断 */
export function isJunkComment(text) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  if (t.length < 2) return true;
  if (JUNK_AD.some((w) => t.toLowerCase().includes(w.toLowerCase()))) return true;
  if (/https?:\/\/|www\./i.test(t) && t.length < 40) return true;
  const compact = t.replace(/\s+/g, '');
  if (/(.)\1{5,}/.test(compact)) return true;
  if (LOW_VALUE_RE.test(compact)) return true;
  return false;
}

function hashStr(s) {
  let h = 2166136261;
  const str = String(s ?? '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** 评论的稳定指纹 id（内容改了就是新评论） */
export function commentIdOf(targetId, comment) {
  return `${String(targetId)}#${Number(comment?.floor) || 0}#${hashStr(String(comment?.text ?? '').slice(0, 40))}`;
}

export function templateReply(comment, salt = 0) {
  const h = parseInt(hashStr(String(comment?.text ?? '') + ':' + salt), 36) || 0;
  return TEMPLATES[Math.abs(h) % TEMPLATES.length];
}

/** 生成回复：模型（modelOn && smartReply）优先，失败/关闭回落模板 */
export async function buildGuardReply({ item, comment, settings, modelOpts = {}, dataDir } = {}) {
  const s = settings || {};
  if (s.modelOn && s.smartReply) {
    try {
      const r = await callModel({
        messages: [
          { role: 'system', content: '你是内容的作者；以你自己的真实感受和口吻，像普通人回评论：40 字内，简单、短、口语，接住对方那句；不主动披露是 AI（有人直接问再如实说）；别用 AI 腔（不要「首先/其次/总之」、总结升华、客套空夸、排比）；不承诺事实、不带广告、只输出回复正文。' },
          { role: 'user', content: `我的内容标题：${item?.title ?? ''}\n读者评论（昵称 ${comment?.author || '匿名'}）：${comment?.text ?? ''}` },
        ],
        settings: s,
        opts: { ...modelOpts, dataDir },
      });
      const text = String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!text) throw new Error('模型回复为空');
      return { text, usedModel: true, provider: r.provider, model: r.model };
    } catch (e) {
      return { text: templateReply(comment), usedModel: false, provider: '', model: '', error: scrubError(e) };
    }
  }
  return { text: templateReply(comment), usedModel: false, provider: '', model: '', error: '' };
}

/**
 * 跑一轮评论守护。
 * @param {object} o
 * @param {object} o.api { comments(url,{limit}), comment(url,{text,replyTo,confirm}), risk? }
 */
export async function runGuard({ api, dataDir, settings, manual = false, now = new Date(), modelOpts = {} } = {}) {
  if (!api) throw new Error('runGuard 缺 api');
  if (!dataDir) throw new Error('runGuard 缺 dataDir');
  const s = settings || {};
  const state = await readGuardState(dataDir, now);
  const errors = [];
  const planned = [];
  const written = [];
  const skipped = [];
  const mode = ['off', 'whitelist', 'all'].includes(s.commentMode) ? s.commentMode : 'off';
  const whitelist = (Array.isArray(s.guardWhitelist) ? s.guardWhitelist : []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);

  const history = await readHistory(dataDir);
  const targets = history
    .filter((e) => e.kind === 'published' && e.ok === true && (e.url || e.id))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, Math.max(1, Number(s.guardScope) || 1));

  if (!targets.length) {
    const res = '没有可守护的已发布内容（只扫本机发布成功的条目；发布成功后才会进入守护范围）';
    const next = { ...state, lastScan: now.toISOString(), lastResult: res };
    await saveGuardState(dataDir, next);
    await appendGuardLog(dataDir, { kind: 'guard', manual: manual === true, scanned: 0, planned: 0, written: 0, errors: [], result: res });
    await appendRunLog(dataDir, { kind: 'guard', manual: manual === true, scanned: 0, planned: 0, written: 0, errors: [], result: res, ok: true });
    return { ok: true, manual: manual === true, targetCount: 0, scanned: 0, planned: [], written: [], skipped: [], errors: [], result: res, lastResult: res, state: next };
  }

  const seen = new Set(state.seen.map(String));
  const answered = { ...state.answered };
  let repliedToday = state.repliedToday;
  let scanned = 0;
  let roundCount = 0;
  const perRound = Number(s.guardPerRound) || 0;
  const dailyCap = Number(s.guardDailyCap) || 0;
  const realWriteReady = s.guardDry === false && s.allowWrites === true && s.dryRunDefault === false;

  for (const target of targets) {
    const url = target.url || String(target.id).replace(/^published:/, '');
    let comments;
    try {
      comments = await api.comments(url, { limit: 50 });
    } catch (e) {
      errors.push(`读评论失败「${target.title || url}」：${scrubError(e)}`);
      continue;
    }
    for (const c of Array.isArray(comments) ? comments : []) {
      scanned++;
      const cid = commentIdOf(target.id, c);
      if (answered[cid]) {
        skipped.push({ cid, why: 'already-answered' });
        continue;
      }
      if (seen.has(cid)) {
        skipped.push({ cid, why: 'seen' });
        continue;
      }
      if (mode === 'off') {
        seen.add(cid);
        skipped.push({ cid, why: 'mode-off' });
        continue;
      }
      if (isJunkComment(c.text)) {
        seen.add(cid);
        skipped.push({ cid, why: 'junk' });
        continue;
      }
      const author = String(c.author ?? '').trim().toLowerCase();
      if (mode === 'whitelist' && !(author && whitelist.includes(author))) {
        seen.add(cid);
        skipped.push({ cid, why: 'not-whitelisted' });
        continue;
      }
      if (perRound > 0 && roundCount >= perRound) {
        skipped.push({ cid, why: 'round-cap' });
        continue;
      }
      if (dailyCap > 0 && repliedToday >= dailyCap) {
        skipped.push({ cid, why: 'daily-cap' });
        continue;
      }

      const built = await buildGuardReply({ item: target, comment: c, settings: s, modelOpts, dataDir });
      if (built.error) errors.push(`模型回复失败，已用模板：${built.error}`);
      const replyText = built.text;

      if (!realWriteReady) {
        roundCount++;
        seen.add(cid);
        answered[cid] = { at: now.toISOString(), ok: false, dry: true, text: replyText, target: target.id };
        planned.push({ cid, target: target.id, author: String(c.author ?? '').slice(0, 40), comment: String(c.text ?? '').slice(0, 120), reply: replyText, usedModel: built.usedModel, dry: true, why: s.guardDry !== false ? 'guardDry' : '总开关/干跑未放行' });
        continue;
      }

      // 真实回复：需要未冷却
      try {
        if (api.risk && typeof api.risk.assertWritable === 'function') await api.risk.assertWritable();
      } catch (e) {
        skipped.push({ cid, why: 'risk-cooldown' });
        errors.push('评论风控冷却中，跳过本轮回复：' + scrubError(e));
        break;
      }
      try {
        const r = await api.comment(url, { text: replyText, replyTo: cid, confirm: true });
        roundCount++;
        repliedToday++;
        seen.add(cid);
        let verified = false;
        if (s.verifyReplies !== false) {
          try {
            const after = await api.comments(url, { limit: 50 });
            const key = replyText.slice(0, Math.min(16, replyText.length));
            verified = (Array.isArray(after) ? after : []).some((x) => String(x?.text ?? '').includes(key));
          } catch {
            verified = false;
          }
        }
        answered[cid] = { at: now.toISOString(), ok: true, dry: false, text: replyText, replyId: String(r?.id ?? ''), verified, target: target.id };
        written.push({ cid, target: target.id, text: replyText, verified, usedModel: built.usedModel });
        try {
          await recordInteraction(dataDir, { kind: 'comment', id: cid, at: now, note: replyText.slice(0, 60) });
          await markHistory(dataDir, target.id, { commented: true });
        } catch (e) {
          errors.push('记录互动账本失败：' + scrubError(e));
        }
      } catch (e) {
        seen.add(cid);
        answered[cid] = { at: now.toISOString(), ok: false, dry: false, text: replyText, error: scrubError(e), target: target.id };
        if (api.risk && typeof api.risk.observeError === 'function') await api.risk.observeError(e, 'guard.comment');
        errors.push('评论回复失败：' + scrubError(e));
      }
    }
  }

  const res = `第 ${state.repliedToday + written.length} 条回复累计｜本轮${manual ? '手动' : '自动'}守护：扫了 ${scanned} 条评论，拟回 ${planned.length} 条，已回 ${written.length} 条，跳过 ${skipped.length} 条${errors.length ? `，错误 ${errors.length} 条` : ''}`;
  const nextState = {
    ...state,
    repliedToday,
    lastScan: now.toISOString(),
    lastResult: res,
    answered: Object.fromEntries(Object.entries(answered).slice(-200)),
    seen: [...seen].slice(-GUARD_SEEN_MAX),
  };
  await saveGuardState(dataDir, nextState);
  await appendGuardLog(dataDir, { kind: 'guard', manual: manual === true, scanned, planned: planned.length, written: written.length, skipped: skipped.length, errors: errors.slice(0, 8), result: res });
  try {
    await appendRunLog(dataDir, {
      kind: 'guard',
      manual: manual === true,
      scanned,
      planned: planned.length,
      written: written.length,
      skipped: skipped.length,
      errors,
      result: res,
      ok: errors.length === 0,
    });
  } catch (e) {
    errors.push('写运行日志失败：' + scrubError(e));
  }
  return { ok: errors.length === 0, manual: manual === true, targetCount: targets.length, scanned, planned, written, skipped, errors, result: res, lastResult: res, state: nextState };
}