/**
 * 记忆层：memory.jsonl 一行一条（≤500 条，按 id 去重）。
 * 只记「收录/发布/互动过什么」，不做摘要；摘要交给上游模型或人工。
 * 读坏行跳过但记数，不静默吞整份文件。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey } from './diary.js';

export const MEMORY_FILE = 'memory.jsonl';
export const MEMORY_MAX = 500;

export async function readMemory(dataDir, limit = 50) {
  try {
    const raw = await readFile(join(String(dataDir ?? ''), MEMORY_FILE), 'utf8');
    const lines = raw.split('\n').filter((l) => l.trim());
    const tail = limit > 0 ? lines.slice(-limit) : lines;
    const out = [];
    for (const l of tail) {
      try {
        const o = JSON.parse(l);
        if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o);
        else out.push({ _badLine: l.slice(0, 120) });
      } catch {
        out.push({ _badLine: l.slice(0, 120) });
      }
    }
    return out;
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** 追加一条记忆；按 id 去重（已存在就跳过，返回 {added:false}）；超过 500 条保留最近 500 */
export async function addMemory(dataDir, entry) {
  const dir = String(dataDir ?? '').trim();
  if (!dir) throw new Error('缺 dataDir，无法写记忆');
  const id = String(entry?.id ?? '').trim();
  if (!id) throw new Error('记忆条目缺 id');
  const all = (await readMemory(dir, 0)).filter((x) => !x._badLine);
  if (all.some((x) => String(x.id) === id)) return { added: false, total: all.length };
  const item = { ...entry, id, at: String(entry.at || new Date().toISOString()), day: String(entry.day || dayKey(new Date(entry.at || Date.now()))) };
  all.push(item);
  const trimmed = all.length > MEMORY_MAX ? all.slice(-MEMORY_MAX) : all;
  const text = trimmed.map((x) => JSON.stringify(x)).join('\n') + '\n';
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, MEMORY_FILE), text, 'utf8');
  return { added: true, total: trimmed.length };
}

export async function knownIds(dataDir, field = 'id') {
  const list = await readMemory(dataDir, 0);
  const set = new Set();
  for (const x of list) {
    if (x && x._badLine) continue;
    if (x && x[field]) set.add(String(x[field]));
  }
  return set;
}

export async function memoryStats(dataDir, now = new Date()) {
  const list = (await readMemory(dataDir, 0)).filter((x) => !x._badLine);
  const today = dayKey(now);
  const todayCount = list.filter((x) => String(x?.day || dayKey(x?.at || '')) === today).length;
  return { total: list.length, today: todayCount, max: MEMORY_MAX };
}