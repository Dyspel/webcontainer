/**
 * IPC channel for child_process.fork — bidirectional message passing
 * between a parent ChildProcess and the child's `process.send` /
 * `process.on('message')`.
 *
 * Implementation model:
 *   Cooperative fork: parent and child run in the same JS realm but
 *   separate NodeRuntime instances. The IPC channel is a pair of
 *   EventEmitters sharing the same JS heap. `send(msg)` clones the
 *   payload (structured-clone semantics matching Node) and emits
 *   'message' on the other end.
 *
 * Why this works:
 *   Real Node uses libuv pipes between separate OS processes. We
 *   don't have OS processes, but Node's IPC contract is fully
 *   defined by the user-observable surface: `send(value, [sendHandle,
 *   options], cb)` → 'message' event on the peer; `.connected`
 *   boolean; `.disconnect()` cleanly tears down. Everything below
 *   that is implementation detail we can satisfy without OS pipes.
 *
 * Closes the architectural-limit documentation in PARITY.md §Next.js:
 *   Next.js's `cli/next-dev.js` forks `server/lib/start-server.js`
 *   and waits for `child.on('message', {nextServerReady:true})`. With
 *   real IPC, that signal lands and the parent's dev-server promise
 *   resolves. Same for Express cluster, Puma, multi-process workers.
 */

import { EventEmitter } from './events.js';

export interface IpcChannel {
  /** Set true on the parent side; child sets its own. */
  parentConnected: boolean;
  childConnected: boolean;
  /** Parent listens for messages coming FROM the child. */
  parentEmitter: EventEmitter;
  /** Child listens for messages coming FROM the parent. */
  childEmitter: EventEmitter;
  /** Tear down both ends. */
  close(): void;
}

function structuredCloneSafe<T>(value: T): T {
  // structuredClone is Node 17+ / modern browser. Falls back to
  // JSON round-trip for our older test envs (loses Functions, Date
  // precision, undefined, etc., but matches Node's IPC for which
  // those are all also lost over the wire).
  if (typeof globalThis.structuredClone === 'function') {
    try { return globalThis.structuredClone(value); } catch { /* fall through */ }
  }
  return JSON.parse(JSON.stringify(value));
}

export function makeIpcChannel(): IpcChannel {
  const parentEmitter = new EventEmitter();
  const childEmitter = new EventEmitter();
  return {
    parentConnected: true,
    childConnected: true,
    parentEmitter,
    childEmitter,
    close(): void {
      this.parentConnected = false;
      this.childConnected = false;
      // Fire disconnect on both ends. Subscribers register before
      // close is called (per Node's contract), so emit-then-clear is
      // safe — no race window where a subscriber installs AFTER the
      // close call and misses the event.
      parentEmitter.emit('disconnect');
      childEmitter.emit('disconnect');
      parentEmitter.removeAllListeners();
      childEmitter.removeAllListeners();
    },
  };
}

// Realm-shared registry. The fork() call writes; the child runtime
// reads it during process-object construction. Both sides run in the
// same JS realm so the Map is shared.
const REGISTRY_KEY = '__wc_ipc_channels';

interface Registry {
  channels: Map<number, IpcChannel>;
  next: number;
}

function getRegistry(): Registry {
  const g = globalThis as unknown as Record<string, Registry | undefined>;
  if (!g[REGISTRY_KEY]) {
    g[REGISTRY_KEY] = { channels: new Map(), next: 1 };
  }
  return g[REGISTRY_KEY] as Registry;
}

/** Register a new channel; returns its id (the value to put in NODE_CHANNEL_FD). */
export function registerChannel(channel: IpcChannel): number {
  const reg = getRegistry();
  const id = reg.next++;
  reg.channels.set(id, channel);
  return id;
}

export function lookupChannel(id: number): IpcChannel | undefined {
  return getRegistry().channels.get(id);
}

export function unregisterChannel(id: number): void {
  getRegistry().channels.delete(id);
}

export { structuredCloneSafe };
