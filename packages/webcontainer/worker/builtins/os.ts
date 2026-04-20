/** Node.js `os` module polyfill. */

export function hostname(): string { return 'webcontainer'; }
export function homedir(): string { return '/home/project'; }
export function tmpdir(): string { return '/tmp'; }
export function type(): string { return 'Linux'; }
export function platform(): string { return 'linux'; }
// Report `x64` rather than `wasm32`. Packages that gate behaviour on
// arch (esbuild, rollup native, sharp, swc, better-sqlite3, etc.)
// universally reject `wasm32` because no one ships a native binary
// for it. `x64` matches what process.arch reports and lines us up with
// the most common native prebuilt; packages will then fail more
// informatively (or succeed, if there's a pure-JS fallback) instead
// of "unsupported platform: linux wasm32".
export function arch(): string { return 'x64'; }
export function release(): string { return '0.0.0-webcontainer'; }
export function uptime(): number { return Math.floor(performance.now() / 1000); }
export function totalmem(): number { return 536870912; } // 512MB
export function freemem(): number { return 268435456; } // 256MB
export function cpus() { return [{ model: 'WebContainer', speed: 2000, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }]; }
export function networkInterfaces() { return {}; }
export function loadavg(): number[] { return [0, 0, 0]; }
export function endianness(): string { return 'LE'; }
export const EOL = '\n';
export const devNull = '/dev/null';
export const constants = {
  signals: { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGTERM: 15, SIGKILL: 9 },
  errno: {},
  priority: { PRIORITY_LOW: 19, PRIORITY_BELOW_NORMAL: 10, PRIORITY_NORMAL: 0, PRIORITY_ABOVE_NORMAL: -7, PRIORITY_HIGH: -14, PRIORITY_HIGHEST: -20 },
};
export function userInfo() {
  return { uid: 1000, gid: 1000, username: 'user', homedir: '/home/project', shell: '/bin/sh' };
}

export function version(): string { return 'WebContainer'; }

export default {
  hostname, homedir, tmpdir, type, platform, arch, release, uptime,
  totalmem, freemem, cpus, networkInterfaces, loadavg, endianness,
  EOL, devNull, constants, userInfo, version,
};
