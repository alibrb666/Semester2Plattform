// Minimal browser globals for unit tests running in Node.
class MemoryStorage {
  constructor() { this.m = new Map(); }
  get length() { return this.m.size; }
  key(i) { return [...this.m.keys()][i] ?? null; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
globalThis.localStorage = new MemoryStorage();
let online = true;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { get onLine() { return online; } }
});
globalThis.__setOnline = v => { online = v; };
if (!globalThis.location) globalThis.location = { origin: 'https://app.example', pathname: '/', href: 'https://app.example/' };
