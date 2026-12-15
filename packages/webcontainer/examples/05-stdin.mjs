// Write to a process's standard input.
//
//   node node_modules/@dyspel/webcontainer/examples/05-stdin.mjs
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.fs.writeFile('ask.js', `
  process.stdin.once('data', (data) => {
    console.log('you typed: ' + String(data).trim());
    process.exit(0);
  });
`);

const proc = await container.spawn('node', ['ask.js']);
proc.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));

const input = proc.input.getWriter();
await input.write('hello\n');
console.log('exit code', await proc.exit);
