// Run an HTTP server inside the container and call it from your Node process.
// startNodePreviewServer() gives each port a server listens on in the
// container a real port on this machine.
//
//   node node_modules/@dyspel/webcontainer/examples/07-server.mjs
import { WebContainer } from '@dyspel/webcontainer';
import { startNodePreviewServer } from '@dyspel/webcontainer/node';

const container = await WebContainer.boot();
await container.mount({
  'server.js': {
    file: { contents: 'require("http").createServer((req, res) => res.end("hello from " + req.url)).listen(3000)' },
  },
});

// Port 0: let the OS pick a free host port for each container port.
const preview = startNodePreviewServer(container, { mapPort: () => 0 });
const ready = new Promise((resolve) => container.on('server-ready', (port) => resolve(port)));

const server = await container.spawn('node', ['server.js']);
const port = await ready;
await new Promise((resolve) => setTimeout(resolve, 100));   // the host listener binds right after

const { url } = preview.listeners.get(port);
console.log(`container port ${port} is ${url}`);
console.log(await (await fetch(new URL('/api', url))).text());   // hello from /api

server.kill();
await preview.close();
await container.teardown();
