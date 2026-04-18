import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from '../src/events.js';
import { EventEmitter as NodeEventEmitter } from '../worker/builtins/events.js';

describe('EventEmitter', () => {
  it('calls listener on emit', () => {
    const emitter = new EventEmitter();
    const fn = vi.fn();
    emitter.on('test', fn);
    emitter.emit('test', 'arg1', 42);
    expect(fn).toHaveBeenCalledWith('arg1', 42);
  });

  it('supports multiple listeners', () => {
    const emitter = new EventEmitter();
    const fn1 = vi.fn();
    const fn2 = vi.fn();
    emitter.on('test', fn1);
    emitter.on('test', fn2);
    emitter.emit('test');
    expect(fn1).toHaveBeenCalledOnce();
    expect(fn2).toHaveBeenCalledOnce();
  });

  it('returns unsubscribe function', () => {
    const emitter = new EventEmitter();
    const fn = vi.fn();
    const unsub = emitter.on('test', fn);
    emitter.emit('test');
    expect(fn).toHaveBeenCalledOnce();

    unsub();
    emitter.emit('test');
    expect(fn).toHaveBeenCalledOnce(); // still 1, not called again
  });

  it('does not throw when emitting with no listeners', () => {
    const emitter = new EventEmitter();
    expect(() => emitter.emit('unknown')).not.toThrow();
  });

  it('catches errors in listeners without stopping other listeners', () => {
    const emitter = new EventEmitter();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fn1 = vi.fn(() => { throw new Error('boom'); });
    const fn2 = vi.fn();
    emitter.on('test', fn1);
    emitter.on('test', fn2);
    emitter.emit('test');
    expect(fn1).toHaveBeenCalledOnce();
    expect(fn2).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('removeAllListeners for specific event', () => {
    const emitter = new EventEmitter();
    const fn1 = vi.fn();
    const fn2 = vi.fn();
    emitter.on('a', fn1);
    emitter.on('b', fn2);
    emitter.removeAllListeners('a');
    emitter.emit('a');
    emitter.emit('b');
    expect(fn1).not.toHaveBeenCalled();
    expect(fn2).toHaveBeenCalledOnce();
  });

  it('removeAllListeners for all events', () => {
    const emitter = new EventEmitter();
    const fn = vi.fn();
    emitter.on('a', fn);
    emitter.on('b', fn);
    emitter.removeAllListeners();
    emitter.emit('a');
    emitter.emit('b');
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('Node EventEmitter polyfill', () => {
  it("emits 'newListener' before adding", () => {
    const emitter = new NodeEventEmitter();
    const observed: Array<[string, unknown]> = [];
    emitter.on('newListener', (ev, fn) => observed.push([ev as string, fn]));
    const handler = () => {};
    emitter.on('data', handler);
    expect(observed).toEqual([['data', handler]]);
  });

  it("does not recurse when adding a 'newListener' handler itself", () => {
    const emitter = new NodeEventEmitter();
    const spy = vi.fn();
    emitter.on('newListener', spy);
    expect(spy).not.toHaveBeenCalled();
  });

  it("emits 'removeListener' after removeListener", () => {
    const emitter = new NodeEventEmitter();
    const observed: Array<[string, unknown]> = [];
    emitter.on('removeListener', (ev, fn) => observed.push([ev as string, fn]));
    const handler = () => {};
    emitter.on('data', handler);
    emitter.removeListener('data', handler);
    expect(observed).toEqual([['data', handler]]);
  });

  it("does not emit 'removeListener' when listener was not present", () => {
    const emitter = new NodeEventEmitter();
    const spy = vi.fn();
    emitter.on('removeListener', spy);
    emitter.removeListener('data', () => {});
    expect(spy).not.toHaveBeenCalled();
  });

  it("removeAllListeners emits 'removeListener' for each removed listener", () => {
    const emitter = new NodeEventEmitter();
    const observed: Array<[string, unknown]> = [];
    emitter.on('removeListener', (ev, fn) => observed.push([ev as string, fn]));
    const a = () => {};
    const b = () => {};
    emitter.on('data', a);
    emitter.on('data', b);
    emitter.removeAllListeners('data');
    expect(observed).toEqual([['data', b], ['data', a]]);
  });

  it('once wrapper triggers exactly one removeListener emission', () => {
    const emitter = new NodeEventEmitter();
    const spy = vi.fn();
    emitter.on('removeListener', spy);
    emitter.once('ping', () => {});
    emitter.emit('ping');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('ping');
  });
});
