/**
 * 日记与月度归档：
 *   out/<YYYY-MM-DD>.md     当日日记（模板或模型生成）
 *   digest/<YYYY-MM>.md     月报归档（同日幂等替换）
 *   say.json                一句话（首页/鱼记得位置）
 * 全部纯文本 Markdown，UTF-8。
 * ============================================================================
 */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** 本地日期键 YYYY-MM-DD（用本地时区，不用 UTC 免得跨天错位） */
export function dayKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

export function monthKey(date = new Date()) {
  return dayKey(date).slice(0, 7);
}

function dayMarker(day) {
  return {
    start: `<!-- day:${day} start -->`,
    end: `<!-- day:${day} end -->`,
  };
}

/** 把一段内容放进月归档：同一天再次写入时幂等替换该日段落 */
export function upsertArchiveSection(existing, day, sectionBody) {
  const { start, end } = dayMarker(day);
  const block = `${start}\n${sectionBody.trim()}\n${end}`;
  const text = String(existing ?? '');
  const re = new RegExp(`${start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  if (re.test(text)) return text.replace(re, block);
  const sep = text.trim() ? '\n\n' : '';
  return `${text.trimEnd()}${sep}${block}\n`;
}

/** 写当日日记并同步写入月归档 */
export async function writeDiary(dataDir, date, content) {
  const d = date instanceof Date ? date : new Date(date);
  const day = dayKey(d);
  if (!day) throw new Error('无效日期');
  const month = day.slice(0, 7);
  const outDir = join(dataDir, 'out');
  const digestDir = join(dataDir, 'digest');
  await mkdir(outDir, { recursive: true });
  await mkdir(digestDir, { recursive: true });

  const body = `# ${day} 头条潮日记\n\n${String(content ?? '').trim()}\n`;
  await writeFile(join(outDir, `${day}.md`), body, 'utf8');

  const archivePath = join(digestDir, `${month}.md`);
  let existing = '';
  try {
    existing = await readFile(archivePath, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const header = existing.trim() ? existing : `# ${month} 头条潮月报\n`;
  const next = upsertArchiveSection(header, day, `## ${day}\n\n${String(content ?? '').trim()}`);
  await writeFile(archivePath, next, 'utf8');
  return { day, month, path: join(outDir, `${day}.md`), archivePath };
}

export async function readDiary(dataDir, date = new Date()) {
  const day = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : dayKey(date);
  if (!day) return '';
  try {
    return await readFile(join(dataDir, 'out', `${day}.md`), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw e;
  }
}

export async function listDiaryDays(dataDir, limit = 30) {
  try {
    const names = await readdir(join(dataDir, 'out'));
    return names
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
      .map((n) => n.slice(0, 10))
      .sort()
      .reverse()
      .slice(0, Math.max(1, Number(limit) || 30));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

export async function listArchiveMonths(dataDir) {
  try {
    const names = await readdir(join(dataDir, 'digest'));
    return names
      .filter((n) => /^\d{4}-\d{2}\.md$/.test(n))
      .map((n) => n.slice(0, 7))
      .sort()
      .reverse();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

export async function readArchive(dataDir, month) {
  const m = String(month ?? '').trim();
  if (!/^\d{4}-\d{2}$/.test(m)) throw new Error('月份格式应为 YYYY-MM');
  try {
    return await readFile(join(dataDir, 'digest', `${m}.md`), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw e;
  }
}

export async function latestArchiveMonth(dataDir) {
  const list = await listArchiveMonths(dataDir);
  return list[0] ?? '';
}

/** 模板日记（模型关或失败时的回退） */
export function buildDiaryTemplate({ date = new Date(), patrol = null, hot = [], picked = [], interactions = null } = {}) {
  const day = dayKey(date);
  const lines = [];
  lines.push(`日期：${day}`);
  if (patrol && patrol.lastResult) lines.push(`巡检：${patrol.lastResult}`);
  if (Array.isArray(hot) && hot.length) {
    lines.push('');
    lines.push('## 今日热榜印象');
    for (const h of hot.slice(0, 5)) lines.push(`- ${h.rank ? '#' + h.rank + ' ' : ''}${h.title || h.word || ''}`);
  }
  if (Array.isArray(picked) && picked.length) {
    lines.push('');
    lines.push('## 收录');
    for (const p of picked.slice(0, 10)) {
      lines.push(`- [${p.kind || '内容'}] ${p.title || p.id}${p.note ? ' —— ' + p.note : ''}`);
    }
  }
  if (interactions && typeof interactions === 'object') {
    lines.push('');
    lines.push(`互动：赞 ${interactions.like || 0} · 藏 ${interactions.fav || 0} · 评 ${interactions.comment || 0}`);
  }
  if (lines.length === 1) lines.push('今天没有新的收录，热榜照常翻了一遍。');
  return lines.join('\n');
}

const SAY_FILE = 'say.json';

export async function readSay(dataDir) {
  try {
    const j = JSON.parse(await readFile(join(dataDir, SAY_FILE), 'utf8'));
    return { text: String(j?.text ?? ''), at: String(j?.at ?? '') };
  } catch (e) {
    if (e.code === 'ENOENT') return { text: '', at: '' };
    return { text: '', at: '' };
  }
}

export async function writeSay(dataDir, text, at = new Date()) {
  const obj = { text: String(text ?? '').slice(0, 200), at: new Date(at).toISOString() };
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, SAY_FILE), JSON.stringify(obj, null, 2), 'utf8');
  return obj;
}