// Stub for optional runtime modules (forge-lite, prettier, etc.). Resolves
// to a no-op so the demo can boot without those addons installed.
const handler = { get: () => { throw new Error('[demo-stub] this module is not bundled into the playground'); } };
export default new Proxy({}, handler);
export const setWasmUrl = () => {};
export const format = (x) => x;
