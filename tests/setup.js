// Minimal browser globals for unit tests running in Node.
// Under the jsdom environment the real browser globals already exist and are kept.
class MemoryStorage {
  constructor() { this.m = new Map(); }
  get length() { return this.m.size; }
  key(i) { return [...this.m.keys()][i] ?? null; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
const isBrowserEnv = typeof window !== 'undefined' && typeof document !== 'undefined';
if (!isBrowserEnv || !globalThis.localStorage) globalThis.localStorage = new MemoryStorage();
let online = true;
if (!isBrowserEnv) {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { get onLine() { return online; } }
  });
} else {
  try {
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => online });
  } catch { /* keep jsdom default */ }
}
globalThis.__setOnline = v => { online = v; };
if (!globalThis.location) globalThis.location = { origin: 'https://app.example', pathname: '/', href: 'https://app.example/' };
