// Empty shim used by esbuild aliases to stub Node-only deps that the
// @dyspel/webcontainer import graph pulls in transitively but the main
// thread never executes. If anything actually CALLS into these, we get
// a runtime error — which is the right outcome for the demo (the call
// path shouldn't exist in browser).
export default {};
export const createHash = () => ({
  update() {
    return this;
  },
  digest() {
    return '';
  },
});
export const randomBytes = () => new Uint8Array(0);
export const join = (...parts) => parts.join('/');
export const dirname = (p) => p.split('/').slice(0, -1).join('/');
export const basename = (p) => p.split('/').pop();
export const extname = (p) => {
  const m = /\.[^.]+$/.exec(p ?? '');
  return m ? m[0] : '';
};
export const resolve = (...parts) => '/' + parts.join('/').replace(/\/+/g, '/');
export const sep = '/';
export const EventEmitter = class {
  on() { return this; }
  once() { return this; }
  off() { return this; }
  emit() { return false; }
  removeAllListeners() { return this; }
};
export const Readable = class {};
export const Writable = class {};
export const Transform = class {};
export const Buffer = {
  from: () => new Uint8Array(0),
  alloc: () => new Uint8Array(0),
  isBuffer: () => false,
};
export const promisify = (fn) => fn;
export const inspect = (v) => String(v);
