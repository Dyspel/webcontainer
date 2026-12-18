/**
 * Which file-mode workers get a real thread without being asked to: a wasm
 * addon's pool threads, which cannot run any other way, and no others.
 * The vite 8 browser rows run on this default.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { isWasmThreadWorker, realFileWorkerWanted } from '../worker/builtins/worker_threads.js';

const NAPI = 'const { instantiateNapiModuleSync, MessageHandler } = require("@napi-rs/wasm-runtime");';
const PLAIN = 'import { parentPort } from "node:worker_threads"; import http from "node:http"; // @napi-rs/wasm-runtime';
const saved = process.env.WC_REAL_FILE_WORKERS;
afterEach(() => { if (saved === undefined) delete process.env.WC_REAL_FILE_WORKERS; else process.env.WC_REAL_FILE_WORKERS = saved; });

describe('real threads for wasm pool workers', () => {
  it('recognises them by what they import', () => {
    expect(isWasmThreadWorker(NAPI)).toBe(true);
    expect(isWasmThreadWorker("import { MessageHandler } from '@emnapi/wasi-threads'")).toBe(true);
    expect(isWasmThreadWorker(PLAIN)).toBe(false);
  });

  it('the setting decides when there is one', () => {
    delete process.env.WC_REAL_FILE_WORKERS;
    expect(realFileWorkerWanted({}, () => NAPI)).toBe(true);
    expect(realFileWorkerWanted({}, () => PLAIN)).toBe(false);
    expect(realFileWorkerWanted({ WC_REAL_FILE_WORKERS: '0' }, () => NAPI)).toBe(false);
    expect(realFileWorkerWanted({ WC_REAL_FILE_WORKERS: '1' }, () => PLAIN)).toBe(true);
    expect(realFileWorkerWanted({}, () => { throw new Error('ENOENT'); })).toBe(false);
  });
});
