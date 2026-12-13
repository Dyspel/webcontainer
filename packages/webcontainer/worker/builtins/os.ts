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
// Real Linux values, captured from node v24.13.1 linux-x64 `os.constants` —
// the platform this runtime reports. `errno` was an empty object and `signals`
// had five entries, so anything indexing them at module-init read `undefined`:
// tmp@0.0.x does `_c.EBADF || _c.os.errno.EBADF` and took its dependents
// (inquirer / external-editor trees) down with it.
export const constants = {
  UV_UDP_REUSEADDR: 4,
  dlopen: { RTLD_LAZY: 1, RTLD_NOW: 2, RTLD_GLOBAL: 256, RTLD_LOCAL: 0, RTLD_DEEPBIND: 8 },
  errno: {
    E2BIG: 7, EACCES: 13, EADDRINUSE: 98, EADDRNOTAVAIL: 99, EAFNOSUPPORT: 97, EAGAIN: 11,
    EALREADY: 114, EBADF: 9, EBADMSG: 74, EBUSY: 16, ECANCELED: 125, ECHILD: 10,
    ECONNABORTED: 103, ECONNREFUSED: 111, ECONNRESET: 104, EDEADLK: 35, EDESTADDRREQ: 89, EDOM: 33,
    EDQUOT: 122, EEXIST: 17, EFAULT: 14, EFBIG: 27, EHOSTUNREACH: 113, EIDRM: 43,
    EILSEQ: 84, EINPROGRESS: 115, EINTR: 4, EINVAL: 22, EIO: 5, EISCONN: 106,
    EISDIR: 21, ELOOP: 40, EMFILE: 24, EMLINK: 31, EMSGSIZE: 90, EMULTIHOP: 72,
    ENAMETOOLONG: 36, ENETDOWN: 100, ENETRESET: 102, ENETUNREACH: 101, ENFILE: 23, ENOBUFS: 105,
    ENODATA: 61, ENODEV: 19, ENOENT: 2, ENOEXEC: 8, ENOLCK: 37, ENOLINK: 67,
    ENOMEM: 12, ENOMSG: 42, ENOPROTOOPT: 92, ENOSPC: 28, ENOSR: 63, ENOSTR: 60,
    ENOSYS: 38, ENOTCONN: 107, ENOTDIR: 20, ENOTEMPTY: 39, ENOTSOCK: 88, ENOTSUP: 95,
    ENOTTY: 25, ENXIO: 6, EOPNOTSUPP: 95, EOVERFLOW: 75, EPERM: 1, EPIPE: 32,
    EPROTO: 71, EPROTONOSUPPORT: 93, EPROTOTYPE: 91, ERANGE: 34, EROFS: 30, ESPIPE: 29,
    ESRCH: 3, ESTALE: 116, ETIME: 62, ETIMEDOUT: 110, ETXTBSY: 26, EWOULDBLOCK: 11,
    EXDEV: 18,
  },
  signals: {
    SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6,
    SIGIOT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11,
    SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGCHLD: 17, SIGSTKFLT: 16,
    SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23,
    SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 29,
    SIGPOLL: 29, SIGPWR: 30, SIGSYS: 31,
  },
  priority: { PRIORITY_LOW: 19, PRIORITY_BELOW_NORMAL: 10, PRIORITY_NORMAL: 0, PRIORITY_ABOVE_NORMAL: -7, PRIORITY_HIGH: -14, PRIORITY_HIGHEST: -20 },
};

/**
 * Node's deprecated `constants` module (and `process.binding('constants')`'s
 * flat view): ONE flat object merging os.constants.{dlopen,errno,priority,
 * signals} with fs.constants and crypto.constants. graceful-fs, tmp and
 * friends read `require('constants').O_RDONLY` / `.EBADF` directly.
 */
export function legacyFlatConstants(fsConstants: object = {}, cryptoConstants: object = {}): Record<string, unknown> {
  return {
    ...constants.dlopen, ...constants.errno, ...constants.priority, ...constants.signals,
    ...fsConstants, ...cryptoConstants,
  };
}
export function userInfo() {
  return { uid: 1000, gid: 1000, username: 'user', homedir: '/home/project', shell: '/bin/sh' };
}

export function version(): string { return 'WebContainer'; }

export default {
  hostname, homedir, tmpdir, type, platform, arch, release, uptime,
  totalmem, freemem, cpus, networkInterfaces, loadavg, endianness,
  EOL, devNull, constants, userInfo, version,
};
