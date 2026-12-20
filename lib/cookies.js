/**
 * 头条 cookie 选择与登录判定。
 * 只取 toutiao.com 域（含子域）的 cookie；只判「有没有」与名字，值只在内存里拼 Cookie 头，
 * 不落盘、不回显、不进日志或错误。
 */

/** 登录探针 cookie 名（头条号/主站登录态） */
export const LOGIN_COOKIE = 'sessionid';

/** 域名是否属于头条（严格后缀匹配，防 evil-toutiao.com） */
export function isToutiaoDomain(domain) {
  const d = String(domain ?? '').trim().toLowerCase().replace(/^\./, '');
  if (!d) return false;
  return d === 'toutiao.com' || d.endsWith('.toutiao.com');
}

/**
 * 从 CDP 返回的 cookie 列表里只保留头条域。
 * @param {Array<{name:string,value:string,domain?:string}>} list
 */
export function selectToutiaoCookies(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Map();
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const name = String(c.name ?? '').trim();
    if (!name) continue;
    if (!isToutiaoDomain(c.domain)) continue;
    const value = String(c.value ?? '');
    if (!value) continue;
    // 同名 cookie 取第一个（通常 .toutiao.com 的为主）
    if (!seen.has(name)) seen.set(name, { name, value, domain: String(c.domain ?? '') });
  }
  return [...seen.values()];
}

/** 登录判定：只看名字与值是否非空，不返回值 */
export function judgeLogin(cookies) {
  const list = Array.isArray(cookies) ? cookies : [];
  const hit = list.find((c) => c && c.name === LOGIN_COOKIE && String(c.value ?? '').trim().length >= 8);
  const names = list.map((c) => String(c?.name ?? '')).filter(Boolean).sort();
  return {
    login: Boolean(hit),
    sessionPresent: Boolean(hit),
    cookieCount: names.length,
    cookieNames: names,
  };
}

/** 拼 Cookie 请求头（只在内存里用） */
export function cookieHeader(cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => c && c.name && c.value)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}