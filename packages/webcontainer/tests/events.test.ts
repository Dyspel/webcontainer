import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from '../src/events.js';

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
