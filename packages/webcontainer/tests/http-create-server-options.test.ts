/** `createServer(options, handler)`: the options were taken for the handler. */
import { describe, it, expect } from 'vitest';
import { createHttpModule, createHttpsModule, getNetworkBridge } from '../worker/builtins/http.js';

const http = createHttpModule({ addHandle() {}, removeHandle() {} } as never);

describe('createServer arguments', () => {
  it.each([
    ['http', http, { keepAlive: true }],
    ['https', createHttpsModule(http), { key: 'k', cert: 'c' }],
  ])('%s.createServer(options, handler) answers requests', async (_name, mod, options) => {
    const server = mod.createServer(options, (_req, res) => { res.end('answered'); });
    await new Promise<void>((done) => { server.listen(0, done); });
    const { port } = server.address() as { port: number };
    try {
      const resp = await getNetworkBridge().dispatch({ id: 1, method: 'GET', url: '/', headers: {}, port });
      expect([resp.status, new TextDecoder().decode(resp.body)]).toEqual([200, 'answered']);
    } finally { server.close(); }
  });
});
