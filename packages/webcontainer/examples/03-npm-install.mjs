// Install a package from the npm registry inside the container and use it.
// Needs network access.
//
//   node node_modules/@dyspel/webcontainer/examples/03-npm-install.mjs
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.mount({
  'package.json': { file: { contents: JSON.stringify({ name: 'demo', dependencies: { ms: '^2.1.3' } }) } },
});

const install = await container.spawn('npm', ['install']);
install.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
if ((await install.exit) !== 0) throw new Error('npm install failed');

const run = await container.spawn('node', ['-e', 'console.log(require("ms")("2 days"))']);
run.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
await run.exit;
