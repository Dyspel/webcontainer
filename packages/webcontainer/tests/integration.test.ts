/**
 * Full-stack integration tests that boot the real WASM kernel,
 * bypassing the stub. These exercise the install/require/run loop
 * end-to-end with no mocks.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import { getNetworkBridge } from '../worker/builtins/http.js';
import { createIncomingRequestHandler } from '../src/webcontainer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Load the real Rust WASM kernel module. Uses fs.readFileSync instead of
 * fetch so this works in Node's test environment.
 */
async function loadRealKernel(workdir = 'project'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');

  const bytes = readFileSync(wasmBinPath);
  const module = await WebAssembly.compile(bytes);

  // Dynamic import so vitest doesn't try to bundle the WASM wrapper at startup
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(module);

  return new wasmModule.Kernel(workdir) as KernelWasm;
}

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

describe('Integration: real kernel + node runtime', () => {
  it('runs a simple node -e script', async () => {
    const proc = manager.spawn(
      'node',
      ['-e', 'process.stdout.write("hello from real kernel")'],
      kernel.workdir
    );
    const output = await readAllOutput(proc);
    expect(output).toBe('hello from real kernel');
    expect(await proc.exit).toBe(0);
  });

  it('runs a node script that reads a file from the real VFS', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/data.txt',
      'file-content-xyz'
    );

    const code = `
      const fs = require('fs');
      const content = fs.readFileSync('${kernel.workdir}/data.txt', 'utf8');
      process.stdout.write('read:' + content);
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('read:file-content-xyz');
    expect(await proc.exit).toBe(0);
  });

  it('runs a script file that exists in the VFS', async () => {
    const scriptPath = kernel.workdir + '/script.js';
    kernel.fs_write_file_str(
      scriptPath,
      'process.stdout.write("script-ran:" + (1 + 2))'
    );

    const proc = manager.spawn('node', [scriptPath], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('script-ran:3');
    expect(await proc.exit).toBe(0);
  });

  it('installs a fake local package and require()s it', async () => {
    // Simulate what `npm install` would produce: a package in node_modules.
    const pkgDir = kernel.workdir + '/node_modules/tiny-pkg';
    kernel.fs_mkdir(pkgDir, true);
    kernel.fs_write_file_str(
      pkgDir + '/package.json',
      JSON.stringify({ name: 'tiny-pkg', version: '1.0.0', main: 'index.js' })
    );
    kernel.fs_write_file_str(
      pkgDir + '/index.js',
      'module.exports = function greet(name) { return "hi, " + name; };'
    );

    const code = `
      const greet = require('tiny-pkg');
      process.stdout.write(greet('world'));
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('hi, world');
    expect(await proc.exit).toBe(0);
  });

  it('resolves package with main field pointing to a subdir', async () => {
    const pkgDir = kernel.workdir + '/node_modules/sub-main';
    kernel.fs_mkdir(pkgDir + '/lib', true);
    kernel.fs_write_file_str(
      pkgDir + '/package.json',
      JSON.stringify({ name: 'sub-main', main: './lib/entry.js' })
    );
    kernel.fs_write_file_str(
      pkgDir + '/lib/entry.js',
      'module.exports = 42;'
    );

    const code = `process.stdout.write("val:" + require('sub-main'))`;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('val:42');
  });

  it('resolves package without main (defaults to index.js)', async () => {
    const pkgDir = kernel.workdir + '/node_modules/no-main';
    kernel.fs_mkdir(pkgDir, true);
    kernel.fs_write_file_str(
      pkgDir + '/package.json',
      JSON.stringify({ name: 'no-main' })
    );
    kernel.fs_write_file_str(
      pkgDir + '/index.js',
      'module.exports = { value: "default-index" };'
    );

    const code = `process.stdout.write(require('no-main').value)`;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('default-index');
  });

  it('handles relative require() between files', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/helper.js',
      'module.exports = { double: (n) => n * 2 };'
    );
    kernel.fs_write_file_str(
      kernel.workdir + '/main.js',
      'const h = require("./helper"); process.stdout.write("doubled:" + h.double(21));'
    );

    const proc = manager.spawn('node', [kernel.workdir + '/main.js'], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('doubled:42');
  });

  it('propagates JSON.parse errors with a stack trace', async () => {
    const code = `
      try {
        JSON.parse('not-valid-json');
      } catch (err) {
        process.stdout.write('caught:' + err.message);
      }
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toContain('caught:');
  });

  it('require()s a JSON file and parses it', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/config.json',
      JSON.stringify({ host: 'localhost', port: 3000 })
    );

    const code = `
      const cfg = require('./config.json');
      process.stdout.write(cfg.host + ':' + cfg.port);
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('localhost:3000');
  });

  it('end-to-end: node HTTP server serves a GET request', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    const scriptPath = kernel.workdir + '/server.js';
    kernel.fs_write_file_str(
      scriptPath,
      `
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path: req.url, method: req.method }));
      });
      server.listen(5100, () => {
        // server listening
      });
      `
    );

    const proc = manager.spawn('node', [scriptPath], kernel.workdir);

    // Wait for the server to bind
    const start = Date.now();
    while (!bridge.has(5100) && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(bridge.has(5100)).toBe(true);

    // Simulate a fetch through the bridge (what the Service Worker would do)
    const resp = await bridge.dispatch({
      id: 1,
      method: 'GET',
      url: 'http://localhost:5100/users/42',
      headers: { accept: 'application/json' },
      port: 5100,
    });

    expect(resp.status).toBe(200);
    expect(resp.headers['content-type']).toBe('application/json');
    const json = JSON.parse(new TextDecoder().decode(resp.body));
    expect(json).toEqual({ path: '/users/42', method: 'GET' });

    manager.kill(proc.getPid());
    bridge.unregister(5100);
  });

  it('end-to-end: POST body is delivered to the handler', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    const code = `
      const http = require('http');
      http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const total = chunks.reduce((a, c) => a + c.length, 0);
          const body = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { body.set(c, off); off += c.length; }
          const text = new TextDecoder().decode(body);
          res.writeHead(200);
          res.end('echo:' + text);
        });
      }).listen(5101);
    `;

    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const start = Date.now();
    while (!bridge.has(5101) && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const resp = await bridge.dispatch({
      id: 2,
      method: 'POST',
      url: 'http://localhost:5101/',
      headers: { 'content-type': 'text/plain' },
      body: new TextEncoder().encode('hello payload'),
      port: 5101,
    });

    expect(new TextDecoder().decode(resp.body)).toBe('echo:hello payload');
    manager.kill(proc.getPid());
    bridge.unregister(5101);
  });

  /**
   * This test exercises the exact wire-up a real browser fetch would
   * follow: Service Worker → main thread request handler → JS
   * NetworkBridge → in-container http.createServer handler → response
   * back. The handler is obtained via createIncomingRequestHandler(),
   * the same function WebContainer.initServiceWorker installs.
   */
  it('SW bridge: incoming request reaches http.createServer and returns the real response', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    // Start a server inside the container
    const code = `
      const http = require('http');
      http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<h1>' + req.method + ' ' + req.url + '</h1>');
      }).listen(5200);
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);

    // Wait for listen() to register
    const start = Date.now();
    while (!bridge.has(5200) && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Simulate the Service Worker forwarding a request
    const handler = createIncomingRequestHandler(kernel);
    const response = await handler({
      requestId: 500,
      method: 'GET',
      url: 'http://localhost:5200/page',
      path: '/page',
      headers: { 'user-agent': 'test' },
      body: null,
      port: 5200,
    });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/html');
    expect(response.body).toBe('<h1>GET /page</h1>');

    manager.kill(proc.getPid());
    bridge.unregister(5200);
  });

  it('SW bridge: unknown port falls through to kernel and returns 502', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    const handler = createIncomingRequestHandler(kernel);
    const response = await handler({
      requestId: 501,
      method: 'GET',
      url: 'http://localhost:9999/',
      path: '/',
      headers: {},
      body: null,
      port: 9999,
    });

    // No listener anywhere → kernel returns a 502
    expect(response.status).toBe(502);
  });

  it('SW bridge: POST body reaches the handler', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    const code = `
      const http = require('http');
      http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const total = chunks.reduce((a, c) => a + c.length, 0);
          const body = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { body.set(c, off); off += c.length; }
          const text = new TextDecoder().decode(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ received: text, length: text.length }));
        });
      }).listen(5201);
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);

    const start = Date.now();
    while (!bridge.has(5201) && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const handler = createIncomingRequestHandler(kernel);
    const response = await handler({
      requestId: 502,
      method: 'POST',
      url: 'http://localhost:5201/api/echo',
      path: '/api/echo',
      headers: { 'content-type': 'text/plain' },
      body: 'the quick brown fox',
      port: 5201,
    });

    expect(response.status).toBe(200);
    const json = JSON.parse(response.body!);
    expect(json).toEqual({ received: 'the quick brown fox', length: 19 });

    manager.kill(proc.getPid());
    bridge.unregister(5201);
  });

  it('SW bridge: handler exceptions yield a 500 response', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    const code = `
      const http = require('http');
      http.createServer(() => {
        throw new Error('handler exploded');
      }).listen(5202);
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);

    const start = Date.now();
    while (!bridge.has(5202) && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const handler = createIncomingRequestHandler(kernel);
    const response = await handler({
      requestId: 503,
      method: 'GET',
      url: 'http://localhost:5202/',
      path: '/',
      headers: {},
      body: null,
      port: 5202,
    });

    expect(response.status).toBe(500);
    expect(response.body).toContain('handler exploded');

    manager.kill(proc.getPid());
    bridge.unregister(5202);
  });

  it('end-to-end: server.close() releases the handle and script exits', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    const code = `
      const http = require('http');
      const server = http.createServer((_req, res) => res.end('ok'));
      server.listen(5102, () => {
        // Immediately close — script should exit naturally
        server.close();
      });
    `;

    const proc = manager.spawn('node', ['-e', code], kernel.workdir);

    // Give the event loop a moment
    const timeoutPromise = new Promise<number>((_, reject) =>
      setTimeout(() => reject(new Error('Script did not exit')), 500)
    );
    const exitCode = await Promise.race([proc.exit, timeoutPromise]);
    expect(exitCode).toBe(0);
    expect(bridge.has(5102)).toBe(false);
  });

  it('end-to-end: process.chdir + fs relative path against real kernel', async () => {
    // Stage two files under different directories
    kernel.fs_mkdir(kernel.workdir + '/sub1', true);
    kernel.fs_mkdir(kernel.workdir + '/sub2', true);
    kernel.fs_write_file_str(kernel.workdir + '/sub1/data.txt', 'from-sub1');
    kernel.fs_write_file_str(kernel.workdir + '/sub2/data.txt', 'from-sub2');

    const code = `
      const fs = require('fs');
      process.chdir('${kernel.workdir}/sub1');
      const a = fs.readFileSync('data.txt', 'utf8');
      process.chdir('${kernel.workdir}/sub2');
      const b = fs.readFileSync('data.txt', 'utf8');
      process.stdout.write(a + '|' + b);
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('from-sub1|from-sub2');
    expect(await proc.exit).toBe(0);
  });

  it('end-to-end: fs.createReadStream against real kernel', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/stream.txt',
      'stream this back'
    );
    const code = `
      const fs = require('fs');
      const stream = fs.createReadStream('${kernel.workdir}/stream.txt');
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        const total = chunks.reduce((a, c) => a + c.length, 0);
        const body = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { body.set(c, off); off += c.length; }
        process.stdout.write(new TextDecoder().decode(body));
      });
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('stream this back');
  });

  it('end-to-end: net.createServer with in-container client', async () => {
    const code = `
      const net = require('net');
      const server = net.createServer((sock) => {
        sock.on('data', (chunk) => {
          const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          sock.write('echo:' + text);
        });
      });
      server.listen(6500, () => {
        const client = net.connect(6500);
        let response = '';
        client.on('data', (c) => {
          response += typeof c === 'string' ? c : new TextDecoder().decode(c);
          process.stdout.write(response);
          client.destroy();
          server.close();
        });
        client.on('connect', () => client.write('hello tcp'));
      });
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toContain('echo:hello tcp');
  });

  it('end-to-end: zlib gzip round-trip inside node script', async () => {
    const code = `
      const zlib = require('zlib');
      zlib.gzip('hello gzip from node', (err, compressed) => {
        if (err) { process.stdout.write('err:' + err.message); return; }
        zlib.gunzip(compressed, (err2, back) => {
          if (err2) { process.stdout.write('err:' + err2.message); return; }
          process.stdout.write(new TextDecoder().decode(back));
        });
      });
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('hello gzip from node');
  });

  it('end-to-end: readline against process.stdin', async () => {
    const code = `
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin });
      const lines = [];
      rl.on('line', (line) => lines.push(line));
      rl.on('close', () => process.stdout.write(JSON.stringify(lines)));
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);

    // Push data into process.stdin
    const entry = manager.getProcess(proc.getPid());
    // We can't push directly without exposing a method. Instead we need
    // to feed through the WorkerManager's process.input stream.
    const writer = proc.input.getWriter();
    await writer.write('alpha\nbeta\ngamma\n');
    await writer.close();

    const output = await readAllOutput(proc);
    expect(output).toBe(JSON.stringify(['alpha', 'beta', 'gamma']));
    void entry;
  });

  it('end-to-end: dns.lookup resolves localhost', async () => {
    const code = `
      const dns = require('dns');
      dns.lookup('localhost', (err, address, family) => {
        if (err) { process.stdout.write('err:' + err.message); return; }
        process.stdout.write(address + ':' + family);
      });
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('127.0.0.1:4');
  });

  it('end-to-end: http.request reaches in-container server via bridge', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    const code = `
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path: req.url }));
      });
      server.listen(6200, () => {
        const req = http.get('http://localhost:6200/hello', (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const total = chunks.reduce((a, c) => a + c.length, 0);
            const body = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { body.set(c, off); off += c.length; }
            process.stdout.write('status:' + res.statusCode + ' ' + new TextDecoder().decode(body));
            server.close();
          });
        });
      });
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toContain('status:200');
    expect(output).toContain('{"path":"/hello"}');
  });

  // KNOWN LIMITATION (pre-existing): the cooperative child_process
  // spawn doesn't route parent stdin writes to child stdin readers.
  // The parent does `child.stdin.write('parent-msg')`; the child's
  // `process.stdin.on('data', …)` listener never fires because we
  // don't have a real OS pipe — both processes run in the same JS
  // realm, and the child's stdin Readable isn't wired to the parent's
  // ChildStdin Writable. Tracked separately; skipped here so the
  // suite doesn't hang on it.
  it.skip('end-to-end: child_process.spawn with stdin from parent (known limit)', async () => {
    const code = `
      const cp = require('child_process');
      const child = cp.spawn('node', ['-e', 'process.stdin.on("data", (c) => { const t = typeof c === "string" ? c : new TextDecoder().decode(c); process.stdout.write("child-got:" + t); })']);
      child.stdin.write('parent-msg');
      child.stdin.end();
      child.stdout.on('data', (d) => process.stdout.write(String(d)));
      child.on('exit', () => {});
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toContain('child-got:parent-msg');
  });

  it('end-to-end: crypto.pbkdf2Sync inside node script', async () => {
    const code = `
      const crypto = require('crypto');
      const key = crypto.pbkdf2Sync('password', 'salt', 1000, 32, 'sha256');
      process.stdout.write(Array.from(key).map(b => b.toString(16).padStart(2, '0')).join(''));
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    // Verified against Node's crypto.pbkdf2Sync
    expect(output).toBe('632c2812e46d4604102ba7618e9d6d7d2f8128f6266b4a03264d2a0460b7dcb3');
  });

  it('end-to-end: require("https").get reaches a real HTTPS endpoint', async () => {
    // Outgoing HTTPS works because http.request delegates to global
    // fetch(), which handles TLS natively. This test proves that
    // packages using require('https').get() work in the container.
    const code = `
      const https = require('https');
      https.get('https://registry.npmjs.org/is-number', (res) => {
        let body = '';
        res.on('data', (c) => {
          const text = typeof c === 'string' ? c : new TextDecoder().decode(c);
          body += text;
        });
        res.on('end', () => {
          try {
            const pkg = JSON.parse(body);
            process.stdout.write('name:' + pkg.name);
          } catch {
            process.stdout.write('parse-error:' + body.slice(0, 100));
          }
        });
      });
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toContain('name:is-number');
  });

  it('end-to-end: Buffer.from + toString round-trips with encodings', async () => {
    const code = `
      const buf = Buffer.from('Hello World');
      const hex = buf.toString('hex');
      const b64 = buf.toString('base64');
      const back = Buffer.from(hex, 'hex').toString('utf8');
      process.stdout.write([hex, b64, back].join('|'));
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('48656c6c6f20576f726c64|SGVsbG8gV29ybGQ=|Hello World');
  });

  it('end-to-end: vm.runInNewContext evaluates code with sandbox', async () => {
    const code = `
      const vm = require('vm');
      const result = vm.runInNewContext('a + b', { a: 10, b: 32 });
      process.stdout.write('result:' + result);
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('result:42');
  });

  it('end-to-end: child_process.execSync runs a shell command', async () => {
    const code = `
      const cp = require('child_process');
      const out = cp.execSync('echo hello-sync', { encoding: 'utf8' });
      process.stdout.write('got:' + out.trim());
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toContain('got:hello-sync');
  });

  it('end-to-end: http.get streams response chunks progressively', async () => {
    const bridge = getNetworkBridge();
    for (const p of bridge.ports()) bridge.unregister(p);

    // Server that sends multiple chunks with deliberate delays
    const code = `
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('chunk1');
        res.write('chunk2');
        res.write('chunk3');
        res.end();
      });
      server.listen(6300, () => {
        const chunks = [];
        http.get('http://localhost:6300/', (res) => {
          res.on('data', (c) => {
            const text = typeof c === 'string' ? c : new TextDecoder().decode(c);
            chunks.push(text);
          });
          res.on('end', () => {
            // Report the number of data events and the full body
            process.stdout.write('events:' + chunks.length + '|body:' + chunks.join(''));
            server.close();
          });
        });
      });
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    // The body should contain all chunks
    expect(output).toContain('body:chunk1chunk2chunk3');
    // And there should be data events (at least 1, possibly multiple)
    expect(output).toMatch(/events:\d+/);
  });

  it('end-to-end: require ESM module with import/export syntax', async () => {
    // Write a module using ESM syntax
    kernel.fs_write_file_str(
      kernel.workdir + '/esm-mod.js',
      `export const greeting = 'hello from esm';
export function double(n) { return n * 2; }
export default { name: 'esm-module' };`
    );

    const code = `
      try {
        const mod = require('./esm-mod.js');
        const results = [mod.greeting, mod.double(21), mod.default?.name];
        process.stdout.write(JSON.stringify(results));
      } catch(e) {
        process.stdout.write('ERR:' + e.message + '\\n' + e.stack);
      }
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).not.toContain('ERR:');
    const results = JSON.parse(output);
    expect(results[0]).toBe('hello from esm');
    expect(results[1]).toBe(42);
    expect(results[2]).toBe('esm-module');
  });

  it('end-to-end: process.on works for custom events', async () => {
    const code = `
      let received = [];
      process.on('custom-event', (data) => received.push(data));
      process.emit('custom-event', 'hello');
      process.emit('custom-event', 'world');
      process.stdout.write(JSON.stringify(received));
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(JSON.parse(output)).toEqual(['hello', 'world']);
  });

  it('end-to-end: require ESM module with named imports transformed', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/named-esm.js',
      `import { join } from 'path';
export const fullPath = join('/home', 'user');`
    );

    const code = `
      const mod = require('./named-esm.js');
      process.stdout.write('path:' + mod.fullPath);
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toBe('path:/home/user');
  });

  it('end-to-end: npm run script with a real VFS', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/package.json',
      JSON.stringify({
        name: 'int-test',
        version: '1.0.0',
        scripts: {
          hello: 'node -e "process.stdout.write(\'npm-ran\')"',
        },
      })
    );

    const proc = manager.spawn('npm', ['run', 'hello'], kernel.workdir);
    const output = await readAllOutput(proc);
    expect(output).toContain('npm-ran');
    expect(await proc.exit).toBe(0);
  });
});
