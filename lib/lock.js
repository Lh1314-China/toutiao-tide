/**
 * 进程内 single-flight 锁：自动定时器和面板手动路由、工具调用共用同一把锁，
 * 避免两边同时发布/巡检/守护互相踩页面或状态文件。
 */
export class SingleFlightError extends Error {
  constructor(key, message) {
    super(message || `任务 ${key} 正在进行中，稍后再试`);
    this.name = 'SingleFlightError';
    this.code = 'BUSY';
    this.status = 409;
    this.key = String(key ?? '');
  }
}

export class KeyedLock {
  constructor() {
    this.held = new Map();
  }
  tryAcquire(name, label = '') {
    const key = String(name ?? '');
    if (!key) throw new Error('锁名不能为空');
    if (this.held.has(key)) return false;
    this.held.set(key, { token: `${key}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, label: String(label || key), at: Date.now() });
    return true;
  }
  release(name) {
    return this.held.delete(String(name ?? ''));
  }
  isHeld(name) {
    return this.held.has(String(name ?? ''));
  }
  info(name) {
    const v = this.held.get(String(name ?? ''));
    return v ? { ...v } : null;
  }
  /** 拿不到锁直接抛 SingleFlightError(409)，不排队不重试 */
  acquireOrThrow(name, label = '') {
    if (!this.tryAcquire(name, label)) {
      const info = this.info(name);
      throw new SingleFlightError(name, `${info?.label || name} 正在进行中，请稍后再试`);
    }
  }
  async run(name, label, fn) {
    this.acquireOrThrow(name, label);
    try {
      return await fn();
    } finally {
      this.release(name);
    }
  }
}

export function createLocks() {
  const lock = new KeyedLock();
  return {
    tryAcquire: (name, label) => lock.tryAcquire(name, label),
    acquireOrThrow: (name, label) => lock.acquireOrThrow(name, label),
    release: (name) => lock.release(name),
    isHeld: (name) => lock.isHeld(name),
    run: (name, label, fn) => lock.run(name, label, fn),
  };
}