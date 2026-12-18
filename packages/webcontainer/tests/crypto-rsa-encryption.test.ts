/**
 * RSA encryption against real Node: what one side encrypts, the other must
 * decrypt, so a mistake shared by our own two halves cannot hide. mysql2
 * logs in with publicEncrypt (OAEP) when the connection has no TLS.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as node from 'node:crypto';
import { readFileSync } from 'node:fs';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';

const host = { ...node }; // the guest shares this realm; keep Node's own
const HostBuffer = Buffer;
const keys = Object.fromEntries([1024, 2048].map((bits) => {
  const pair = host.generateKeyPairSync('rsa', { modulusLength: bits });
  return [bits, {
    pub: pair.publicKey.export({ type: 'spki', format: 'pem' }) as string,
    pub1: pair.publicKey.export({ type: 'pkcs1', format: 'pem' }) as string,
    priv: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    priv1: pair.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string,
  }];
}));

const label = 'a label';
const CASES: Array<{ name: string; bits: number; opts: Record<string, unknown>; text: string; label?: boolean }> = [
  { name: 'default (OAEP, sha1)', bits: 2048, opts: {}, text: 'pässword\0' },
  { name: 'OAEP sha256', bits: 2048, opts: { padding: 4, oaepHash: 'sha256' }, text: 'x' },
  { name: 'OAEP sha512 with a label', bits: 2048, opts: { padding: 4, oaepHash: 'sha512' }, text: 'labelled', label: true },
  { name: 'OAEP, longest message', bits: 1024, opts: {}, text: 'm'.repeat(128 - 42) },
  { name: 'OAEP, empty message', bits: 1024, opts: {}, text: '' },
  { name: 'PKCS#1 v1.5', bits: 2048, opts: { padding: 1 }, text: 'old style' },
  { name: 'PKCS#1 v1.5, longest message', bits: 1024, opts: { padding: 1 }, text: 'm'.repeat(128 - 11) },
];

beforeAll(async () => {
  await precompileKernel(readFileSync(new URL('../wasm/webcontainer_kernel_bg.wasm', import.meta.url)));
}, 30_000);

async function guest<T>(input: unknown, code: string): Promise<T> {
  const c = (await WebContainer.boot()) as WebContainer;
  try {
    await c.mount({
      'in.json': { file: { contents: JSON.stringify(input) } },
      'main.js': { file: { contents: `const crypto = require('crypto'); const input = require('./in.json');
const attempt = (f) => { try { const v = f(); return Buffer.isBuffer(v) ? v.toString('base64') : 'not a Buffer'; } catch (e) { return 'ERR ' + e.code; } };
require('fs').writeFileSync('out.json', JSON.stringify((${code})(input)));` } },
    });
    const p = await c.spawn('node', ['main.js']);
    let out = '';
    void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
    expect(await p.exit, out).toBe(0);
    return JSON.parse(await c.fs.readFile('out.json', 'utf-8') as string) as T;
  } finally { c.teardown(); }
}

const hostOpts = (c: (typeof CASES)[number]) => ({ ...c.opts, ...(c.label && { oaepLabel: HostBuffer.from(label) }) });

describe('RSA encryption, checked against real Node', () => {
  it('Node decrypts what the guest encrypts, and the reverse', async () => {
    const input = CASES.map((c) => ({
      ...c, ...keys[c.bits],
      fromNode: host.publicEncrypt({ key: keys[c.bits].pub, ...hostOpts(c) }, HostBuffer.from(c.text)).toString('base64'),
    }));
    const got = await guest<Array<{ enc: string; enc1: string; dec: string; dec1: string }>>(input, `(cases) => cases.map((c) => {
      const o = { ...c.opts, ...(c.label && { oaepLabel: Buffer.from(${JSON.stringify(label)}) }) };
      const text = Buffer.from(c.text); const sealed = Buffer.from(c.fromNode, 'base64');
      return {
        enc: attempt(() => crypto.publicEncrypt({ key: c.pub, ...o }, text)),
        enc1: attempt(() => crypto.publicEncrypt({ key: crypto.createPublicKey(c.pub1), ...o }, text)),
        dec: attempt(() => crypto.privateDecrypt({ key: c.priv, ...o }, sealed)),
        dec1: attempt(() => crypto.privateDecrypt({ key: crypto.createPrivateKey(c.priv1), ...o }, sealed)),
      };
    })`);
    CASES.forEach((c, i) => {
      const open = (b64: string) => host.privateDecrypt({ key: keys[c.bits].priv, ...hostOpts(c) }, HostBuffer.from(b64, 'base64')).toString();
      expect(open(got[i].enc), c.name).toBe(c.text);
      expect(open(got[i].enc1), c.name).toBe(c.text);
      expect(HostBuffer.from(got[i].dec, 'base64').toString(), c.name).toBe(c.text);
      expect(got[i].dec1, c.name).toBe(got[i].dec);
    });
  }, 60_000);

  it('privateEncrypt, publicDecrypt, unpadded data and errors are identical', async () => {
    const block = HostBuffer.alloc(128, 7).toString('base64');
    const input = { ...keys[1024], other: keys[2048], block, signed: host.privateEncrypt(keys[1024].priv, HostBuffer.from('signed')).toString('base64') };
    const code = `(k) => { const block = Buffer.from(k.block, 'base64'); return {
      privateEncrypt: attempt(() => crypto.privateEncrypt(k.priv, Buffer.from('signed'))),
      publicDecrypt: attempt(() => crypto.publicDecrypt(k.pub, Buffer.from(k.signed, 'base64'))),
      publicDecryptWithPrivate: attempt(() => crypto.publicDecrypt(k.priv, Buffer.from(k.signed, 'base64'))),
      raw: attempt(() => crypto.publicEncrypt({ key: k.pub, padding: 3 }, block)),
      rawBack: attempt(() => crypto.privateDecrypt({ key: k.priv, padding: 3 }, crypto.publicEncrypt({ key: k.pub, padding: 3 }, block))),
      tooLong: attempt(() => crypto.publicEncrypt(k.pub, Buffer.alloc(87))),
      tooLong1: attempt(() => crypto.publicEncrypt({ key: k.pub, padding: 1 }, Buffer.alloc(118))),
      rawShort: attempt(() => crypto.publicEncrypt({ key: k.pub, padding: 3 }, Buffer.alloc(5))),
      wrongKey: attempt(() => crypto.publicDecrypt(k.pub, Buffer.alloc(128, 9))),
      notOaep: attempt(() => crypto.privateDecrypt(k.priv, crypto.publicEncrypt({ key: k.pub, padding: 3 }, block))),
      tooManyBytes: attempt(() => crypto.privateDecrypt(k.priv, Buffer.alloc(129, 1))),
    }; }`;
    const attempt = (f: () => unknown) => { try { return (f() as Buffer).toString('base64'); } catch (e) { return 'ERR ' + (e as { code?: string }).code; } };
    const real = new Function('crypto', 'attempt', 'Buffer', `return ${code}`)(host, attempt, HostBuffer)(input);
    expect(await guest(input, code)).toEqual(real);
  }, 60_000);
});
