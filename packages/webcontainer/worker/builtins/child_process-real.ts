/**
 * Phase 12 — real worker_threads-backed child_process.fork().
 *
 * Spawns the child on a fresh OS thread via the Phase-6
 * RealWorkerSpawner. The child gets its own JS realm; the parent's
 * `process`/`globalThis`/module cache are invisible. IPC flows over
 * `Worker.postMessage` envelopes:
 *
 *   parent → child:
 *     { type: 'ipc-message', payload }    — child.send(msg)
 *     { type: 'signal', signal }          — child.kill('SIGTERM')
 *     { type: 'disconnect' }              — child.disconnect()
 *
 *   child → parent:
 *     { type: 'ipc-message', payload }    — process.send(msg) in child
 *     { type: 'stdout', data }            — console.log in child
 *     { type: 'stderr', data }            — console.error in child
 *     { type: 'disconnect' }              — process.disconnect() in child
 *
 * The Phase-6 spawner already maps `online`/`message`/`error`/`exit`
 * to RealWorkerHandle events. We layer the IPC envelope routing on top.
 *
 * Open limitation: child runs without a kernel-runtime in its realm, so
 * `require('fs')` etc. inside the child throw "not available in
 * real-fork child" — documented in child_process-real.md and surfaced
 * as an error rather than silent corruption. Wiring a per-realm
 * kernel-rpc bridge is open Phase-12-followup work.
 */

import { EventEmitter } from './events.js';
import { Readable } from './stream.js';
import type { RealWorkerHandle } from '../real-worker-spawner.js';

/**
 * IPC envelopes. Kept as a discriminated union so the channel
 * understands every traffic shape it owns.
 */
type ParentToChild =
  | { type: 'ipc-message'; payload: unknown }
  | { type: 'signal'; signal: string }
  | { type: 'disconnect' };

type ChildToParent =
  | { type: 'ipc-message'; payload: unknown }
  | { type: 'stdout'; data: string }
  | { type: 'stderr'; data: string }
  | { type: 'disconnect' };

/**
 * Build the worker-side bootstrap that sets up the child's `process`
 * shim + console + signal handling, then eval()s the user module
 * source. Runs inside the Phase-6 worker realm with `parentPort`,
 * `workerData`, etc. visible as locals (per
 * `real-worker-spawner.ts:202`).
 */
export function buildChildBootstrapSource(): string {
  return `
"use strict";
// parentPort is a function local injected by the Phase-6 bootstrap.
// workerData carries { moduleSource, argv } from the parent.
var data = workerData || {};
var moduleSource = data.moduleSource;
var argv = data.argv || [];

// ----- Build the child-side process shim -----
var messageListeners = [];
var signalListeners = {};
var disconnectListeners = [];
var exitListeners = [];
var connected = true;

function emitMessage(m) {
  var arr = messageListeners.slice();
  for (var i = 0; i < arr.length; i++) { try { arr[i](m); } catch(_){} }
}
function emitSignal(sig) {
  var arr = (signalListeners[sig] || []).slice();
  for (var i = 0; i < arr.length; i++) { try { arr[i](sig); } catch(_){} }
}
function emitDisconnect() {
  var arr = disconnectListeners.slice();
  for (var i = 0; i < arr.length; i++) { try { arr[i](); } catch(_){} }
}
function runExit(code) {
  var arr = exitListeners.slice();
  for (var i = 0; i < arr.length; i++) { try { arr[i](code); } catch(_){} }
}

parentPort.on('message', function(env){
  if (!env || typeof env.type !== 'string') return;
  if (env.type === 'ipc-message') emitMessage(env.payload);
  else if (env.type === 'signal') emitSignal(env.signal);
  else if (env.type === 'disconnect') {
    connected = false;
    emitDisconnect();
  }
});

var processObj = {
  argv: ['node'].concat(argv),
  env: data.env || {},
  pid: data.pid || 1,
  platform: 'browser',
  version: 'v18.0.0',
  versions: { node: '18.0.0' },
  send: function(msg, cb) {
    if (!connected) {
      if (cb) Promise.resolve().then(function(){ cb(new Error('channel closed')); });
      return false;
    }
    parentPort.postMessage({ type: 'ipc-message', payload: msg });
    if (cb) Promise.resolve().then(function(){ cb(null); });
    return true;
  },
  on: function(event, fn) {
    if (event === 'message') messageListeners.push(fn);
    else if (event === 'disconnect') disconnectListeners.push(fn);
    else if (event === 'exit') exitListeners.push(fn);
    else if (typeof event === 'string' && event.indexOf('SIG') === 0) {
      (signalListeners[event] || (signalListeners[event] = [])).push(fn);
    }
    return processObj;
  },
  once: function(event, fn) {
    var wrap = function(){
      processObj.off(event, wrap);
      fn.apply(null, arguments);
    };
    return processObj.on(event, wrap);
  },
  off: function(event, fn) {
    var L;
    if (event === 'message') L = messageListeners;
    else if (event === 'disconnect') L = disconnectListeners;
    else if (event === 'exit') L = exitListeners;
    else if (typeof event === 'string' && event.indexOf('SIG') === 0) L = signalListeners[event];
    if (L) { var i = L.indexOf(fn); if (i >= 0) L.splice(i, 1); }
    return processObj;
  },
  emit: function(event) {
    if (event === 'message') emitMessage(arguments[1]);
    else if (event === 'disconnect') emitDisconnect();
    else if (event === 'exit') runExit(arguments[1] || 0);
    else if (typeof event === 'string' && event.indexOf('SIG') === 0) emitSignal(event);
    return true;
  },
  disconnect: function() {
    if (!connected) return;
    connected = false;
    parentPort.postMessage({ type: 'disconnect' });
    emitDisconnect();
  },
  exit: function(code) {
    var c = typeof code === 'number' ? code : 0;
    runExit(c);
    __exit(c);
  },
  stdout: { write: function(s){
    parentPort.postMessage({ type: 'stdout', data: typeof s === 'string' ? s : String(s) });
    return true;
  } },
  stderr: { write: function(s){
    parentPort.postMessage({ type: 'stderr', data: typeof s === 'string' ? s : String(s) });
    return true;
  } },
  get connected(){ return connected; },
  nextTick: function(fn){ Promise.resolve().then(fn); }
};

// Expose process + minimal console on globalThis. The child realm
// is otherwise pristine — no fs, no require, no kernel runtime.
globalThis.process = processObj;
globalThis.console = {
  log: function(){
    var args = Array.prototype.slice.call(arguments);
    parentPort.postMessage({ type: 'stdout', data: args.map(String).join(' ') + '\\n' });
  },
  error: function(){
    var args = Array.prototype.slice.call(arguments);
    parentPort.postMessage({ type: 'stderr', data: args.map(String).join(' ') + '\\n' });
  },
  warn: function(){
    var args = Array.prototype.slice.call(arguments);
    parentPort.postMessage({ type: 'stderr', data: args.map(String).join(' ') + '\\n' });
  },
  info: function(){
    var args = Array.prototype.slice.call(arguments);
    parentPort.postMessage({ type: 'stdout', data: args.map(String).join(' ') + '\\n' });
  }
};

// require() in the child: throws — the kernel-rpc bridge isn't
// wired into worker realms yet (see child_process-real.md).
globalThis.require = function(spec) {
  throw new Error(
    "[wc:phase12] require('" + spec + "') is not available in a real-fork child. " +
    'Use cooperative fork (WC_REAL_FORK=0) for code that needs fs/require, or ' +
    'pass needed values via process.send() from the parent.'
  );
};

// Run the user module source. Unhandled errors get reported back
// up the parent channel as 'error' events via __exit + stderr.
try {
  (new Function(moduleSource))();
} catch (err) {
  var msg = (err && err.stack) ? String(err.stack) : String(err);
  parentPort.postMessage({ type: 'stderr', data: '[wc:phase12 child] ' + msg + '\\n' });
  __exit(1);
}
`;
}

/**
 * Parent-side ChildProcess-ish wrapper around a real-thread handle.
 * Implements the subset of Node's ChildProcess that fork-consumers
 * actually use: stdout/stderr Readables, .send/.on('message'),
 * .kill/.connected/.disconnect, exit/error events.
 */
export class RealForkChild extends EventEmitter {
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Real Node ChildProcess has stdin; we expose a degenerate one. */
  readonly stdin: { writable: boolean; write: (s: string) => boolean; end: () => void };
  readonly stdio: [unknown, Readable, Readable];
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  connected = true;
  pid: number;
  private handle: RealWorkerHandle;
  private messageListeners: Array<(msg: unknown) => void> = [];
  private disconnectListeners: Array<() => void> = [];

  constructor(handle: RealWorkerHandle, pid: number) {
    super();
    this.handle = handle;
    this.pid = pid;
    this.stdout = new Readable();
    this.stderr = new Readable();
    this.stdin = {
      writable: false,
      write: () => false,
      end: () => { /* no-op — child realm has no stdin pipe */ },
    };
    this.stdio = [this.stdin, this.stdout, this.stderr];

    handle.on('message', (env) => {
      const e = env as ChildToParent;
      if (!e || typeof e !== 'object') return;
      if (e.type === 'ipc-message') {
        for (const fn of this.messageListeners.slice()) {
          try { fn(e.payload); } catch { /* swallow */ }
        }
      } else if (e.type === 'stdout') {
        this.stdout.push(e.data);
      } else if (e.type === 'stderr') {
        this.stderr.push(e.data);
      } else if (e.type === 'disconnect') {
        this.connected = false;
        for (const fn of this.disconnectListeners.slice()) {
          try { fn(); } catch { /* swallow */ }
        }
      }
    });

    handle.on('error', (err) => {
      // Real-thread Worker's 'error' is an unhandled exception in the
      // child realm. Surface as a ChildProcess 'error' event with the
      // full stack — fork-consumers (execa, Next.js) expect this.
      try { this.emit('error', err); } catch { /* swallow */ }
    });

    handle.on('exit', (code) => {
      this.exitCode = typeof code === 'number' ? code : 0;
      this.connected = false;
      setTimeout(() => {
        this.stdout.push(null);
        this.stderr.push(null);
        try { this.emit('exit', this.exitCode, this.signalCode); } catch { /* swallow */ }
        try { this.emit('close', this.exitCode, this.signalCode); } catch { /* swallow */ }
      }, 0);
    });

    handle.on('online', () => {
      queueMicrotask(() => { try { this.emit('spawn'); } catch { /* swallow */ } });
    });
  }

  send(msg: unknown, cb?: (err: Error | null) => void): boolean {
    if (!this.connected) {
      if (cb) queueMicrotask(() => cb(new Error('channel closed')));
      return false;
    }
    const env: ParentToChild = { type: 'ipc-message', payload: msg };
    try {
      this.handle.postMessage(env);
      if (cb) queueMicrotask(() => cb(null));
      return true;
    } catch (e) {
      if (cb) queueMicrotask(() => cb(e instanceof Error ? e : new Error(String(e))));
      return false;
    }
  }

  /**
   * Override on() so 'message' subscribes to IPC traffic instead
   * of the underlying EventEmitter — matches Node's ChildProcess
   * semantics.
   */
  override on(event: string, listener: (...args: unknown[]) => void): this {
    if (event === 'message') this.messageListeners.push(listener as (m: unknown) => void);
    else if (event === 'disconnect') this.disconnectListeners.push(listener as () => void);
    else super.on(event, listener);
    return this;
  }

  override once(event: string, listener: (...args: unknown[]) => void): this {
    const wrap = (...args: unknown[]) => {
      this.off(event, wrap);
      listener(...args);
    };
    return this.on(event, wrap);
  }

  override off(event: string, listener: (...args: unknown[]) => void): this {
    if (event === 'message') {
      const i = this.messageListeners.indexOf(listener as (m: unknown) => void);
      if (i >= 0) this.messageListeners.splice(i, 1);
    } else if (event === 'disconnect') {
      const i = this.disconnectListeners.indexOf(listener as () => void);
      if (i >= 0) this.disconnectListeners.splice(i, 1);
    } else {
      super.off(event, listener);
    }
    return this;
  }

  /**
   * Tear down the channel. The child sees a 'disconnect' event;
   * subsequent .send() returns false.
   */
  disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    try { this.handle.postMessage({ type: 'disconnect' } as ParentToChild); } catch { /* ignore */ }
    for (const fn of this.disconnectListeners.slice()) {
      try { fn(); } catch { /* swallow */ }
    }
  }

  /**
   * Wait for the underlying worker thread to fully exit. Used by
   * tests to ensure vitest's worker process can drain after the
   * test ends. Resolves immediately if the worker is already gone.
   */
  async waitForExit(timeoutMs = 5000): Promise<void> {
    if (this.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => resolve(), timeoutMs);
      this.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }

  /**
   * Kill the child. SIGKILL terminates the OS thread immediately
   * (handle.terminate()). Other signals post into the child for
   * the user's process.on(signal) trap. After SIGTERM the child
   * is expected to call process.exit(); if it doesn't, callers
   * follow up with SIGKILL.
   */
  kill(signal: string = 'SIGTERM'): boolean {
    if (this.killed) return false;
    this.killed = true;
    this.signalCode = signal;
    if (signal === 'SIGKILL') {
      try { this.handle.terminate(); } catch { /* ignore */ }
    } else {
      try { this.handle.postMessage({ type: 'signal', signal } as ParentToChild); } catch { /* ignore */ }
    }
    return true;
  }
}

/**
 * Spawn options understood by the real-fork path. Subset of Node's
 * ChildProcess options.
 */
export interface RealForkOptions {
  /** Argv passed to the child as `process.argv` (after 'node'). */
  args?: string[];
  /** Env vars exposed as `process.env` in the child. */
  env?: Record<string, string>;
  /** Pid assigned to the child's `process.pid`. Defaults to 2+. */
  pid?: number;
  /** Pre-fetched module source from VFS. */
  moduleSource: string;
}

/**
 * Spawn a real-fork child via the supplied spawner. Returns a
 * Node-shaped ChildProcess wrapper.
 *
 * The caller is responsible for reading the module source from VFS
 * BEFORE calling this — the child realm has no kernel-runtime and
 * cannot do its own fs.read. See child_process-real.md for the
 * "child has no fs" limitation.
 */
export function spawnRealFork(
  spawner: (args: { source: string; workerData: unknown; threadId: number }) => RealWorkerHandle,
  opts: RealForkOptions,
): RealForkChild {
  const threadId = Math.floor(Math.random() * 1_000_000) + 1;
  const pid = opts.pid ?? (1000 + threadId);
  const handle = spawner({
    source: buildChildBootstrapSource(),
    workerData: {
      moduleSource: opts.moduleSource,
      argv: opts.args ?? [],
      env: opts.env ?? {},
      pid,
    },
    threadId,
  });
  return new RealForkChild(handle, pid);
}
