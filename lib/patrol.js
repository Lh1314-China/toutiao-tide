/**
 * 自动巡检：热榜 + 关键词搜索 → 去重 → 智能/启发式挑选 → 写历史墙/记忆 + 模板或模型日记 + 可选模型价值注记
 * + 可选自动赞/藏（默认关；自动任务只有 allowWrites===true && dryRunDefault===false 才真写，否则只记拟执行）。
 * 模型可选（默认关）；模型失败不影响主流程（记错误、回落启发式/模板）。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey, writeDiary, buildDiaryTemplate, writeSay } from './diary.js';
import { mergeIntoHistory, readHistory } from './history.js';
import { addMemory, knownIds } from './memory.js';
import { appendRunLog, scrubError } from './runlog.js';
import { callModel } from './model.js';
import { interactionState, hasInteraction, recordInteraction } from './likes.js';

export const PATROL_STATE_FILE = 'patrol-state.json';

export function blankPatrolState(day) {
  return { day, runsToday: 0, pickedToday: 0, lastRun: '', lastResult: '还没巡检过', lastErrors: [] };
}

export async function readPatrolState(dataDir, now = new Date()) {
  const today = dayKey(now);
  let st = blankPatrolState(today);
  try {
    const j = JSON.parse(await readFile(join(String(dataDir ?? ''), PATROL_STATE_FILE), 'utf8'));
    if (j && typeof j === 'object') {
      st = {
        day: String(j.day || today),
        runsToday: Number(j.runsToday) || 0,
        pickedToday: Number(j.pickedToday) || 0,
        lastRun: String(j.lastRun ?? ''),
        lastResult: String(j.lastResult ?? '还没巡检过'),
        lastErrors: Array.isArray(j.lastErrors) ? j.lastErrors.map(String).slice(0, 10) : [],
      };
    }
  } catch {
    /* 首次或坏文件 */
  }
  if (st.day !== today) st = blankPatrolState(today);
  return st;
}

export async function savePatrolState(dataDir, state) {
  const dir = String(dataDir ?? '').trim();
  if (!dir) throw new Error('缺 dataDir，无法写巡检状态');
  const text = JSON.stringify(state, null, 2);
  JSON.parse(text);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, PATROL_STATE_FILE), text, 'utf8');
  return state;
}

const AD_WORDS = ['抽奖', '广告', '带货', '优惠券', '加微信', '加V', '引流', '刷单', '返现', '兼职日结', '点击领取'];

/** 自动赞/藏规则：strict / standard / loose + 偏好词 extra（命中即愿意赞，仍排除广告词） */
export function judgeLike(entry, rule = 'standard', extra = '') {
  const title = String(entry?.title ?? '').trim();
  const excerpt = String(entry?.excerpt ?? '').trim();
  const text = `${title} ${excerpt}`.trim();
  if (!title) return false;
  const hitAd = AD_WORDS.some((w) => text.includes(w));
  const extraWords = String(extra ?? '').split(/[,，\s]+/).filter(Boolean);
  if (!hitAd && extraWords.some((w) => text.includes(w))) return true;
  if (hitAd) return false;
  if (rule === 'loose') return text.length >= 1;
  if (text.length < 6) return false;
  if (/[？?！!]{3,}/.test(title)) return false;
  if (rule === 'strict') return text.length >= 24 && title.length >= 8;
  return text.length >= 12 && title.length >= 6;
}

/** 启发式挑选：热榜靠前/关键词命中/有摘要加权；已收录的剔掉；同分按热榜名次 */
export function heuristicPick(pool, settings = {}, { seen = new Set(), limit = 3 } = {}) {
  const kws = (Array.isArray(settings.keywords) ? settings.keywords : []).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  const scored = [];
  const used = new Set(seen);
  for (const e of Array.isArray(pool) ? pool : []) {
    if (!e || !e.id || used.has(e.id)) continue;
    const title = String(e.title ?? '');
    if (!title) continue;
    const text = `${title} ${e.excerpt ?? ''}`.toLowerCase();
    let score = 0;
    if (e.kind === 'hot') {
      const r = Number(e.rank) || 99;
      score += r <= 3 ? 8 : r <= 10 ? 5 : r <= 20 ? 3 : 1;
    }
    if (e.kind === 'search') score += 4;
    if (kws.some((k) => text.includes(k))) score += 6;
    if (String(e.excerpt ?? '').trim().length >= 30) score += 1;
    if (title.length >= 10) score += 1;
    scored.push({ e, score, rank: Number(e.rank) || 999 });
  }
  scored.sort((a, b) => b.score - a.score || a.rank - b.rank || String(a.e.title).localeCompare(String(b.e.title)));
  const picked = [];
  for (const s of scored) {
    if (picked.length >= Math.max(0, Number(limit) || 0)) break;
    if (used.has(s.e.id)) continue;
    used.add(s.e.id);
    picked.push(s.e);
  }
  return picked;
}

function parseModelPick(text, pool, limit) {
  const raw = String(text ?? '');
  const m = raw.match(/\[[\s\S]*\]/);
  if (!m) return null;
  let arr;
  try {
    arr = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (!Array.isArray(arr)) return null;
  const out = [];
  const used = new Set();
  for (const x of arr) {
    let item = null;
    if (typeof x === 'number' || typeof x === 'string') {
      const idx = Number(x);
      if (Number.isInteger(idx) && idx >= 0 && idx < pool.length) item = pool[idx];
      else item = pool.find((e) => String(e.id) === String(x));
    } else if (x && typeof x === 'object') {
      const idx = Number(x.index ?? x.rank);
      if (Number.isInteger(idx) && idx >= 0 && idx < pool.length) item = pool[idx];
      else item = pool.find((e) => String(e.id) === String(x.id));
    }
    if (!item || used.has(item.id)) continue;
    used.add(item.id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out.length ? out : null;
}

/**
 * 跑一轮巡检。
 * @param {object} o
 * @param {object} o.api       ToutiaoApi 实例（或测试假对象：{ hot, search, like, fav, risk }）
 * @param {string} o.dataDir
 * @param {object} o.settings  当前设置
 * @param {boolean} [o.manual] 面板/工具手动触发的
 * @param {Date} [o.now]
 * @param {object} [o.modelOpts] 传给 callModel 的 opts（dataDir/env/profile/fetchImpl）
 */
export async function runPatrol({ api, dataDir, settings, manual = false, now = new Date(), modelOpts = {} } = {}) {
  if (!api) throw new Error('runPatrol 缺 api');
  if (!dataDir) throw new Error('runPatrol 缺 dataDir');
  const s = settings || {};
  const state = await readPatrolState(dataDir, now);
  const errors = [];
  const pool = [];

  // 1) 热榜
  try {
    const hot = await api.hot({ limit: 50 });
    for (const it of Array.isArray(hot) ? hot : []) {
      pool.push({
        id: 'hot:' + String(it.clusterId || it.title),
        kind: 'hot',
        title: it.title,
        excerpt: '',
        author: '',
        url: it.url || '',
        rank: it.rank || 0,
        source: 'hot',
        note: `热榜第 ${it.rank} 位`,
      });
    }
  } catch (e) {
    errors.push('热榜：' + scrubError(e));
  }

  // 2) 关键词搜索（未验证接口：失败如实记录，不冒充有结果）
  const keywords = (Array.isArray(s.keywords) ? s.keywords : []).slice(0, 5);
  for (const kw of keywords) {
    try {
      const list = await api.search(kw, { limit: 10 });
      for (const it of Array.isArray(list) ? list : []) {
        pool.push({
          id: 'search:' + String(it.id || it.url || it.title),
          kind: 'search',
          title: it.title,
          excerpt: it.excerpt || '',
          author: it.author || '',
          url: it.url || '',
          keyword: kw,
          source: 'search',
          note: `搜索「${kw}」`,
        });
      }
    } catch (e) {
      errors.push(`搜索「${kw}」：` + scrubError(e));
    }
  }

  // 3) 去重（历史墙 + 记忆）
  const history = await readHistory(dataDir);
  const seen = new Set(history.map((e) => String(e.id)).filter(Boolean));
  for (const id of await knownIds(dataDir)) seen.add(String(id));
  const fresh = [];
  const localSeen = new Set();
  for (const e of pool) {
    if (!e.id || seen.has(e.id) || localSeen.has(e.id)) continue;
    localSeen.add(e.id);
    fresh.push(e);
  }
  const skipped = pool.length - fresh.length;

  // 4) 额度
  const remainToday = Number(s.pickPerDay) > 0 ? Math.max(0, Number(s.pickPerDay) - state.pickedToday) : Infinity;
  const limit = Math.max(0, Math.min(Number(s.pickPerRound) || 0, remainToday));
  let picked = [];
  let modelUsed = null;
  let modelError = '';
  if (fresh.length && limit > 0) {
    if (s.modelOn && s.smartPick) {
      try {
        const candidates = fresh.slice(0, 15);
        const lines = candidates.map((e, i) => `${i}. [${e.kind}] ${e.title}${e.excerpt ? ' —— ' + e.excerpt.slice(0, 60) : ''}`);
        const r = await callModel({
          messages: [
            { role: 'system', content: '你是内容挑选助手。只输出 JSON 数组，如 [0,3,5]，表示最值得收录的条目下标；不要解释。' },
            { role: 'user', content: `偏好：${s.modelTaste || '信息量高、有观点、非广告'}\n请从下面 ${candidates.length} 条里挑最多 ${limit} 条：\n${lines.join('\n')}` },
          ],
          settings: s,
          opts: { ...modelOpts, dataDir },
        });
        const mp = parseModelPick(r.text, candidates, limit);
        if (mp) {
          picked = mp;
          modelUsed = { provider: r.provider, model: r.model, task: 'pick' };
        } else {
          modelError = '模型挑选输出无法解析为下标数组，已回落启发式';
          errors.push(modelError);
        }
      } catch (e) {
        modelError = '模型挑选失败，已回落启发式：' + scrubError(e);
        errors.push(modelError);
      }
    }
    if (!picked.length) picked = heuristicPick(candidatesOrFresh(fresh, s), s, { seen: new Set(), limit });
  }

  // 5) 可选：模型价值注记（一次调用给所有已选条目）
  const notes = new Map();
  if (picked.length && s.modelOn && s.valueNote) {
    try {
      const lines = picked.map((e, i) => `${i}. ${e.title}${e.excerpt ? ' —— ' + e.excerpt.slice(0, 70) : ''}`);
      const r = await callModel({
        messages: [
          { role: 'system', content: '用一句不超过 30 字的话说明每条内容为什么值得看。只输出 JSON 数组 [{"i":0,"note":"…"}]，不要解释。' },
          { role: 'user', content: lines.join('\n') },
        ],
        settings: s,
        opts: { ...modelOpts, dataDir },
      });
      const m = r.text.match(/\[[\s\S]*\]/);
      if (m) {
        const arr = JSON.parse(m[0]);
        if (Array.isArray(arr)) {
          for (const x of arr) {
            const i = Number(x?.i);
            if (Number.isInteger(i) && picked[i] && x.note) notes.set(picked[i].id, String(x.note).slice(0, 60));
          }
          modelUsed = modelUsed || { provider: r.provider, model: r.model, task: 'note' };
        }
      }
    } catch (e) {
      errors.push('模型价值注记失败：' + scrubError(e));
    }
  }

  // 6) 写入历史墙 + 记忆
  const at = now.toISOString();
  const day = dayKey(now);
  if (picked.length) {
    try {
      await mergeIntoHistory(
        dataDir,
        picked.map((e) => ({
          id: e.id,
          kind: e.kind === 'search' ? 'search' : 'hot',
          title: e.title,
          excerpt: e.excerpt || '',
          author: e.author || '',
          url: e.url || '',
          at,
          day,
          source: 'patrol',
          rank: e.rank || 0,
          keyword: e.keyword || '',
          note: notes.get(e.id) || e.note || '',
        })),
      );
    } catch (e) {
      errors.push('写历史墙失败：' + scrubError(e));
    }
    if (s.rememberTo !== 'none') {
      for (const e of picked) {
        try {
          await addMemory(dataDir, {
            id: e.id,
            kind: e.kind,
            title: e.title,
            url: e.url || '',
            rank: e.rank || 0,
            keyword: e.keyword || '',
            note: notes.get(e.id) || e.note || '',
            at,
            day,
          });
        } catch (err) {
          errors.push('写记忆失败：' + scrubError(err));
          break;
        }
      }
    }
  }

  // 7) 自动赞 / 藏（默认关；真实写需 allowWrites + dryRunDefault=false；真写走 api.like/fav，未实现会如实失败）
  const likes = { planned: [], written: [], skipped: [], errors: [] };
  const favs = { planned: [], written: [], skipped: [], errors: [] };
  const autoWriteReady = s.allowWrites === true && s.dryRunDefault === false;
  const canWriteNow = async () => {
    if (!autoWriteReady) return { ok: false, why: '干跑/总开关未开（allowWrites=true 且 dryRunDefault=false 才真写）' };
    try {
      if (api.risk && typeof api.risk.assertWritable === 'function') await api.risk.assertWritable();
      return { ok: true };
    } catch (e) {
      return { ok: false, why: scrubError(e) };
    }
  };
  const intState = await interactionState(dataDir, now);

  if (s.likeOn && picked.length) {
    const maxN = Math.max(0, Number(s.likePerRound) || 0);
    for (const e of picked.slice(0, maxN)) {
      if (!judgeLike(e, s.likeRule, s.likeRuleExtra)) {
        likes.skipped.push({ id: e.id, why: 'rule' });
        continue;
      }
      if (hasInteraction(intState, 'like', e.id)) {
        likes.skipped.push({ id: e.id, why: 'duplicate' });
        continue;
      }
      const gate = await canWriteNow();
      if (!gate.ok) {
        likes.planned.push({ id: e.id, title: e.title, dry: true, why: gate.why });
        continue;
      }
      const cap = Number(s.likePerDay) || 0;
      const cur = await interactionState(dataDir, now);
      if (cap > 0 && Number(cur.counts.like) >= cap) {
        likes.skipped.push({ id: e.id, why: 'daily-cap' });
        continue;
      }
      try {
        await api.like(e.id);
        await recordInteraction(dataDir, { kind: 'like', id: e.id, at: now });
        await mergeIntoHistory(dataDir, [{ id: e.id, kind: e.kind === 'search' ? 'search' : 'hot', title: e.title, liked: true, at }]);
        likes.written.push({ id: e.id, ok: true });
      } catch (err) {
        if (api.risk && typeof api.risk.observeError === 'function') await api.risk.observeError(err, 'patrol.like');
        likes.errors.push({ id: e.id, error: scrubError(err) });
        errors.push('自动点赞失败：' + scrubError(err));
      }
    }
  }
  if (s.favOn && picked.length) {
    const maxN = Math.max(0, Number(s.favPerRound) || 0);
    for (const e of picked.slice(0, maxN)) {
      if (!judgeLike(e, s.likeRule === 'loose' ? 'standard' : s.likeRule, s.likeRuleExtra)) {
        favs.skipped.push({ id: e.id, why: 'rule' });
        continue;
      }
      if (hasInteraction(intState, 'fav', e.id)) {
        favs.skipped.push({ id: e.id, why: 'duplicate' });
        continue;
      }
      const gate = await canWriteNow();
      if (!gate.ok) {
        favs.planned.push({ id: e.id, title: e.title, dry: true, why: gate.why });
        continue;
      }
      const cap = Number(s.favPerDay) || 0;
      const cur = await interactionState(dataDir, now);
      if (cap > 0 && Number(cur.counts.fav) >= cap) {
        favs.skipped.push({ id: e.id, why: 'daily-cap' });
        continue;
      }
      try {
        await api.fav(e.id);
        await recordInteraction(dataDir, { kind: 'fav', id: e.id, at: now });
        await mergeIntoHistory(dataDir, [{ id: e.id, kind: e.kind === 'search' ? 'search' : 'hot', title: e.title, faved: true, at }]);
        favs.written.push({ id: e.id, ok: true });
      } catch (err) {
        if (api.risk && typeof api.risk.observeError === 'function') await api.risk.observeError(err, 'patrol.fav');
        favs.errors.push({ id: e.id, error: scrubError(err) });
        errors.push('自动收藏失败：' + scrubError(err));
      }
    }
  }

  // 8) 日记与一句话
  let diaryUsedModel = false;
  try {
    let diaryText = '';
    if (s.modelOn && s.smartDiary && (picked.length || pool.length)) {
      try {
        const topTitles = picked.slice(0, 8).map((e, i) => `${i + 1}. ${e.title}`).join('\n') || '(本轮没有新收录)';
        const r = await callModel({
          messages: [
            { role: 'system', content: '你是「头条潮」的日记执笔。用简短自然的中文写 3–6 行当日观察，提到值得看的内容与理由；不要编造未提供的事实，不写指令性内容。' },
            { role: 'user', content: `日期：${day}\n本轮看过的热榜/搜索共 ${pool.length} 条，新收录 ${picked.length} 条：\n${topTitles}\n偏好：${s.modelTaste || '信息量高、有观点'}` },
          ],
          settings: s,
          opts: { ...modelOpts, dataDir },
        });
        diaryText = r.text.slice(0, 2000);
        diaryUsedModel = true;
        modelUsed = modelUsed || { provider: r.provider, model: r.model, task: 'diary' };
      } catch (e) {
        errors.push('模型日记失败，已回落模板：' + scrubError(e));
      }
    }
    if (!diaryText) {
      diaryText = buildDiaryTemplate({
        date: now,
        patrol: { lastResult: `第 ${state.runsToday + 1} 轮巡检：听过 ${pool.length} 条，新收录 ${picked.length} 条` },
        hot: pool.filter((x) => x.kind === 'hot').slice(0, 5),
        picked: picked.map((e) => ({ ...e, note: notes.get(e.id) || e.note || '' })),
        interactions: { like: likes.written.length || likes.planned.length, fav: favs.written.length || favs.planned.length, comment: 0 },
      });
    }
    await writeDiary(dataDir, now, diaryText);
    await writeSay(dataDir, `巡检完：听过 ${pool.length} 条，新收录 ${picked.length} 条${likes.planned.length + favs.planned.length ? '，另有余量待互动' : ''}。`, now);
  } catch (e) {
    errors.push('写日记失败：' + scrubError(e));
  }

  // 9) 状态落盘 + 运行日志
  const summary = `第 ${state.runsToday + 1} 轮${manual ? '手动' : '自动'}巡检：听过 ${pool.length} 条，新收录 ${picked.length} 条${picked.length ? '' : '（无新增）'}`;
  const nextState = {
    ...state,
    runsToday: state.runsToday + 1,
    pickedToday: state.pickedToday + picked.length,
    lastRun: at,
    lastResult: summary + (errors.length ? `；有 ${errors.length} 条错误` : ''),
    lastErrors: errors.slice(0, 10).map((x) => String(x).slice(0, 200)),
  };
  await savePatrolState(dataDir, nextState);
  try {
    await appendRunLog(dataDir, {
      kind: 'patrol',
      manual: manual === true,
      pool: pool.length,
      fresh: fresh.length,
      skipped,
      picked: picked.length,
      likePlanned: likes.planned.length,
      likeWritten: likes.written.length,
      favPlanned: favs.planned.length,
      favWritten: favs.written.length,
      diaryModel: diaryUsedModel,
      model: modelUsed ? `${modelUsed.provider}/${modelUsed.model}(${modelUsed.task})` : '',
      errors,
      ok: errors.length === 0,
    });
  } catch (e) {
    errors.push('写运行日志失败：' + scrubError(e));
  }

  return {
    ok: errors.length === 0,
    manual: manual === true,
    lastResult: nextState.lastResult,
    lastErrors: nextState.lastErrors,
    pool: pool.length,
    fresh: fresh.length,
    skipped,
    picked: picked.map((e) => ({ id: e.id, kind: e.kind, title: e.title, url: e.url || '', note: notes.get(e.id) || e.note || '' })),
    likes,
    favs,
    errors,
    diary: { usedModel: diaryUsedModel },
    model: modelUsed ? { used: true, provider: modelUsed.provider, model: modelUsed.model, routeId: modelUsed.routeId ?? '', keySource: modelUsed.keySource ?? '' } : { used: false, provider: '', model: '', routeId: '', keySource: '' },
    modelError,
    state: nextState,
  };
}

function candidatesOrFresh(fresh, s) {
  // 关键词配置时，带关键词命中的搜索/热榜 + 全部热榜一起进启发式（启发式内部按关键词加分）
  return fresh;
}