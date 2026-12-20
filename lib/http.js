// 底层 HTTP：超时、重试、退避、限速、脱敏。
// 原则：错误一律抛出并带上服务端原文（截断、脱敏），绝不吞掉。
import { setDefaultResultOrder } from 'node:dns';

try {
  setDefaultResultOrder('ipv4first');
} catch {
  /* 旧 Node 没有这个 API 就算了 */
}

export const UA_DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const SITE = {
  origin: 'https://www.toutiao.com',
  mp: 'https://mp.toutiao.com',
  referer: 'https://www.toutiao.com/',
};

export class HttpError extends Error {
  constructor(message, { status, url, body, code } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.body = body;
    if (code) this.code = code;
  }
}

/** 令牌桶：按 key 独立限速（读默认 24/分，写默认 4/分，可被 opts 覆盖） */
class Bucket {
  constructor(ratePerMin) {
    this.intervalMs = 60_000 / Math.max(1, ratePerMin);
    this.last = 0;
  }
  async take() {
    const now = Date.now();
    const wait = this.last + this.intervalMs - now;
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const buckets = new Map();
function bucketFor(key, ratePerMin) {
  if (!buckets.has(key)) buckets.set(key, new Bucket(ratePerMin));
  const b = buckets.get(key);
  // 设置改了限速时跟着更新，不用重启
  b.intervalMs = 60_000 / Math.max(1, ratePerMin);
  return b;
}

/** 只用于测试：清空限速桶，避免用例之间互相等待 */
export function _resetBuckets() {
  buckets.clear();
}

const SECRET_PATTERNS = [
  [/(sessionid(?:_ss)?|sid_tt|u[i]d_tt|passport_csrf_token|sso_u[i]d|s_v_web_id|ttwid|msToken|odin_tt|__ac_nonce|__ac_signature)(\s*[=:]\s*)([^;\s&"']+)/gi, (_m, k, sep) => `${k}${sep}***`],
  [/(cookie\s*[:=]\s*)([^\r\n]+)/gi, (_m, k) => `${k}***`],
  [/(authorization\s*[:=]\s*)(?:bearer\s+)?([^\s,;"']+)/gi, (_m, k) => `${k}***`],
  [/(bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi, (_m, k) => `${k}***`],
  [/(x-api-key\s*[:=]\s*)([^\s,;"']+)/gi, (_m, k) => `${k}***`],
  [/(api[_-]?key\s*[=:]\s*)([^\s&"',;]+)/gi, (_m, k) => `${k}***`],
  [/(sk-[A-Za-z0-9_-]{6,})/g, () => 'sk-***'],
];

/** 文本脱敏：抹掉 cookie / 密钥样式的片段（不改变正常中文与数字） */
export function redact(input) {
  let s = String(input ?? '');
  for (const [re, repl] of SECRET_PATTERNS) s = s.replace(re, repl);
  return s;
}

/** 截断响应正文并脱敏，用于错误消息与报告里的原文片段 */
export function shortBody(text, n = 200) {
  return redact(String(text ?? '').replace(/\s+/g, ' ').trim()).slice(0, n);
}

/** 把任意错误压成一句可给人看的话（不带 cookie/key） */
export function errorText(err) {
  const msg = redact(String(err?.message ?? err ?? '未知错误'));
  const status = err?.status ? ` [HTTP ${err.status}]` : '';
  const body = err?.body ? ` · 原文：${shortBody(err.body, 160)}` : '';
  return (msg + status + body).slice(0, 600);
}

/**
 * @param {string} url
 * @param {object} opts
 * @param {'GET'|'POST'} [opts.method]
 * @param {Record<string,string>} [opts.headers]
 * @param {Record<string,string|number>} [opts.params]
 * @param {object} [opts.json]           POST JSON body
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.retries]
 * @param {string} [opts.bucket]
 * @param {number} [opts.ratePerMin]
 * @param {string} [opts.referer]
 * @param {string} [opts.cookie]
 * @param {typeof fetch} [opts.fetchImpl]
 */
export async function request(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    params,
    json,
    timeoutMs = 15_000,
    retries = 2,
    bucket = 'read',
    ratePerMin = 24,
    referer = SITE.referer,
    cookie = '',
    fetchImpl = fetch,
  } = opts;

  const u = new URL(url);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
  }

  await bucketFor(bucket, ratePerMin).take();

  const hdrs = {
    'User-Agent': UA_DESKTOP,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    ...(referer ? { Referer: referer } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
    ...headers,
  };
  let payload;
  if (json !== undefined) {
    hdrs['Content-Type'] = hdrs['Content-Type'] ?? 'application/json; charset=utf-8';
    payload = JSON.stringify(json);
  }

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(u, {
        method,
        headers: hdrs,
        body: payload,
        signal: ac.signal,
        redirect: 'follow',
      });
      const text = await res.text();
      if (res.status >= 500 || res.status === 429) {
        lastErr = new HttpError(`HTTP ${res.status}`, {
          status: res.status,
          url: u.toString(),
          body: shortBody(text, 300),
        });
        if (attempt < retries) {
          await sleep(300 * 2 ** attempt);
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) {
        throw new HttpError(`HTTP ${res.status}`, {
          status: res.status,
          url: u.toString(),
          body: shortBody(text, 300),
        });
      }
      return { res, text, url: res.url ?? u.toString(), status: res.status };
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof HttpError) {
        // 4xx 是确定性错误，不重试；429/5xx 已在上面重试过
        throw err;
      }
      // 网络层错误（DNS / 超时 / 连接重置）→ 退避重试
      const aborted = err?.name === 'AbortError';
      lastErr = new HttpError(aborted ? `请求超时（${timeoutMs}ms）` : `请求失败：${redact(err?.message ?? '未知')}`, {
        url: u.toString(),
      });
      if (attempt < retries) {
        await sleep(300 * 2 ** attempt);
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr ?? new HttpError('请求失败：未知原因', { url: u.toString() });
}

export function parseJson(text, url = '') {
  const t = String(text ?? '').trim();
  if (!t.startsWith('{') && !t.startsWith('[')) {
    throw new HttpError('返回不是 JSON（可能被拦到登录页/验证页）', {
      url,
      body: shortBody(t, 200),
    });
  }
  try {
    return JSON.parse(t);
  } catch (e) {
    throw new HttpError(`JSON 解析失败：${e.message}`, { url, body: shortBody(t, 200) });
  }
}

export async function getJson(url, opts = {}) {
  const { text, status } = await request(url, opts);
  const data = parseJson(text, url);
  return { data, status, text };
}