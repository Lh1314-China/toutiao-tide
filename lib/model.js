/**
 * 模型层（可选，默认关）：宿主线路发现（DSH profile 的 cordis.patch.yml，子集解析）
 * + 直连预设（qwen / zhipu / custom）+ 密钥按 provider 绑定（model-secret.json，只写不读回）
 * + routeStatus / modelStatus / testModel（全部脱敏，绝不回显密钥）。
 *
 * 可被 top-level await 静态 import（无先 import 后挂全局的循环依赖）。
 * ============================================================================
 */
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { redact, HttpError, shortBody } from './http.js';

export const SECRET_FILE = 'model-secret.json';

export const PRESETS = {
  qwen: {
    id: 'qwen',
    label: 'Qwen 通义（百炼兼容接口）',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    altEnv: ['wWEN_API_KEY', 'ALIYUN_API_KEY'],
  },
  zhipu: {
    id: 'zhipu',
    label: '智谱 GLM（开放平台兼容接口）',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    apiKeyEnv: 'ZHIPU_API_KEY',
    altEnv: ['ZHIPUAI_API_KEY', 'GLM_API_KEY'],
  },
  custom: {
    id: 'custom',
    label: '自定义（OpenAI 兼容 /chat/completions）',
    baseURL: '',
    defaultModel: '',
    apiKeyEnv: '',
    altEnv: [],
  },
};

// ── 极简 YAML 子集解析（支持嵌套 map / list / `- key: value` / 内联 [] {}）────
function parseScalar(s) {
  const t = String(s ?? '').trim();
  if (t === '') return '';
  if ((t.startsWith('"') && t.endsWith('"') && t.length >= 2) || (t.startsWith("'") && t.endsWith("'") && t.length >= 2)) return t.slice(1, -1);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((x) => parseScalar(x));
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return {};
    const o = {};
    for (const part of inner.split(',')) {
      const i = part.indexOf(':');
      if (i > 0) o[part.slice(0, i).trim().replace(/^['"]|['"]$/g, '')] = parseScalar(part.slice(i + 1));
    }
    return o;
  }
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function splitKey(text) {
  const m = String(text).match(/^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^:#]+?)\s*:(?:\s+|$)([\s\S]*)$/);
  if (!m) return { key: null, rest: '' };
  let key = m[1].trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) key = key.slice(1, -1);
  return { key, rest: m[2].trim() };
}

function stripInlineComment(s) {
  let inS = false;
  let inD = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === '#' && !inS && !inD) {
      if (i === 0 || /\s/.test(s[i - 1])) return s.slice(0, i);
    }
  }
  return s;
}

export function parseYamlSubset(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  for (const ln of raw) {
    const clean = stripInlineComment(ln).replace(/\t/g, '  ');
    if (!clean.trim()) continue;
    if (clean.trim() === '---') continue;
    const indent = clean.match(/^ */)[0].length;
    lines.push({ indent, text: clean.trim() });
  }
  if (!lines.length) return null;
  const [val] = parseBlock(lines, 0, lines[0].indent);
  return val;
}

function parseBlock(lines, i, indent) {
  const cur = lines[i];
  if (!cur) return [null, i];
  if (cur.text === '-' || cur.text.startsWith('- ')) return parseList(lines, i, indent);
  return parseMap(lines, i, indent);
}

function parseMap(lines, i, indent) {
  const obj = {};
  while (i < lines.length && lines[i].indent === indent && !(lines[i].text === '-' || lines[i].text.startsWith('- '))) {
    const { key, rest } = splitKey(lines[i].text);
    if (key === null) {
      i++;
      continue;
    }
    i++;
    if (rest !== '') obj[key] = parseScalar(rest);
    else if (i < lines.length && lines[i].indent > indent) {
      const [v, ni] = parseBlock(lines, i, lines[i].indent);
      obj[key] = v;
      i = ni;
    } else obj[key] = {};
  }
  return [obj, i];
}

function parseList(lines, i, indent) {
  const arr = [];
  while (i < lines.length && lines[i].indent === indent && (lines[i].text === '-' || lines[i].text.startsWith('- '))) {
    const rest = lines[i].text === '-' ? '' : lines[i].text.slice(2).trim();
    i++;
    if (rest === '') {
      if (i < lines.length && lines[i].indent > indent) {
        const [v, ni] = parseBlock(lines, i, lines[i].indent);
        arr.push(v);
        i = ni;
      } else arr.push(null);
      continue;
    }
    const sp = splitKey(rest);
    if (sp.key === null) {
      arr.push(parseScalar(rest));
      continue;
    }
    const obj = {};
    if (sp.rest !== '') obj[sp.key] = parseScalar(sp.rest);
    else if (i < lines.length && lines[i].indent > indent) {
      const [v, ni] = parseBlock(lines, i, lines[i].indent);
      obj[sp.key] = v;
      i = ni;
    } else obj[sp.key] = {};
    // `- key: v` 后面的同级键（缩进 > 列表缩进，且不是列表项）
    while (i < lines.length && lines[i].indent > indent && lines[i].text !== '-' && !lines[i].text.startsWith('- ')) {
      const curIndent = lines[i].indent;
      const [more, ni] = parseMap(lines, i, curIndent);
      Object.assign(obj, more);
      if (ni <= i) break;
      i = ni;
    }
    arr.push(obj);
  }
  return [arr, i];
}

function walk(node, fn, depth = 0) {
  if (depth > 12 || node === null || typeof node !== 'object') return;
  if (!Array.isArray(node)) fn(node);
  for (const v of Object.values(node)) walk(v, fn, depth + 1);
}

/** 从宿主补丁里挖模型线路：agent-default-model、llm-pi-ai providers、带 apiKeyEnv 的对象 */
export function extractHostRoutes(doc, env = process.env) {
  const routes = [];
  const seen = new Set();
  let defaultModel = null;
  const pushRoute = (o, origin = 'host') => {
    if (!o || typeof o !== 'object') return;
    const id = String(o.id ?? o.provider ?? o.name ?? '').trim();
    const baseURL = String(o.baseURL ?? o.baseUrl ?? o.base_url ?? '').trim();
    const apiKeyEnv = String(o.apiKeyEnv ?? o.api_key_env ?? o.keyEnv ?? '').trim();
    const provider = String(o.provider ?? o.id ?? o.name ?? '').trim();
    const models = Array.isArray(o.models) ? o.models.map((m) => (typeof m === 'string' ? m : m?.id ?? m?.name ?? '')).filter(Boolean) : [];
    const model = String(o.model ?? models[0] ?? '').trim();
    if (!id && !baseURL && !apiKeyEnv) return;
    const key = `${id}|${baseURL}|${apiKeyEnv}`;
    if (seen.has(key)) return;
    seen.add(key);
    routes.push({
      id: id || provider || 'host-route',
      source: origin,
      provider: provider || id,
      displayName: String(o.displayName ?? o.label ?? o.name ?? id ?? provider ?? '').slice(0, 80),
      baseURL,
      model,
      models,
      apiKeyEnv,
      keyFound: Boolean(apiKeyEnv && env && env[apiKeyEnv]),
    });
  };
  walk(doc, (o) => {
    // 形态 A：{ id: 'agent-default-model', config: {...} }（cordis.patch.yml 的 - insert 列表项）
    // 形态 B：{ 'agent-default-model': {...} }（配置键直接出现）
    if (o.id === 'agent-default-model') {
      const v = o.config && typeof o.config === 'object' ? o.config : o;
      if (v.provider || v.model) defaultModel = { raw: JSON.stringify(v), provider: String(v.provider ?? v.id ?? ''), model: String(v.model ?? v.name ?? '') };
    }
    if ('agent-default-model' in o) {
      const v = o['agent-default-model'];
      if (typeof v === 'string' && v.trim()) defaultModel = { raw: v.trim(), provider: v.split(/[/:]/)[0] || '', model: v.split(/[/:]/).slice(1).join('/') || v.trim() };
      else if (v && typeof v === 'object') defaultModel = { raw: JSON.stringify(v), provider: String(v.provider ?? v.id ?? ''), model: String(v.model ?? v.name ?? '') };
    }
    // providers 既可能挂在 llm-pi-ai 键下，也可能挂在 id: llm-pi-ai 的 config 下
    const aiBlk = 'llm-pi-ai' in o && o['llm-pi-ai'] && typeof o['llm-pi-ai'] === 'object' ? o['llm-pi-ai'] : o.id === 'llm-pi-ai' && o.config && typeof o.config === 'object' ? o.config : null;
    if (aiBlk) {
      const blk = aiBlk;
      const provs = blk.providers ?? blk.provider ?? blk;
      if (Array.isArray(provs)) provs.forEach((p) => pushRoute(p));
      else if (provs && typeof provs === 'object') {
        for (const [k, v] of Object.entries(provs)) {
          if (v && typeof v === 'object') pushRoute({ id: k, provider: k, ...v });
        }
      }
    }
    if (typeof o.apiKeyEnv === 'string' && (typeof o.baseURL === 'string' || typeof o.baseUrl === 'string')) pushRoute(o);
  });
  return { routes, defaultModel };
}

/** 找 DSH profile 里的 cordis.patch.yml（只读） */
export async function discoverHostRoutes({ profile = '', env = process.env, dshHome = '', fsImpl = { existsSync, readdir, readFile } } = {}) {
  const home = String(dshHome || env.DSH_HOME || join(homedir(), '.dsh'));
  const profilesRoot = join(home, 'profiles');
  const errors = [];
  let picked = String(profile || env.DSH_PROFILE || '').trim();
  try {
    if (!picked) {
      const dirs = (await fsImpl.readdir(profilesRoot, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
      const prefer = ['desktop', 'web'];
      picked = prefer.find((x) => dirs.includes(x)) || dirs.sort()[0] || '';
    }
  } catch (e) {
    errors.push(`读不到宿主 profiles 目录：${e.code || e.message}`);
  }
  if (!picked) return { found: false, profile: '', file: '', routes: [], defaultModel: null, errors };
  const file = join(profilesRoot, picked, 'cordis.patch.yml');
  try {
    const text = await fsImpl.readFile(file, 'utf8');
    const doc = parseYamlSubset(text);
    const { routes, defaultModel } = extractHostRoutes(doc, env);
    return { found: true, profile: picked, file, routes, defaultModel, errors };
  } catch (e) {
    if (e && e.code !== 'ENOENT') errors.push(`解析 ${picked}/cordis.patch.yml 失败：${e.message}`);
    return { found: false, profile: picked, file, routes: [], defaultModel: null, errors };
  }
}

function routeKey(route, secret, env) {
  if (secret && secret.key) {
    if (secret.provider && (secret.provider === route.id || secret.provider === route.provider)) return { key: secret.key, keySource: 'secret' };
    if (!secret.provider) return { key: secret.key, keySource: 'legacy-secret' };
  }
  if (route.apiKeyEnv && env && env[route.apiKeyEnv]) return { key: String(env[route.apiKeyEnv]), keySource: `env:${route.apiKeyEnv}` };
  return { key: '', keySource: '' };
}

// ── 密钥（model-secret.json，只写不读回；任何输出只报「是否已绑定」）────────

export async function secretStatus(dataDir) {
  try {
    const j = JSON.parse(await readFile(join(String(dataDir ?? ''), SECRET_FILE), 'utf8'));
    const bound = j && typeof j.key === 'string' && j.key.length >= 8;
    return { bound, provider: String(j?.provider ?? ''), updatedAt: String(j?.updatedAt ?? '') };
  } catch {
    return { bound: false, provider: '', updatedAt: '' };
  }
}

async function writeSecret(dataDir, obj) {
  const dir = String(dataDir ?? '').trim();
  if (!dir) throw new Error('缺 dataDir，无法写模型密钥');
  const text = JSON.stringify(obj, null, 2);
  JSON.parse(text);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, SECRET_FILE), text, { encoding: 'utf8', mode: 0o600 });
  return true;
}

export async function setModelKey(dataDir, key, provider) {
  const k = String(key ?? '').trim();
  if (k.length < 8) throw new Error('密钥太短（至少 8 位）');
  const p = String(provider ?? '').trim();
  if (!p || !['qwen', 'zhipu', 'custom'].includes(p)) throw new Error('保存密钥需绑定 provider（qwen / zhipu / custom）');
  await writeSecret(dataDir, { provider: p, key: k, updatedAt: new Date().toISOString() });
  return { saved: true, provider: p };
}

/** 旧版（无 provider）密钥 → 明确绑定到指定 provider */
export async function bindUnboundModelKey(dataDir, provider) {
  const p = String(provider ?? '').trim();
  if (!['qwen', 'zhipu', 'custom'].includes(p)) throw new Error('provider 需为 qwen / zhipu / custom');
  try {
    const j = JSON.parse(await readFile(join(String(dataDir ?? ''), SECRET_FILE), 'utf8'));
    if (!j || typeof j.key !== 'string' || j.key.length < 8) return { bound: false, reason: '没有旧版密钥' };
    if (j.provider) return { bound: false, reason: `密钥已绑定到 ${j.provider}` };
    await writeSecret(dataDir, { provider: p, key: j.key, updatedAt: new Date().toISOString() });
    return { bound: true, provider: p };
  } catch (e) {
    if (e.code === 'ENOENT') return { bound: false, reason: '没有旧版密钥' };
    throw e;
  }
}

export async function clearModelKey(dataDir) {
  try {
    await unlink(join(String(dataDir ?? ''), SECRET_FILE));
    return { cleared: true };
  } catch (e) {
    if (e.code === 'ENOENT') return { cleared: false };
    throw e;
  }
}

// ── 状态解析 ────────────────────────────────────────────────────────────

function sanitizeRoute(r) {
  return {
    id: r.id,
    source: r.source,
    provider: r.provider,
    displayName: r.displayName,
    baseURL: r.baseURL,
    model: r.model,
    apiKeyEnv: r.apiKeyEnv,
    keyFound: Boolean(r.keyFound),
  };
}

export async function routeStatus(settings = {}, { dataDir, env = process.env, profile = '', dshHome = '' } = {}) {
  const disc = await discoverHostRoutes({ profile: profile || settings.modelProfile || '', env, dshHome });
  const secret = await secretStatus(dataDir);
  const hostRoutes = disc.routes.map((r) => {
    const k = routeKey(r, secret, env);
    return { ...sanitizeRoute(r), keyReady: Boolean(k.key), keySource: k.keySource };
  });
  const presetRoutes = Object.values(PRESETS)
    .filter((p) => p.id !== 'custom')
    .map((p) => ({ id: p.id, source: 'preset', provider: p.id, displayName: p.label, baseURL: p.baseURL, model: p.defaultModel, apiKeyEnv: p.apiKeyEnv, envKey: Boolean(env?.[p.apiKeyEnv] || p.altEnv.some((k) => env?.[k])), keyReady: Boolean(env?.[p.apiKeyEnv] || p.altEnv.some((k) => env?.[k]) || (secret.bound && (secret.provider === p.id || !secret.provider))), keySource: secret.bound && (secret.provider === p.id || !secret.provider) ? 'secret' : env?.[p.apiKeyEnv] ? `env:${p.apiKeyEnv}` : '' }));
  return {
    profile: disc.profile,
    hostFileFound: disc.found,
    defaultModel: disc.defaultModel,
    hostRoutes,
    presetRoutes,
    secret: { bound: secret.bound, provider: secret.provider, updatedAt: secret.updatedAt },
    errors: disc.errors,
  };
}

/** 解析出可直接调用的线路配置（含 key，仅供内部调用，绝不打进输出） */
export async function resolveModelConfig(settings = {}, { dataDir, env = process.env, profile = '', dshHome = '', discovered = null } = {}) {
  const provider = String(settings.modelProvider || 'auto');
  const secret = await (async () => {
    try {
      const j = JSON.parse(await readFile(join(String(dataDir ?? ''), SECRET_FILE), 'utf8'));
      if (j && typeof j.key === 'string' && j.key.length >= 8) return { provider: String(j.provider ?? ''), key: j.key };
    } catch {
      /* 无密钥文件 */
    }
    return null;
  })();
  const disc = discovered ?? (await discoverHostRoutes({ profile: profile || settings.modelProfile || '', env, dshHome }));

  const finish = (o) => {
    if (!o.baseURL) return { ready: false, provider: o.provider, routeId: o.routeId || '', baseURL: '', model: o.model || '', key: '', keySource: '', error: '缺 baseURL（自定义线路请在设置里填 modelBaseUrl）' };
    if (!o.model) return { ready: false, provider: o.provider, routeId: o.routeId || '', baseURL: o.baseURL, model: '', key: '', keySource: '', error: '缺模型名（请在设置里填 modelName）' };
    if (!o.key) return { ready: false, provider: o.provider, routeId: o.routeId || '', baseURL: o.baseURL, model: o.model, key: '', keySource: '', error: '缺模型密钥：请在设置里保存密钥（绑定到该 provider）或配置对应环境变量' };
    return { ready: true, provider: o.provider, routeId: o.routeId || '', baseURL: o.baseURL.replace(/\/+$/, ''), model: o.model, key: o.key, keySource: o.keySource || '', routeSource: o.routeSource || '', error: '' };
  };

  if (provider === 'auto') {
    // 候选：宿主线路 + 预设，需有密钥（secret 绑定匹配，或环境变量命中）；agent-default-model 指向的优先
    const candidates = [];
    const defProv = String(disc.defaultModel?.provider || '').toLowerCase();
    const defModel = String(disc.defaultModel?.model || '');
    for (const r of disc.routes) {
      // auto 下只认「明确绑定到该线路」的密钥；未绑定旧密钥必须先绑定
      const k = routeKey(r, secret && secret.provider ? secret : null, env);
      if (!k.key || k.keySource === 'legacy-secret') continue;
      const preset = PRESETS[String(r.provider || r.id || '').toLowerCase()] || null;
      const model = r.model || (defProv && (r.provider === defProv || r.id === defProv) ? defModel : '') || preset?.defaultModel || '';
      const baseURL = r.baseURL || preset?.baseURL || '';
      candidates.push({ provider: r.provider || r.id, routeId: r.id, baseURL, model, key: k.key, keySource: k.keySource, routeSource: 'host', priority: defProv && (r.provider === defProv || r.id === defProv) ? 0 : 1 });
    }
    for (const p of Object.values(PRESETS)) {
      if (p.id === 'custom') continue;
      const k = secret && secret.key && secret.provider === p.id ? { key: secret.key, keySource: 'secret' } : env?.[p.apiKeyEnv] ? { key: String(env[p.apiKeyEnv]), keySource: `env:${p.apiKeyEnv}` } : p.altEnv.map((n) => (env?.[n] ? { key: String(env[n]), keySource: `env:${n}` } : null)).find(Boolean) || { key: '', keySource: '' };
      if (!k.key) continue;
      candidates.push({ provider: p.id, routeId: p.id, baseURL: p.baseURL, model: p.defaultModel, key: k.key, keySource: k.keySource, routeSource: 'preset', priority: defProv && p.id === defProv ? 0 : 2 });
    }
    candidates.sort((a, b) => a.priority - b.priority);
    if (!candidates.length) return { ready: false, provider: 'auto', routeId: '', baseURL: '', model: '', key: '', keySource: '', error: '没有可用的模型线路：宿主未发现带密钥的线路，预设 provider 也没有密钥（保存密钥或配置 DASHSCOPE_API_KEY / ZHIPU_API_KEY）' };
    // 优先宿主线路（priority 0/1），但显式 modelName/baseUrl 仍可覆盖
    const best = candidates.find((c) => c.routeSource === 'host') || candidates[0];
    return finish({ ...best, baseURL: String(settings.modelBaseUrl || '').trim() || best.baseURL, model: String(settings.modelName || '').trim() || best.model, routeId: best.routeId, routeSource: best.routeSource });
  }

  const preset = PRESETS[provider];
  if (!preset) return { ready: false, provider, routeId: '', baseURL: '', model: '', key: '', keySource: '', error: `未知 provider：${provider}` };
  const baseURL = String(settings.modelBaseUrl || '').trim() || preset.baseURL;
  const model = String(settings.modelName || '').trim() || preset.defaultModel;
  let key = '';
  let keySource = '';
  if (secret && secret.key && secret.provider === provider) {
    key = secret.key;
    keySource = 'secret';
  } else if (secret && secret.key && !secret.provider) {
    key = secret.key;
    keySource = 'legacy-secret';
  } else {
    const envName = String(settings.modelKeyEnv || '').trim() || preset.apiKeyEnv;
    if (envName && env?.[envName]) {
      key = String(env[envName]);
      keySource = `env:${envName}`;
    }
  }
  return finish({ provider, routeId: provider, baseURL, model, key, keySource, routeSource: 'preset' });
}

/** 调模型（OpenAI 兼容 /chat/completions）；错误信息一律脱敏 key */
export async function callModel({ messages, settings = {}, opts = {} } = {}) {
  const cfg = await resolveModelConfig(settings, opts);
  if (!cfg.ready) throw new Error('模型不可用：' + cfg.error);
  const fetchImpl = opts.fetchImpl || fetch;
  const timeoutSec = Math.max(5, Math.min(120, Number(settings.modelTimeoutSec) || 30));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutSec * 1000);
  const scrub = (t) => redact(String(t ?? '')).split(cfg.key).join('***');
  try {
    const res = await fetchImpl(`${cfg.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({ model: cfg.model, messages, stream: false, temperature: 0.7 }),
      signal: ac.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new HttpError(`模型请求失败 HTTP ${res.status}`, { status: res.status, body: shortBody(scrub(text), 200) });
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new HttpError('模型返回不是 JSON', { status: res.status, body: shortBody(scrub(text), 160) });
    }
    const content = j?.choices?.[0]?.message?.content;
    const reply = typeof content === 'string' ? content.trim() : Array.isArray(content) ? content.map((p) => p?.text ?? '').join('').trim() : '';
    if (!reply) throw new Error('模型返回空内容');
    return { text: scrub(reply), model: cfg.model, provider: cfg.provider, routeId: cfg.routeId, keySource: cfg.keySource, routeSource: cfg.routeSource };
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error(`模型请求超时（${timeoutSec}s）`);
    if (e instanceof HttpError) throw new HttpError(scrub(e.message), { status: e.status, body: scrub(e.body || '') });
    throw new Error(scrub(String(e?.message ?? e)));
  } finally {
    clearTimeout(timer);
  }
}

/** 面板/工具用：脱敏状态摘要（永不含密钥本体） */
export async function modelStatus(settings = {}, opts = {}) {
  const { dataDir, env = process.env, profile = '', dshHome = '' } = opts;
  const provider = String(settings.modelProvider || 'auto');
  let cfg;
  try {
    cfg = await resolveModelConfig(settings, { ...opts, dataDir, env, profile, dshHome });
  } catch (e) {
    cfg = { ready: false, provider, error: String(e?.message ?? e), routeId: '', model: '', baseURL: '', keySource: '', routeSource: '' };
  }
  const rs = await routeStatus(settings, { dataDir, env, profile, dshHome });
  return {
    modelOn: settings.modelOn === true,
    provider,
    ready: cfg.ready === true,
    resolvedProvider: cfg.provider || '',
    routeId: cfg.routeId || '',
    routeSource: cfg.routeSource || '',
    model: cfg.model || '',
    baseURL: cfg.baseURL || '',
    keySource: cfg.keySource || '',
    error: cfg.error || '',
    smartPick: settings.smartPick === true,
    smartDiary: settings.smartDiary === true,
    smartReply: settings.smartReply === true,
    valueNote: settings.valueNote === true,
    secret: rs.secret,
    hostFileFound: rs.hostFileFound,
    profile: rs.profile,
    defaultModel: rs.defaultModel,
    hostRoutes: rs.hostRoutes,
    presetRoutes: rs.presetRoutes,
    errors: rs.errors,
  };
}

export async function testModel(settings = {}, opts = {}) {
  const t0 = Date.now();
  const r = await callModel({
    messages: [
      { role: 'system', content: '你是头条潮插件的连义性测试助手。' },
      { role: 'user', content: '请只回复两个字：在线' },
    ],
    settings,
    opts,
  });
  return { ok: true, reply: String(r.text).slice(0, 120), provider: r.provider, model: r.model, routeId: r.routeId, keySource: r.keySource, routeSource: r.routeSource, ms: Date.now() - t0 };
}