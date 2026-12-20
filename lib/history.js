/**
 * 历史墙：history.json（≤500 条），记录看过的热榜/搜索/详情，以及发布与互动结果。
 * 条目字段：id, kind(hot|search|article|item|published|comment), title, excerpt, author,
 *          url, at, day, source, rank, keyword, liked, faved, commented, read, ok, note
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey } from './diary.js';
import { redact } from './http.js';

export const HISTORY_FILE = 'history.json';
export const HISTORY_MAX = 500;

function str(v, max = 400) {
  return redact(String(v ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);
}

export function normalizeEntry(s = {}) {
  const at = String(s.at || new Date().toISOString());
  const id = String(s.id || s.url || '').trim();
  return {
    id,
    kind: ['hot', 'search', 'article', 'item', 'published', 'comment'].includes(s.kind) ? s.kind : 'item',
    title: str(s.title, 200),
    excerpt: str(s.excerpt, 400),
    author: str(s.author, 80),
    url: str(s.url, 400),
    at,
    day: String(s.day || dayKey(at) || ''),
    source: str(s.source, 40),
    rank: Number.isFinite(Number(s.rank)) ? Number(s.rank) : 0,
    keyword: str(s.keyword, 60),
    liked: s.liked === true,
    faved: s.faved === true,
    commented: s.commented === true,
    read: s.read === true,
    ok: s.ok === undefined ? undefined : s.ok === true,
    note: str(s.note, 200),
  };
}

export async function readHistory(dataDir) {
  const dir = String(dataDir ?? '').trim();
  if (!dir) return [];
  try {
    const raw = await readFile(join(dir, HISTORY_FILE), 'utf8');
    const j = JSON.parse(raw);
    const arr = Array.isArray(j) ? j : Array.isArray(j?.entries) ? j.entries : [];
    return arr.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    // 坏文件不崩面板：如实抛给调用方决定（面板会展示错误），这里按空返回并标坏
    return [];
  }
}

async function writeHistory(dataDir, entries) {
  const dir = String(dataDir ?? '').trim();
  if (!dir) throw new Error('缺 dataDir，无法写历史');
  const trimmed = entries.slice(-HISTORY_MAX);
  const text = JSON.stringify({ version: 1, entries: trimmed }, null, 2);
  JSON.parse(text);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, HISTORY_FILE), text, 'utf8');
  return trimmed;
}

/** 合并条目：同 id 已存在则更新（保留 liked/faved/commented/read 等标记，除非新条目明确携带） */
export async function mergeIntoHistory(dataDir, items = []) {
  const list = await readHistory(dataDir);
  const byId = new Map(list.map((e) => [String(e.id), e]));
  let added = 0;
  let updated = 0;
  for (const raw of Array.isArray(items) ? items : []) {
    const e = normalizeEntry(raw);
    if (!e.id) continue;
    const old = byId.get(e.id);
    if (old) {
      const merged = { ...old, ...e };
      // 只带标记/片段的更新（title/excerpt/url/author/keyword/note 为空）不要抹掉旧值
      for (const k of ['title', 'excerpt', 'url', 'author', 'keyword', 'note']) {
        if ((e[k] === '' || e[k] === undefined) && old[k]) merged[k] = old[k];
      }
      if (!e.rank && old.rank) merged.rank = old.rank;
      if (!e.source && old.source) merged.source = old.source;
      // 新条目没有显式携带的三态标记保留旧值
      for (const k of ['liked', 'faved', 'commented', 'read']) {
        if (!(k in raw)) merged[k] = old[k] === true;
      }
      if (!('ok' in raw) && old.ok !== undefined) merged.ok = old.ok;
      if (!raw.at && old.at) merged.at = old.at;
      if (!raw.day && old.day) merged.day = old.day;
      byId.set(e.id, merged);
      updated++;
    } else {
      byId.set(e.id, e);
      added++;
    }
  }
  const out = [...byId.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  await writeHistory(dataDir, out);
  return { added, updated, total: Math.min(out.length, HISTORY_MAX) };
}

/** 给已有条目打标（已读/已赞/已评/已收藏）；不存在则返回 null 不创建 */
export async function markHistory(dataDir, id, patch = {}) {
  const key = String(id ?? '').trim();
  if (!key) return null;
  const list = await readHistory(dataDir);
  const idx = list.findIndex((e) => String(e.id) === key);
  if (idx < 0) return null;
  const next = { ...list[idx] };
  for (const k of ['liked', 'faved', 'commented', 'read']) {
    if (k in patch) next[k] = patch[k] === true;
  }
  if ('note' in patch) next.note = str(patch.note, 200);
  if ('ok' in patch) next.ok = patch.ok === true;
  list[idx] = next;
  await writeHistory(dataDir, list);
  return next;
}

export function matchKeywords(entry, keywords = []) {
  const list = (Array.isArray(keywords) ? keywords : []).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  if (!list.length) return true;
  const hay = `${entry?.title ?? ''} ${entry?.excerpt ?? ''} ${entry?.keyword ?? ''}`.toLowerCase();
  return list.some((k) => hay.includes(k));
}

/** 把历史条目规整成面板卡片墙需要的视图（最近 7 天柱、关键词计数、分组、筛选） */
export function buildHistoryView(entries = [], { now = new Date(), keyword = '', kind = '' } = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && typeof e === 'object')
    .slice()
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const today = dayKey(now);

  // 最近 7 天（含今天）
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = dayKey(d);
    days.push({ day: key, label: key.slice(5), count: 0 });
  }
  const dayMap = new Map(days.map((d) => [d.day, d]));

  const kwCount = new Map();
  const counts = { liked: 0, commented: 0, faved: 0, read: 0, published: 0 };
  for (const e of list) {
    if (dayMap.has(e.day)) dayMap.get(e.day).count++;
    if (e.keyword) {
      for (const k of String(e.keyword).split(/[,，\s]+/).filter(Boolean)) kwCount.set(k, (kwCount.get(k) || 0) + 1);
    }
    if (e.liked) counts.liked++;
    if (e.commented) counts.commented++;
    if (e.faved) counts.faved++;
    if (e.read) counts.read++;
    if (e.kind === 'published') counts.published++;
  }
  const keywords = [...kwCount.entries()]
    .map(([word, count]) => ({ word, count }))
    .sort((b, a) => a.count - b.count) // 稳定排序：同分保持首次出现顺序（V8 稳定排序）
    .slice(0, 12);

  const kw = String(keyword ?? '').trim().toLowerCase();
  const kd = String(kind ?? '').trim();
  const filtered = list.filter((e) => {
    if (kd && e.kind !== kd) return false;
    if (!kw) return true;
    return `${e.title} ${e.excerpt} ${e.keyword} ${e.author}`.toLowerCase().includes(kw);
  });

  const groupsMap = new Map();
  for (const e of filtered) {
    const d = e.day || dayKey(e.at);
    if (!groupsMap.has(d)) groupsMap.set(d, []);
    groupsMap.get(d).push(e);
  }
  const groups = [...groupsMap.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([day, items]) => ({ day, items }));

  return {
    total: list.length,
    today: list.filter((e) => e.day === today).length,
    filtered: filtered.length,
    days,
    keywords,
    counts,
    groups,
    todayDay: today,
  };
}

/** 经验值/等级：历史条目与互动累计（贴合面板 XP 条） */
export function computeXp(entries = [], interactions = null) {
  const list = Array.isArray(entries) ? entries : [];
  let xp = 0;
  for (const e of list) {
    xp += 5;
    if (e.kind === 'published') xp += 20;
    if (e.kind === 'published' && e.ok === false) xp -= 20; // 失败不增经验
    if (e.liked) xp += 2;
    if (e.faved) xp += 2;
    if (e.commented) xp += 4;
  }
  const c = interactions && typeof interactions === 'object' ? interactions : {};
  xp += (Number(c.like) || 0) * 2 + (Number(c.fav) || 0) * 2 + (Number(c.comment) || 0) * 4;
  xp = Math.max(0, Math.floor(xp));
  const level = 1 + Math.floor(xp / 200);
  return { xp, level, next: level * 200, into: xp - (level - 1) * 200 };
}