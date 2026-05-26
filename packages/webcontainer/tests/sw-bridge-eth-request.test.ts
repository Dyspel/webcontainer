/**
 * ServiceWorkerBridge EIP-1193 request routing.
 *
 * Pairs with `sw-bridge-ws-upgrade.test.ts` (the existing bridge
 * test). Pins the main-thread side of the iframe-side `ethereum`
 * shim flow:
 *   shim → SW → mainPort → bridge.handleMessage → ethHandler →
 *   bridge posts eth-response → SW → shim resolves the Promise.
 *
 * Specifically asserts:
 *   1. `eth-request` invokes the registered handler with
 *      `{ reqId, method, params }`.
 *   2. The handler's resolved value lands as
 *      `{ type: 'eth-response', reqId, result }`.
 *   3. A handler that throws an EIP-1193-shaped error
 *      (`{ code, message, data? }`) preserves all three fields
 *      in the upstream `eth-response.error`.
 *   4. A handler that throws an arbitrary `Error` wraps as
 *      code 4001 (user-rejected) — the canonical cancel path.
 *   5. With NO handler registered, eth-request rejects with
 *      code 4200 (unsupported method) — silent hang is forbidden.
 *   6. `emitEth({event,args})` posts an `eth-event` envelope
 *      upstream so iframe listeners fire.
 */
import { describe, it, expect, vi } from 'vitest';
import { ServiceWorkerBridge, type EthRequest } from '../src/boot.js';

function bridgeWithMockPort(): {
  bridge: ServiceWorkerBridge;
  port: { postMessage: ReturnType<typeof vi.fn>; sent: unknown[] };
  deliver: (msg: unknown) => Promise<void>;
} {
  const bridge = new ServiceWorkerBridge();
  const sent: unknown[] = [];
  const port = {
    postMessage: vi.fn((msg: unknown) => { sent.push(msg); }),
    sent,
  };
  (bridge as unknown as { port: typeof port }).port = port;
  const handle = (bridge as unknown as {
    handleMessage: (data: unknown) => Promise<void>;
  }).handleMessage.bind(bridge);
  return { bridge, port, deliver: handle };
}

describe('ServiceWorkerBridge — EIP-1193 eth-request routing', () => {
  it('eth-request invokes handler with { reqId, method, params } and posts eth-response with result', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    const handler = vi.fn(async (req: EthRequest) => {
      if (req.method === 'eth_chainId') return '0x1';
      return undefined;
    });
    bridge.onEthRequest(handler);

    await deliver({ type: 'eth-request', reqId: 17, method: 'eth_chainId', params: [] });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0]).toEqual({ reqId: 17, method: 'eth_chainId', params: [] });
    expect(port.sent).toEqual([
      { type: 'eth-response', reqId: 17, result: '0x1' },
    ]);
  });

  it('forwards params through to the handler verbatim', async () => {
    const { bridge, deliver } = bridgeWithMockPort();
    const handler = vi.fn(async () => '0xdeadbeef');
    bridge.onEthRequest(handler);

    await deliver({
      type: 'eth-request',
      reqId: 18,
      method: 'eth_call',
      params: [{ to: '0xabc', data: '0x123' }, 'latest'],
    });

    expect(handler.mock.calls[0][0].params).toEqual([
      { to: '0xabc', data: '0x123' },
      'latest',
    ]);
  });

  it('preserves EIP-1193 error shape ({ code, message, data }) when handler throws one', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    bridge.onEthRequest(async () => {
      throw { code: 4001, message: 'User rejected the request', data: { reason: 'modal-cancelled' } };
    });

    await deliver({ type: 'eth-request', reqId: 19, method: 'eth_sendTransaction', params: [{}] });

    expect(port.sent).toEqual([
      {
        type: 'eth-response',
        reqId: 19,
        error: { code: 4001, message: 'User rejected the request', data: { reason: 'modal-cancelled' } },
      },
    ]);
  });

  it('wraps a plain Error throw as code 4001 (user-rejected default) preserving the message', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    bridge.onEthRequest(async () => { throw new Error('approval timed out'); });

    await deliver({ type: 'eth-request', reqId: 20, method: 'personal_sign', params: ['0x...', '0xaddr'] });

    expect(port.sent).toEqual([
      { type: 'eth-response', reqId: 20, error: { code: 4001, message: 'approval timed out' } },
    ]);
  });

  it('eth-request with NO handler registered rejects with code 4200 (silent hang forbidden)', async () => {
    const { port, deliver } = bridgeWithMockPort();
    // Do NOT call bridge.onEthRequest.
    await deliver({ type: 'eth-request', reqId: 21, method: 'eth_accounts', params: [] });

    expect(port.sent).toHaveLength(1);
    const env = port.sent[0] as { type: string; reqId: number; error: { code: number; message: string } };
    expect(env.type).toBe('eth-response');
    expect(env.reqId).toBe(21);
    expect(env.error.code).toBe(4200);
    expect(env.error.message).toMatch(/No EIP-1193 handler registered/);
  });

  it('emitEth posts an eth-event envelope with event name + args', () => {
    const { bridge, port } = bridgeWithMockPort();
    bridge.emitEth({ event: 'accountsChanged', args: [['0xaaa', '0xbbb']] });
    bridge.emitEth({ event: 'chainChanged', args: ['0x89'] });

    expect(port.sent).toEqual([
      { type: 'eth-event', event: 'accountsChanged', args: [['0xaaa', '0xbbb']] },
      { type: 'eth-event', event: 'chainChanged', args: ['0x89'] },
    ]);
  });

  it('multiple in-flight eth-requests resolve independently by reqId', async () => {
    const { bridge, port, deliver } = bridgeWithMockPort();
    const handler = vi.fn(async (req: EthRequest) => {
      if (req.method === 'A') return 'result-A';
      if (req.method === 'B') return 'result-B';
    });
    bridge.onEthRequest(handler);

    await deliver({ type: 'eth-request', reqId: 30, method: 'A', params: [] });
    await deliver({ type: 'eth-request', reqId: 31, method: 'B', params: [] });

    expect(port.sent).toEqual([
      { type: 'eth-response', reqId: 30, result: 'result-A' },
      { type: 'eth-response', reqId: 31, result: 'result-B' },
    ]);
  });
});
