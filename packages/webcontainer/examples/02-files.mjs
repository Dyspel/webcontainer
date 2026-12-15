// The container's filesystem: write, read, list and remove files, then run them.
// container.fs is a promise-based subset of node:fs/promises; relative paths
// start at container.workdir (/home/project).
//
//   node node_modules/@dyspel/webcontainer/examples/02-files.mjs
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();

await container.fs.mkdir('src/utils', { recursive: true });
await container.fs.writeFile('src/utils/greet.js', 'module.exports = (name) => `Hello, ${name}!`;');
await container.fs.writeFile('src/main.js', 'console.log(require("./utils/greet")("files"));');

const entries = await container.fs.readdir('src', { withFileTypes: true });
console.log('src contains', entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)));

console.log('greet.js reads', JSON.stringify(await container.fs.readFile('src/utils/greet.js', 'utf-8')));

const proc = await container.spawn('node', ['src/main.js']);
proc.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
await proc.exit;

await container.fs.rm('src/utils', { recursive: true });
console.log('after rm, src contains', await container.fs.readdir('src'));
