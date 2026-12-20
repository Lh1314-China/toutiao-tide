/**
 * 设置层：<dataDir>/settings.json 是真配置，宿主 Config 只当缺省。
 * 面板上改完立刻生效，不用重启插件；settings.json 不落任何密钥字段。
 * ============================================================================
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, isAbsolute, normalize as pathNormalize } from 'node:path';

export const DEFAULTS = {
  // ── 巡检 ────────────────────────────────────────────────
  /** 自动巡检总开关（默认关） */
  autoRun: false,
  /** 每轮间隔（分钟） 5..1440 */
  autoEveryMinutes: 60,
  /** 每天最多跑几轮 0..48 */
  runsPerDay: 6,
  /** 每轮最多挑几条 0..20 */
  pickPerRound: 3,
  /** 每天最多挑几条 0 = 不限 */
  pickPerDay: 18,
  /** 关注的关键词/领域，空了就只看热榜 */
  keywords: [],
  /** 记忆落盘：file 写 memory.jsonl / none 不写 */
  rememberTo: 'file',

  // ── 写闸门 ──────────────────────────────────────────────
  /** 写操作总开关（默认关；关着时所有真实写都被拒绝） */
  allowWrites: false,
  /** 干跑默认：工具/面板没显式 dry:false 时一律干跑 */
  dryRunDefault: true,
  /** 每天最多发几条微头条 0..50 */
  postPerDay: 3,
  /** 每天最多发几篇文章 0..20 */
  articlePerDay: 2,
  /** 每天最多点赞/收藏/论论每条线 0..500 */
  likePerDay: 3,
  favPerDay: 2,
  commentPerDay: 5,
  /** 触发风控后冷却分钟数 1..1440 */
  riskCooldownMinutes: 30,

  // ── 论论守护（默认关） ──────────────────────────────────
  guardOn: false,
  /** off 只扫不回 / whitelist 只回白名单 / all 回所有非垃圾论论 */
  commentMode: 'off',
  /** 守护干跑（默认 true：只记录拟回复，不点发送） */
  guardDry: true,
  /** 守护白名单（评论者昵称/用户标识字符串列表） */
  guardWhitelist: [],
  /** 每轮最多回几条 0 = 不限 */
  guardPerRound: 3,
  /** 每天最多回几条 0 = 不限 */
  guardDailyCap: 30,
  /** 守护轮询间隔（分钟）1..1440 */
  guardPollMinutes: 5,
  /** 守护扫最近几条已发布内容 1..10 */
  guardScope: 1,
  /** 回复成功后在列表里复核（默认开） */
  verifyReplies: true,

  // ── 自动点赞/收藏（默认关） ─────────────────────────────
  likeOn: false,
  likePerRound: 1,
  likeRule: 'standard',
  likeRuleExtra: '',
  favOn: false,
  favPerRound: 1,

  // ── 模型智能（可选，默认关） ────────────────────────────
  modelOn: false,
  /** auto（跟随宿主默认/自动发现） / qwen / zhipu / custom */
  modelProvider: 'auto',
  modelProfile: '',
  modelName: '',
  modelBaseUrl: '',
  modelKeyEnv: '',
  modelTaste: '',
  /** 模型请求超时（秒）5..120 */
  modelTimeoutSec: 30,
  smartPick: false,
  smartDiary: false,
  smartReply: false,
  valueNote: false,

  // ── 通道与闸门 ──────────────────────────────────────────
  /** 总闸：暂停所有自动动作（自动巡检/守护/唤醒）；手动操作不受限 */
  autoPaused: false,
  /** 静默时段 HH:MM-HH:MM（空 = 不限；支持跨午夜） */
  quietHours: '',
  /** 唤醒通道开关（默认关） */
  wakeOn: false,
  /** 负责会话 id（必须 session-... 格式） */
  wakeSessionId: '',
  /** 唤醒轮询间隔（秒）20..300 */
  wakeIntervalSec: 45,
  /** 唤醒类型：hot 新热榜 / publish 发布结果 / comment 新论论(未验证) / notify 新通知(未验证) */
  wakeTypes: ['hot', 'publish', 'comment', 'notify'],
  /** 每次唤醒消息最多列几条摘要 1..10 */
  wakeMaxItems: 3,
  /** 两次唤醒最小间隔（秒）0..3600，0 = 不限 */
  wakeMinGapSec: 60,
  /** 每小时最多唤醒几次 0..999，0 = 不限 */
  wakeMaxPerHour: 20,
  /** 只暂停投递，不停止轮询入队 */
  wakePaused: false,

  // ── 专用 Edge / CDP ─────────────────────────────────────
  /** 专用调试端口（默认 9342，避开其它插件的端口） */
  edgePort: 9342,
  /** 专用 profile 目录（空 = <dataDir>/edge-profile） */
  edgeProfileDir: '',
  /** Edge 可执行文件路径（空 = 自动探测） */
  edgeExe: '',
  /** 允许发布上传的额外本地图片根目录（绝对路径；dataDir 始终允许；拒绝符号链接/非图片/超 20MB） */
  imageRoots: [],
};

/** 唤醒类型白名单与说明（与面板/README 同源） */
export const WAKE_TYPES = [
  { id: 'hot', label: '新热榜', status: 'verified', note: '匿名热榜接口可用' },
  { id: 'publish', label: '发布结果', status: 'local', note: '本机发布成功/失败事件' },
  { id: 'comment', label: '新论论', status: 'unverified', note: '需登录态读取，本轮未验证' },
  { id: 'notify', label: '新通知', status: 'unverified', note: '需登录态读取，本轮未验证' },
];
export const WAKE_TYPE_IDS = WAKE_TYPES.map((x) => x.id);

/** 静默时段格式：HH:MM-HH:MM（00:00..23:59） */
export const QUIET_HOURS_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
/** 负责会话 id 格式 */
export const SESSION_ID_RE = /^session-[A-Za-z0-9._-]+$/;

const FILE = 'settings.json';

function clampNum(v, min, max, dflt) {
  if (typeof v === 'string' && !v.trim()) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(Math.floor(n), min), max);
}

/** 额度类数字：0..max；非法/负数回落当前值 */
function nonNegClamp(v, cur, max) {
  if (typeof v === 'string' && !v.trim()) return cur;
  const num = Number(v);
  if (!Number.isFinite(num) || num < 0) return cur;
  return Math.min(Math.floor(num), max);
}

function boolOf(v, cur) {
  if (typeof v === 'boolean') return v;
  if (v === 0 || v === 1) return Boolean(v);
  if (v === 'true') return true;
  if (v === 'false') return false;
  return cur;
}

function strOf(v, cur, maxLen = 0) {
  if (typeof v !== 'string' && typeof v !== 'number') return cur;
  const s = String(v).trim();
  return maxLen > 0 ? s.slice(0, maxLen) : s;
}

function strList(v, cur, { max = 200, maxLen = 64 } = {}) {
  if (v === null || v === undefined) return cur;
  if (!Array.isArray(v) && typeof v !== 'string') return cur;
  const list = Array.isArray(v) ? v : v.split(/[,，\n]+/);
  const seen = new Set();
  const kept = [];
  for (const raw of list) {
    const s = String(raw).trim().slice(0, maxLen);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    kept.push(s);
    if (kept.length >= max) break;
  }
  return kept;
}

/** 把外部传进来的 patch 规整成合法设置；非法值回落到当前值 */
export function normalize(patch = {}, current = DEFAULTS) {
  const out = { ...current };
  const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};

  // 巡检
  if ('autoRun' in p) out.autoRun = boolOf(p.autoRun, current.autoRun);
  if ('autoEveryMinutes' in p) out.autoEveryMinutes = clampNum(p.autoEveryMinutes, 5, 1440, current.autoEveryMinutes);
  if ('runsPerDay' in p) out.runsPerDay = clampNum(p.runsPerDay, 0, 48, current.runsPerDay);
  if ('pickPerRound' in p) out.pickPerRound = clampNum(p.pickPerRound, 0, 20, current.pickPerRound);
  if ('pickPerDay' in p) out.pickPerDay = clampNum(p.pickPerDay, 0, 200, current.pickPerDay);
  if ('keywords' in p) out.keywords = strList(p.keywords, current.keywords, { max: 20 });
  if ('rememberTo' in p) out.rememberTo = p.rememberTo === 'none' ? 'none' : 'file';

  // 写闸门
  if ('imageRoots' in p) {
    const arr = Array.isArray(p.imageRoots) ? p.imageRoots : [];
    out.imageRoots = [...new Set(arr.map((x) => String(x ?? '').trim()).filter((x) => x && !/\0/.test(x) && isAbsolute(x)).map((x) => pathNormalize(x)))].slice(0, 20);
  }
  if ('allowWrites' in p) out.allowWrites = boolOf(p.allowWrites, current.allowWrites);
  if ('dryRunDefault' in p) out.dryRunDefault = boolOf(p.dryRunDefault, current.dryRunDefault);
  if ('postPerDay' in p) out.postPerDay = nonNegClamp(p.postPerDay, current.postPerDay, 50);
  if ('articlePerDay' in p) out.articlePerDay = nonNegClamp(p.articlePerDay, current.articlePerDay, 20);
  if ('likePerDay' in p) out.likePerDay = nonNegClamp(p.likePerDay, current.likePerDay, 500);
  if ('favPerDay' in p) out.favPerDay = nonNegClamp(p.favPerDay, current.favPerDay, 500);
  if ('commentPerDay' in p) out.commentPerDay = nonNegClamp(p.commentPerDay, current.commentPerDay, 500);
  if ('riskCooldownMinutes' in p) out.riskCooldownMinutes = clampNum(p.riskCooldownMinutes, 1, 1440, current.riskCooldownMinutes);

  // 守护
  if ('guardOn' in p) out.guardOn = boolOf(p.guardOn, current.guardOn);
  if ('commentMode' in p) out.commentMode = ['off', 'whitelist', 'all'].includes(p.commentMode) ? p.commentMode : current.commentMode;
  if ('guardDry' in p) out.guardDry = boolOf(p.guardDry, current.guardDry);
  if ('guardWhitelist' in p) out.guardWhitelist = strList(p.guardWhitelist, current.guardWhitelist, { max: 200, maxLen: 64 });
  if ('guardPerRound' in p) out.guardPerRound = nonNegClamp(p.guardPerRound, current.guardPerRound, 999);
  if ('guardDailyCap' in p) out.guardDailyCap = nonNegClamp(p.guardDailyCap, current.guardDailyCap, 9999);
  if ('guardPollMinutes' in p) out.guardPollMinutes = clampNum(p.guardPollMinutes, 1, 1440, current.guardPollMinutes);
  if ('guardScope' in p) out.guardScope = clampNum(p.guardScope, 1, 10, current.guardScope);
  if ('verifyReplies' in p) out.verifyReplies = boolOf(p.verifyReplies, current.verifyReplies);

  // 自动赞藏
  if ('likeOn' in p) out.likeOn = boolOf(p.likeOn, current.likeOn);
  if ('likePerRound' in p) out.likePerRound = nonNegClamp(p.likePerRound, current.likePerRound, 999);
  if ('likeRule' in p) out.likeRule = ['strict', 'standard', 'loose'].includes(p.likeRule) ? p.likeRule : current.likeRule;
  if ('likeRuleExtra' in p) out.likeRuleExtra = strOf(p.likeRuleExtra, current.likeRuleExtra, 300);
  if ('favOn' in p) out.favOn = boolOf(p.favOn, current.favOn);
  if ('favPerRound' in p) out.favPerRound = nonNegClamp(p.favPerRound, current.favPerRound, 999);

  // 模型
  if ('modelOn' in p) out.modelOn = boolOf(p.modelOn, current.modelOn);
  if ('modelProvider' in p) {
    out.modelProvider = ['auto', 'qwen', 'zhipu', 'custom'].includes(p.modelProvider) ? p.modelProvider : current.modelProvider;
  }
  if ('modelProfile' in p) out.modelProfile = strOf(p.modelProfile, current.modelProfile, 60);
  if ('modelName' in p) out.modelName = strOf(p.modelName, current.modelName, 80);
  if ('modelBaseUrl' in p) out.modelBaseUrl = strOf(p.modelBaseUrl, current.modelBaseUrl, 300);
  if ('modelKeyEnv' in p) out.modelKeyEnv = strOf(p.modelKeyEnv, current.modelKeyEnv, 80);
  if ('modelTaste' in p) out.modelTaste = strOf(p.modelTaste, current.modelTaste, 500);
  if ('modelTimeoutSec' in p) out.modelTimeoutSec = clampNum(p.modelTimeoutSec, 5, 120, current.modelTimeoutSec);
  if ('smartPick' in p) out.smartPick = boolOf(p.smartPick, current.smartPick);
  if ('smartDiary' in p) out.smartDiary = boolOf(p.smartDiary, current.smartDiary);
  if ('smartReply' in p) out.smartReply = boolOf(p.smartReply, current.smartReply);
  if ('valueNote' in p) out.valueNote = boolOf(p.valueNote, current.valueNote);

  // 通道与闸门
  if ('autoPaused' in p) out.autoPaused = boolOf(p.autoPaused, current.autoPaused);
  if ('quietHours' in p) {
    if (typeof p.quietHours === 'string') {
      const q = p.quietHours.trim();
      if (q === '') out.quietHours = '';
      else if (QUIET_HOURS_RE.test(q)) out.quietHours = q;
      else out.quietHours = current.quietHours;
    } else {
      out.quietHours = current.quietHours;
    }
  }
  if ('wakeOn' in p) out.wakeOn = boolOf(p.wakeOn, current.wakeOn);
  if ('wakeSessionId' in p) {
    if (typeof p.wakeSessionId === 'string') {
      const sid = p.wakeSessionId.trim();
      if (sid === '') out.wakeSessionId = '';
      else if (SESSION_ID_RE.test(sid)) out.wakeSessionId = sid;
      else out.wakeSessionId = current.wakeSessionId;
    } else {
      out.wakeSessionId = current.wakeSessionId;
    }
  }
  if ('wakeIntervalSec' in p) out.wakeIntervalSec = clampNum(p.wakeIntervalSec, 20, 300, current.wakeIntervalSec);
  if ('wakeTypes' in p) {
    if (Array.isArray(p.wakeTypes) || typeof p.wakeTypes === 'string') {
      const list = Array.isArray(p.wakeTypes) ? p.wakeTypes : p.wakeTypes.split(/[,，\s]+/).filter((x) => String(x).trim());
      const seen = new Set();
      const kept = [];
      for (const t of list) {
        const s = String(t).trim().toLowerCase();
        if (WAKE_TYPE_IDS.includes(s) && !seen.has(s)) {
          seen.add(s);
          kept.push(s);
        }
      }
      // 显式传空数组 = 清空；传了内容但一个都不合法 = 保持原值
      out.wakeTypes = list.length === 0 ? [] : kept.length ? kept : current.wakeTypes;
    } else {
      out.wakeTypes = current.wakeTypes;
    }
  }
  if ('wakeMaxItems' in p) out.wakeMaxItems = clampNum(p.wakeMaxItems, 1, 10, current.wakeMaxItems);
  if ('wakeMinGapSec' in p) out.wakeMinGapSec = clampNum(p.wakeMinGapSec, 0, 3600, current.wakeMinGapSec);
  if ('wakeMaxPerHour' in p) out.wakeMaxPerHour = clampNum(p.wakeMaxPerHour, 0, 999, current.wakeMaxPerHour);
  if ('wakePaused' in p) out.wakePaused = boolOf(p.wakePaused, current.wakePaused);

  // 专用 Edge
  if ('edgePort' in p) out.edgePort = clampNum(p.edgePort, 1024, 65535, current.edgePort);
  if ('edgeProfileDir' in p) out.edgeProfileDir = strOf(p.edgeProfileDir, current.edgeProfileDir, 400);
  if ('edgeExe' in p) out.edgeExe = strOf(p.edgeExe, current.edgeExe, 400);

  // 自洽：每轮上限不超过每日上限（每日 0 = 不限则不钳）
  if (out.pickPerDay > 0 && out.pickPerRound > out.pickPerDay) out.pickPerRound = out.pickPerDay;

  return out;
}

export async function loadSettings(dataDir) {
  const path = join(dataDir, FILE);
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw);
    return normalize(parsed, DEFAULTS);
  } catch (e) {
    if (e.code === 'ENOENT') return { ...DEFAULTS };
    // 文件坏了：报出来，但别让面板整体打不开
    return { ...DEFAULTS, _error: `settings.json 读取失败：${e.message}` };
  }
}

export async function saveSettings(dataDir, patch) {
  const loaded = await loadSettings(dataDir);
  // _error 只是读失败时的提示，不是配置项；不要写回磁盘
  const { _error, ...current } = loaded;
  const next = normalize(patch, current);
  const text = JSON.stringify(next, null, 2);
  JSON.parse(text); // 写盘前复验
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, FILE), text, 'utf8');
  return next;
}