// Boot a container, put a file in it, and run it with Node.js inside the container.
//
//   node node_modules/@dyspel/webcontainer/examples/01-hello.mjs
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();

await container.mount({
  'index.js': { file: { contents: 'console.log("Hello from WebContainer!")' } },
});

const proc = await container.spawn('node', ['index.js']);
proc.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
console.log('exit code', await proc.exit);
