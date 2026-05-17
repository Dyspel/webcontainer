/**
 * Tiny structured logger. JSON output when stderr is not a TTY (so prod
 * pipelines pick it up cleanly), human-readable text in dev terminals.
 *
 * Usage:
 *   const log = createLogger();
 *   log({ level: 'info', event: 'session.created', sessionId: 'abc' });
 *   log({ level: 'error', event: 'storage.write_failed', err });
 *
 * No external deps; fine to use in hot paths.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEvent {
  level: LogLevel;
  event: string;
  [k: string]: unknown;
}

export type Logger = (ev: LogEvent) => void;

export function createLogger(opts: { json?: boolean; level?: LogLevel } = {}): Logger {
  const json = opts.json ?? !process.stderr.isTTY;
  const minLevel = opts.level ?? 'info';
  const order: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
  return (ev: LogEvent): void => {
    if (order[ev.level] < order[minLevel]) return;
    if (json) {
      const out = { ts: Date.now(), ...ev };
      // Errors don't serialize well by default — extract message + stack.
      if (ev.err instanceof Error) {
        (out as Record<string, unknown>).err = { message: ev.err.message, stack: ev.err.stack };
      }
      process.stderr.write(JSON.stringify(out) + '\n');
    } else {
      const { level, event, ...rest } = ev;
      const tail = Object.entries(rest)
        .map(([k, v]) => {
          if (v instanceof Error) return `${k}=${v.message}`;
          if (typeof v === 'object') {
            try {
              return `${k}=${JSON.stringify(v)}`;
            } catch {
              return `${k}=[unserializable]`;
            }
          }
          return `${k}=${String(v)}`;
        })
        .join(' ');
      process.stderr.write(`[${level.toUpperCase()}] ${event}${tail ? ' ' + tail : ''}\n`);
    }
  };
}
