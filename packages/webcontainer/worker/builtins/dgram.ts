/**
 * Polyfill for Node's `node:dgram` (UDP).
 *
 * The browser has NO UDP socket API — `WebSocket`, `fetch`, and
 * `WebRTC.RTCDataChannel` are TCP-based. We expose the Node surface so
 * `require('dgram')` doesn't crash, with sensible behavior:
 *
 *   - `createSocket(type, callback?)` returns an EventEmitter Socket
 *   - `socket.bind(...)` succeeds and emits 'listening'
 *   - `socket.send(...)` invokes the callback with no error (the data
 *     is silently dropped — there's nowhere to send it)
 *   - `socket.address()` returns a synthetic local endpoint
 *   - `socket.close()` emits 'close'
 *
 * Closes stackblitz/webcontainer-core#39 (`dgram.createSocket fails to
 * execute`). We do NOT pretend to deliver any messages — but loading
 * a module that holds a dgram reference for optional functionality
 * (e.g., metric agents that fall back to disabled mode if UDP isn't
 * reachable) now works.
 */

import { EventEmitter } from './events.js';

export type DgramSocketType = 'udp4' | 'udp6';

export interface DgramSocket extends EventEmitter {
  bind(port?: number | { port?: number; address?: string }, address?: string, callback?: () => void): DgramSocket;
  send(
    msg: string | Uint8Array | Array<string | Uint8Array>,
    portOrCb?: number | ((err: Error | null, bytes: number) => void),
    addressOrCb?: string | ((err: Error | null, bytes: number) => void),
    callback?: (err: Error | null, bytes: number) => void,
  ): void;
  close(callback?: () => void): void;
  address(): { address: string; family: 'IPv4' | 'IPv6'; port: number };
  setBroadcast(_flag: boolean): void;
  setMulticastLoopback(_flag: boolean): void;
  setMulticastTTL(_ttl: number): void;
  addMembership(_multicastAddress: string, _multicastInterface?: string): void;
  dropMembership(_multicastAddress: string, _multicastInterface?: string): void;
  ref(): DgramSocket;
  unref(): DgramSocket;
}

class Socket extends EventEmitter implements DgramSocket {
  private _type: DgramSocketType;
  private _port = 0;
  private _address = '0.0.0.0';
  private _bound = false;
  private _closed = false;

  constructor(type: DgramSocketType) {
    super();
    this._type = type;
  }

  bind(
    portOrOpts?: number | { port?: number; address?: string },
    addressOrCb?: string | (() => void),
    callback?: () => void,
  ): this {
    if (typeof portOrOpts === 'object' && portOrOpts !== null) {
      this._port = portOrOpts.port ?? 0;
      this._address = portOrOpts.address ?? this._address;
    } else if (typeof portOrOpts === 'number') {
      this._port = portOrOpts;
      if (typeof addressOrCb === 'string') this._address = addressOrCb;
    }
    const cb = typeof addressOrCb === 'function' ? addressOrCb : callback;
    this._bound = true;
    queueMicrotask(() => {
      this.emit('listening');
      cb?.();
    });
    return this;
  }

  send(
    msg: string | Uint8Array | Array<string | Uint8Array>,
    portOrCb?: number | ((err: Error | null, bytes: number) => void),
    _addressOrCb?: string | ((err: Error | null, bytes: number) => void),
    callback?: (err: Error | null, bytes: number) => void,
  ): void {
    // Compute the byte length so the callback can report it (matches
    // Node, even though the data is dropped on the floor).
    let bytes = 0;
    const acc = (m: string | Uint8Array): number => typeof m === 'string'
      ? new TextEncoder().encode(m).length
      : m.length;
    if (Array.isArray(msg)) {
      for (const m of msg) bytes += acc(m);
    } else {
      bytes = acc(msg);
    }
    const cb = typeof portOrCb === 'function' ? portOrCb
      : typeof _addressOrCb === 'function' ? _addressOrCb
      : callback;
    queueMicrotask(() => cb?.(null, bytes));
  }

  close(callback?: () => void): void {
    if (this._closed) {
      callback?.();
      return;
    }
    this._closed = true;
    queueMicrotask(() => {
      this.emit('close');
      callback?.();
    });
  }

  address(): { address: string; family: 'IPv4' | 'IPv6'; port: number } {
    if (!this._bound) {
      const e = new Error('Not running') as Error & { code?: string };
      e.code = 'ERR_SOCKET_DGRAM_NOT_RUNNING';
      throw e;
    }
    return {
      address: this._address,
      family: this._type === 'udp6' ? 'IPv6' : 'IPv4',
      port: this._port,
    };
  }

  setBroadcast(_flag: boolean): void {}
  setMulticastLoopback(_flag: boolean): void {}
  setMulticastTTL(_ttl: number): void {}
  addMembership(_multicastAddress: string, _multicastInterface?: string): void {}
  dropMembership(_multicastAddress: string, _multicastInterface?: string): void {}
  ref(): this { return this; }
  unref(): this { return this; }
}

export function createDgramModule() {
  function createSocket(
    typeOrOpts: DgramSocketType | { type: DgramSocketType },
    callback?: (msg: Uint8Array, rinfo: unknown) => void,
  ): DgramSocket {
    const type = typeof typeOrOpts === 'string' ? typeOrOpts : typeOrOpts.type;
    const sock = new Socket(type);
    if (typeof callback === 'function') {
      sock.on('message', callback as (...args: unknown[]) => void);
    }
    return sock;
  }
  return { createSocket, Socket };
}
