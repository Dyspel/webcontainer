/**
 * EIP-1193 trust-policy helper unit tests.
 *
 * Pins the three buckets:
 *   - SAFE methods relay transparently.
 *   - SIGNING methods require the approve callback to resolve true.
 *   - ACCOUNT methods return preview address by default; opt-in to
 *     real address via exposeRealAccount.
 *   - Unknown methods reject with code 4200.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  createSafeEthHandler,
  SAFE_ETH_METHODS,
  SIGNING_ETH_METHODS,
  ACCOUNT_METHODS,
  type Eip1193Provider,
} from '../src/eip1193-policy.js';

function makeMockProvider(): { provider: Eip1193Provider; calls: Array<{ method: string; params?: unknown[] }> } {
  const calls: Array<{ method: string; params?: unknown[] }> = [];
  const provider: Eip1193Provider = {
    async request(args) {
      calls.push(args);
      // Canned responses.
      if (args.method === 'eth_chainId') return '0x1';
      if (args.method === 'eth_blockNumber') return '0x100';
      if (args.method === 'eth_accounts') return ['0xreal-account'];
      if (args.method === 'eth_requestAccounts') return ['0xreal-account'];
      if (args.method === 'personal_sign') return '0xsignature';
      if (args.method === 'eth_sendTransaction') return '0xtxhash';
      return null;
    },
  };
  return { provider, calls };
}

describe('createSafeEthHandler — read-only methods', () => {
  it('relays SAFE_ETH_METHODS to the provider transparently', async () => {
    const { provider, calls } = makeMockProvider();
    const handler = createSafeEthHandler({ provider });

    const chainId = await handler({ reqId: 1, method: 'eth_chainId', params: [] });
    expect(chainId).toBe('0x1');

    const block = await handler({ reqId: 2, method: 'eth_blockNumber', params: [] });
    expect(block).toBe('0x100');

    expect(calls.map((c) => c.method)).toEqual(['eth_chainId', 'eth_blockNumber']);
  });

  it('SAFE_ETH_METHODS covers the canonical read-only set', () => {
    for (const m of ['eth_chainId', 'eth_call', 'eth_getBalance', 'eth_getLogs', 'net_version']) {
      expect(SAFE_ETH_METHODS.has(m), `${m} should be in SAFE_ETH_METHODS`).toBe(true);
    }
  });
});

describe('createSafeEthHandler — account methods', () => {
  it('eth_accounts returns the preview address by default (does NOT reach the provider)', async () => {
    const { provider, calls } = makeMockProvider();
    const handler = createSafeEthHandler({ provider });
    const accounts = await handler({ reqId: 1, method: 'eth_accounts', params: [] });
    expect(accounts).toEqual(['0x0000000000000000000000000000000000000000']);
    expect(calls).toEqual([]); // provider never consulted
  });

  it('honors custom previewAccount', async () => {
    const { provider } = makeMockProvider();
    const handler = createSafeEthHandler({
      provider,
      previewAccount: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    });
    const accounts = await handler({ reqId: 1, method: 'eth_accounts', params: [] });
    expect(accounts).toEqual(['0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef']);
  });

  it('with exposeRealAccount=true, account methods relay to the provider', async () => {
    const { provider, calls } = makeMockProvider();
    const handler = createSafeEthHandler({ provider, exposeRealAccount: true });
    const accounts = await handler({ reqId: 1, method: 'eth_requestAccounts', params: [] });
    expect(accounts).toEqual(['0xreal-account']);
    expect(calls).toEqual([{ method: 'eth_requestAccounts', params: [] }]);
  });
});

describe('createSafeEthHandler — signing methods', () => {
  it('SIGNING_ETH_METHODS covers the canonical write/sign set', () => {
    for (const m of ['eth_sendTransaction', 'personal_sign', 'eth_signTypedData_v4', 'wallet_switchEthereumChain']) {
      expect(SIGNING_ETH_METHODS.has(m), `${m} should be in SIGNING_ETH_METHODS`).toBe(true);
    }
  });

  it('rejects with code 4001 when approve returns false (default)', async () => {
    const { provider, calls } = makeMockProvider();
    const handler = createSafeEthHandler({ provider });
    await expect(
      handler({ reqId: 1, method: 'eth_sendTransaction', params: [{ to: '0xabc', value: '0x1' }] }),
    ).rejects.toMatchObject({ code: 4001, message: 'User rejected the request' });
    expect(calls).toEqual([]); // provider never consulted
  });

  it('relays when approve returns true', async () => {
    const { provider, calls } = makeMockProvider();
    const approve = vi.fn(async () => true);
    const handler = createSafeEthHandler({ provider, approve });
    const sig = await handler({ reqId: 1, method: 'personal_sign', params: ['0x...', '0xaddr'] });
    expect(sig).toBe('0xsignature');
    expect(approve).toHaveBeenCalledOnce();
    expect(approve.mock.calls[0][0]).toEqual({ reqId: 1, method: 'personal_sign', params: ['0x...', '0xaddr'] });
    expect(calls).toEqual([{ method: 'personal_sign', params: ['0x...', '0xaddr'] }]);
  });

  it('rejects 4001 when approve callback throws (treat exception as denial)', async () => {
    const { provider } = makeMockProvider();
    const approve = vi.fn(async () => { throw new Error('modal closed'); });
    const handler = createSafeEthHandler({ provider, approve });
    await expect(
      handler({ reqId: 1, method: 'eth_sendTransaction', params: [{}] }),
    ).rejects.toMatchObject({ code: 4001 });
  });
});

describe('createSafeEthHandler — unknown methods', () => {
  it('rejects unknown methods with code 4200', async () => {
    const { provider } = makeMockProvider();
    const handler = createSafeEthHandler({ provider });
    await expect(
      handler({ reqId: 1, method: 'metamask_doSomethingSketchy', params: [] }),
    ).rejects.toMatchObject({
      code: 4200,
      message: expect.stringContaining('metamask_doSomethingSketchy'),
    });
  });

  it('ACCOUNT_METHODS is a discrete set from SAFE/SIGNING (no overlap)', () => {
    for (const m of ACCOUNT_METHODS) {
      expect(SAFE_ETH_METHODS.has(m), `${m} should NOT be in SAFE_ETH_METHODS (it goes through preview)`).toBe(false);
      expect(SIGNING_ETH_METHODS.has(m), `${m} should NOT be in SIGNING_ETH_METHODS`).toBe(false);
    }
  });
});
