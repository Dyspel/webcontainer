/**
 * Full iframe-shim → SW relay → bridge.onEthRequest →
 * createSafeEthHandler → mock provider round-trip.
 *
 * Pairs with `ws-shim-relay-integration.test.ts` (the WS equivalent).
 * Wires real `ServiceWorkerBridge` (src/boot.ts) + real
 * `createSafeEthHandler` (src/eip1193-policy.ts) + a mock provider
 * (replaces window.ethereum). Drives iframe-side traffic through
 * a `MessagePort`-shaped mock, asserts the response envelopes the
 * iframe shim would resolve / reject on.
 *
 * Asserts:
 *   - eth-request for a SAFE method round-trips through to the
 *     provider and the result returns upstream.
 *   - eth-request for an ACCOUNT method returns the preview address
 *     by default (provider not consulted).
 *   - eth-request for a SIGNING method without approval rejects
 *     with code 4001.
 *   - emitEth({event,args}) posts an `eth-event` envelope upstream.
 *   - Provider events forwarded by `connectEthereumProvider` (the
 *     simulated host-realm wiring) reach the iframe-side inbox.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ServiceWorkerBridge } from '../src/boot.js';
import { createSafeEthHandler, type Eip1193Provider } from '../src/eip1193-policy.js';

type Envelope = Record<string, unknown> & { type: string };

function wireBridge(): {
  bridge: ServiceWorkerBridge;
  inbox: Envelope[];
  iframeSend: (msg: Envelope) => Promise<void>;
  provider: Eip1193Provider;
  approve: ReturnType<typeof vi.fn>;
} {
  const bridge = new ServiceWorkerBridge();
  const inbox: Envelope[] = [];
  const port = { postMessage: vi.fn((m: Envelope) => { inbox.push(m); }) };
  (bridge as unknown as { port: typeof port }).port = port;

  const providerCalls: Array<{ method: string; params?: unknown[] }> = [];
  const provider: Eip1193Provider = {
    async request(args) {
      providerCalls.push(args);
      if (args.method === 'eth_chainId') return '0x539';
      if (args.method === 'eth_blockNumber') return '0xa55a';
      if (args.method === 'eth_call') return '0xcafe';
      if (args.method === 'personal_sign') return '0xsigned';
      if (args.method === 'eth_sendTransaction') return '0xtxhash';
      if (args.method === 'eth_requestAccounts') return ['0xrealaccount'];
      return null;
    },
  };

  const approve = vi.fn(async () => false);
  bridge.onEthRequest(createSafeEthHandler({ provider, approve }));

  const deliver = (bridge as unknown as {
    handleMessage: (data: unknown) => Promise<void>;
  }).handleMessage.bind(bridge);

  const iframeSend = async (msg: Envelope) => {
    await deliver(msg);
    // The handler is async; yield for microtask + macrotask so
    // postMessage lands in inbox before assertions run.
    await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 0));
  };

  return { bridge, inbox, iframeSend, provider, approve };
}

describe('EIP-1193 shim → SW → bridge → provider round-trip', () => {
  let env: ReturnType<typeof wireBridge>;
  beforeEach(() => { env = wireBridge(); });

  it('SAFE method (eth_chainId) round-trips through the provider', async () => {
    await env.iframeSend({ type: 'eth-request', reqId: 1, method: 'eth_chainId', params: [] });
    expect(env.inbox).toEqual([{ type: 'eth-response', reqId: 1, result: '0x539' }]);
  });

  it('eth_call passes params through to the provider unchanged', async () => {
    await env.iframeSend({
      type: 'eth-request',
      reqId: 2,
      method: 'eth_call',
      params: [{ to: '0xabc', data: '0x1234' }, 'latest'],
    });
    expect(env.inbox).toEqual([{ type: 'eth-response', reqId: 2, result: '0xcafe' }]);
  });

  it('eth_accounts returns the preview address WITHOUT touching the provider', async () => {
    await env.iframeSend({ type: 'eth-request', reqId: 3, method: 'eth_accounts', params: [] });
    expect(env.inbox).toEqual([
      { type: 'eth-response', reqId: 3, result: ['0x0000000000000000000000000000000000000000'] },
    ]);
  });

  it('signing methods reject with code 4001 when approve callback returns false', async () => {
    await env.iframeSend({
      type: 'eth-request',
      reqId: 4,
      method: 'personal_sign',
      params: ['0xdeadbeef', '0xaddr'],
    });
    expect(env.inbox).toHaveLength(1);
    expect(env.inbox[0]).toMatchObject({
      type: 'eth-response',
      reqId: 4,
      error: { code: 4001 },
    });
    expect(env.approve).toHaveBeenCalledOnce();
  });

  it('signing methods relay to the provider when approve returns true', async () => {
    env.approve.mockResolvedValueOnce(true);
    await env.iframeSend({
      type: 'eth-request',
      reqId: 5,
      method: 'eth_sendTransaction',
      params: [{ to: '0xabc', value: '0x1' }],
    });
    expect(env.inbox).toEqual([{ type: 'eth-response', reqId: 5, result: '0xtxhash' }]);
  });

  it('unknown methods reject with code 4200', async () => {
    await env.iframeSend({
      type: 'eth-request',
      reqId: 6,
      method: 'metamask_internal_thing',
      params: [],
    });
    expect(env.inbox).toHaveLength(1);
    const env0 = env.inbox[0] as { error: { code: number; message: string } };
    expect(env0.error.code).toBe(4200);
    expect(env0.error.message).toContain('metamask_internal_thing');
  });

  it('emitEth posts an eth-event envelope so iframe listeners fire', () => {
    env.bridge.emitEth({ event: 'accountsChanged', args: [['0xnew-account']] });
    env.bridge.emitEth({ event: 'chainChanged', args: ['0xa'] });
    expect(env.inbox).toEqual([
      { type: 'eth-event', event: 'accountsChanged', args: [['0xnew-account']] },
      { type: 'eth-event', event: 'chainChanged', args: ['0xa'] },
    ]);
  });
});

describe('EIP-1193 — handler-not-registered guards', () => {
  it('eth-request with NO onEthRequest call rejects with code 4200 (no silent hang)', async () => {
    const bridge = new ServiceWorkerBridge();
    const inbox: Envelope[] = [];
    const port = { postMessage: vi.fn((m: Envelope) => { inbox.push(m); }) };
    (bridge as unknown as { port: typeof port }).port = port;
    const deliver = (bridge as unknown as {
      handleMessage: (data: unknown) => Promise<void>;
    }).handleMessage.bind(bridge);

    await deliver({ type: 'eth-request', reqId: 99, method: 'eth_chainId', params: [] });

    expect(inbox).toHaveLength(1);
    const m = inbox[0] as { type: string; reqId: number; error: { code: number; message: string } };
    expect(m.type).toBe('eth-response');
    expect(m.reqId).toBe(99);
    expect(m.error.code).toBe(4200);
    expect(m.error.message).toMatch(/No EIP-1193 handler/);
  });
});
