/**
 * 互动账本 likes.json：点赞 / 收藏 / 评论的每日计数、去重与撤销。
 * 跨天自动清零（按 day 标记）；记录只存目标 id 与时间，不存 cookie。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey } from './diary.js';

export const LIKES_FILE = 'likes.json';

function blank(day) {
  return { version: 1, day, counts: { like: 0, fav: 0, comment: 0 }, totals: { like: 0, fav: 0, comment: 0 }, like: {}, fav: {}, comment: {} };
}

export async function readLikes(dataDir) {
  try {
    const j = JSON.parse(await readFile(join(String(dataDir ?? ''), LIKES_FILE), 'utf8'));
    if (!j || typeof j !== 'object') return blank(dayKey(new Date()));
    const base = blank(String(j.day || dayKey(new Date())));
    return {
      version: 1,
      day: base.day,
      counts: { like: Number(j.counts?.like) || 0, fav: Number(j.counts?.fav) || 0, comment: Number(j.counts?.comment) || 0 },
      totals: { like: Number(j.totals?.like) || 0, fav: Number(j.totals?.fav) || 0, comment: Number(j.totals?.comment) || 0 },
      like: j.like && typeof j.like === 'object' ? j.like : {},
      fav: j.fav && typeof j.fav === 'object' ? j.fav : {},
      comment: j.comment && typeof j.comment === 'object' ? j.comment : {},
    };
  } catch (e) {
    if (e && e.code === 'ENOENT') return blank(dayKey(new Date()));
    return blank(dayKey(new Date()));
  }
}

function rollover(st, now) {
  const today = dayKey(now);
  if (st.day !== today) {
    st.day = today;
    st.counts = { like: 0, fav: 0, comment: 0 };
  }
  return st;
}

export async function interactionState(dataDir, now = new Date()) {
  const loaded = await readLikes(dataDir);
  const today = dayKey(now);
  const rolled = loaded.day !== today;
  const st = rollover(loaded, now);
  if (rolled) await saveLikes(dataDir, st);
  return st;
}

export async function todayCount(dataDir, kind, now = new Date()) {
  const st = await interactionState(dataDir, now);
  return Number(st.counts?.[kind]) || 0;
}

export function hasInteraction(st, kind, id) {
  return Boolean(st && st[kind] && st[kind][String(id)]);
}

async function saveLikes(dataDir, st) {
  await mkdir(dataDir, { recursive: true });
  const text = JSON.stringify(st, null, 2);
  JSON.parse(text);
  await writeFile(join(dataDir, LIKES_FILE), text, 'utf8');
  return st;
}

/** 记一次互动（同目标重复记不增加计数，返回 {duplicate:true}） */
export async function recordInteraction(dataDir, { kind, id, at = new Date(), note = '' } = {}) {
  if (!['like', 'fav', 'comment'].includes(kind)) throw new Error('未知互动类型：' + kind);
  const key = String(id ?? '').trim();
  if (!key) throw new Error('缺目标 id');
  const st = rollover(await readLikes(dataDir), at);
  if (st[kind][key]) return { duplicate: true, state: st };
  st[kind][key] = { at: new Date(at).toISOString(), note: String(note ?? '').slice(0, 100) };
  st.counts[kind] = (Number(st.counts[kind]) || 0) + 1;
  st.totals[kind] = (Number(st.totals[kind]) || 0) + 1;
  await saveLikes(dataDir, st);
  return { duplicate: false, state: st };
}

/** 撤销（取消赞/取消收藏）：删记录、当日与总计数各减 1（不低于 0） */
export async function undoInteraction(dataDir, { kind, id, at = new Date() } = {}) {
  if (kind !== 'like' && kind !== 'fav') throw new Error('只有 like / fav 可撤销');
  const key = String(id ?? '').trim();
  const st = rollover(await readLikes(dataDir), at);
  if (!st[kind][key]) return { removed: false, state: st };
  delete st[kind][key];
  st.counts[kind] = Math.max(0, (Number(st.counts[kind]) || 0) - 1);
  st.totals[kind] = Math.max(0, (Number(st.totals[kind]) || 0) - 1);
  await saveLikes(dataDir, st);
  return { removed: true, state: st };
}

/** 手动赞/藏前的预检：重复与每日额度 */
export function likeFavPrecheck(st, settings, kind, id, undo = false) {
  if (undo) return { ok: true };
  if (hasInteraction(st, kind, id)) return { ok: false, reason: 'duplicate', message: `已${kind === 'like' ? '赞' : '收藏'}过 ${id}，不重复操作` };
  const cap = kind === 'like' ? Number(settings?.likePerDay) || 0 : Number(settings?.favPerDay) || 0;
  if (cap > 0 && (Number(st?.counts?.[kind]) || 0) >= cap) {
    return { ok: false, reason: 'quota', message: `今日${kind === 'like' ? '点赞' : '收藏'}已达上限 ${cap}` };
  }
  return { ok: true };
}