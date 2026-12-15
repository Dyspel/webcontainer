// Export part of the filesystem, as the same tree format mount() takes.
//
//   node node_modules/@dyspel/webcontainer/examples/08-export.mjs
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.mount({ src: { directory: { 'a.txt': { file: { contents: 'A' } } } } });

// 'binary' and 'zip' are the other formats.
const tree = await container.export('src', { format: 'json' });
for (const [name, node] of Object.entries(tree)) console.log(`${name}: ${node.file.contents}`);   // a.txt: A
