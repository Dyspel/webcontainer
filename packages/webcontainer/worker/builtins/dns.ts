/**
 * Node.js `dns` built-in polyfill.
 *
 * Real DNS is not available in the browser, so this module provides
 * honest limited behavior:
 *   - Loopback hostnames resolve to 127.0.0.1
 *   - localhost and 127.0.0.1 return immediately
 *   - Everything else returns ENOTFOUND to match how a real DNS failure
 *     would look to callers
 *
 * This lets packages that defensively call `dns.lookup('localhost')`
 * before connecting in-container TCP work, while still giving a clear
 * error for external hostnames.
 */

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);

interface LookupAddress {
  address: string;
  family: 4 | 6;
}

function makeENOTFOUND(hostname: string): Error & { code: string; errno: number; syscall: string; hostname: string } {
  const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as Error & {
    code: string;
    errno: number;
    syscall: string;
    hostname: string;
  };
  err.code = 'ENOTFOUND';
  err.errno = -3008;
  err.syscall = 'getaddrinfo';
  err.hostname = hostname;
  return err;
}

function notSupported(fn: string): Error & { code: string } {
  const err = new Error(
    `dns.${fn} is not supported in WebContainer (no DNS in the browser).`
  ) as Error & { code: string };
  err.code = 'ENOTIMPL';
  return err;
}

function lookup(
  hostname: string,
  optionsOrCb:
    | number
    | { family?: number; all?: boolean }
    | ((err: Error | null, address: string, family: number) => void),
  maybeCb?: (err: Error | null, address: string, family: number) => void
): void {
  let cb:
    | ((err: Error | null, address: string, family: number) => void)
    | undefined;
  let all = false;

  if (typeof optionsOrCb === 'function') {
    cb = optionsOrCb;
  } else if (typeof optionsOrCb === 'object' && optionsOrCb !== null) {
    all = optionsOrCb.all ?? false;
    cb = maybeCb;
  } else {
    cb = maybeCb;
  }

  if (!cb) throw new TypeError('dns.lookup requires a callback');

  const callback = cb;
  queueMicrotask(() => {
    if (LOOPBACK_NAMES.has(hostname)) {
      if (all) {
        // Cast to satisfy lookup's overloaded signature
        (callback as unknown as (err: Error | null, results: LookupAddress[]) => void)(
          null,
          [{ address: '127.0.0.1', family: 4 }]
        );
      } else {
        callback(null, '127.0.0.1', 4);
      }
      return;
    }
    callback(makeENOTFOUND(hostname), '', 0);
  });
}

function resolve(
  hostname: string,
  rrtypeOrCb: string | ((err: Error | null, addresses: string[]) => void),
  maybeCb?: (err: Error | null, addresses: string[]) => void
): void {
  const cb = typeof rrtypeOrCb === 'function' ? rrtypeOrCb : maybeCb;
  if (!cb) throw new TypeError('dns.resolve requires a callback');

  queueMicrotask(() => {
    if (LOOPBACK_NAMES.has(hostname)) {
      cb(null, ['127.0.0.1']);
      return;
    }
    cb(makeENOTFOUND(hostname), []);
  });
}

function resolve4(
  hostname: string,
  cb: (err: Error | null, addresses: string[]) => void
): void {
  resolve(hostname, 'A', cb);
}

function resolve6(
  hostname: string,
  cb: (err: Error | null, addresses: string[]) => void
): void {
  queueMicrotask(() => {
    if (LOOPBACK_NAMES.has(hostname)) {
      cb(null, ['::1']);
      return;
    }
    cb(makeENOTFOUND(hostname), []);
  });
}

function reverse(
  ip: string,
  cb: (err: Error | null, hostnames: string[]) => void
): void {
  queueMicrotask(() => {
    if (ip === '127.0.0.1' || ip === '::1') {
      cb(null, ['localhost']);
      return;
    }
    cb(makeENOTFOUND(ip), []);
  });
}

/**
 * Promise versions matching Node's dns.promises API.
 */
const promises = {
  lookup(hostname: string, _options?: unknown): Promise<LookupAddress> {
    return new Promise((resolve, reject) => {
      lookup(hostname, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address, family: family as 4 | 6 });
      });
    });
  },
  resolve(hostname: string, _rrtype?: string): Promise<string[]> {
    return new Promise((resolveP, reject) => {
      resolve(hostname, (err, addresses) => {
        if (err) reject(err);
        else resolveP(addresses);
      });
    });
  },
  resolve4(hostname: string): Promise<string[]> {
    return new Promise((resolveP, reject) => {
      resolve4(hostname, (err, addresses) => {
        if (err) reject(err);
        else resolveP(addresses);
      });
    });
  },
  resolve6(hostname: string): Promise<string[]> {
    return new Promise((resolveP, reject) => {
      resolve6(hostname, (err, addresses) => {
        if (err) reject(err);
        else resolveP(addresses);
      });
    });
  },
  reverse(ip: string): Promise<string[]> {
    return new Promise((resolveP, reject) => {
      reverse(ip, (err, hostnames) => {
        if (err) reject(err);
        else resolveP(hostnames);
      });
    });
  },
  resolveTxt(hostname: string): Promise<string[][]> {
    return Promise.reject(notSupported('promises.resolveTxt'));
  },
  resolveMx(hostname: string): Promise<unknown[]> {
    return Promise.reject(notSupported('promises.resolveMx'));
  },
};

/**
 * Build the dns module object for the builtins registry.
 */
export function createDnsModule() {
  return {
    lookup,
    resolve,
    resolve4,
    resolve6,
    reverse,
    // Unsupported record types — throw with ENOTIMPL so callers can detect
    resolveTxt: (_hostname: string, cb: (err: Error) => void) => {
      queueMicrotask(() => cb(notSupported('resolveTxt')));
    },
    resolveMx: (_hostname: string, cb: (err: Error) => void) => {
      queueMicrotask(() => cb(notSupported('resolveMx')));
    },
    resolveNs: (_hostname: string, cb: (err: Error) => void) => {
      queueMicrotask(() => cb(notSupported('resolveNs')));
    },
    resolveSrv: (_hostname: string, cb: (err: Error) => void) => {
      queueMicrotask(() => cb(notSupported('resolveSrv')));
    },
    setServers: (_servers: string[]) => {
      // Best-effort no-op (Node's dns.setServers doesn't throw)
    },
    getServers: (): string[] => [],
    promises,
    ADDRCONFIG: 32,
    V4MAPPED: 8,
  };
}
