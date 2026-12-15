// Watch a file for changes.
//
//   node node_modules/@dyspel/webcontainer/examples/06-watch.mjs
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.fs.writeFile('notes.txt', 'v1');

const watcher = container.fs.watch('notes.txt', (event, filename) => console.log(event, filename));
await container.fs.writeFile('notes.txt', 'v2');   // → change notes.txt

await new Promise((resolve) => setTimeout(resolve, 200));
watcher.close();
await container.teardown();
