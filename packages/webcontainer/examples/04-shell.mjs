// Run shell command lines with jsh, the container's shell: pipes, &&,
// variables and globs.
//
//   node node_modules/@dyspel/webcontainer/examples/04-shell.mjs
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.fs.writeFile('fruit.txt', 'pear\napple\npear\nfig\n');
await container.fs.writeFile('a.js', '');
await container.fs.writeFile('b.js', '');

async function sh(line) {
  console.log(`$ ${line}`);
  const proc = await container.spawn('jsh', ['-c', line]);
  proc.output.pipeTo(new WritableStream({ write: (text) => process.stdout.write(text.replace(/\r\n/g, '\n')) }));
  return proc.exit;
}

await sh('cat fruit.txt | sort | uniq -c');
await sh('ls *.js && echo "home is $HOME"');
await sh('grep -c pear fruit.txt && grep -n "^f" fruit.txt');
await sh('node -v && npm -v');
