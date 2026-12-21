// node --expose-gc heap-per-op.mjs <kind> <n> — heap retained per operation, after GC.
// HEAP_SNAPSHOTS=1 also writes before.heapsnapshot and after.heapsnapshot;
// compare them with heap-diff.py, and trace what holds an object type with
// heap-retainers.py (e.g. `python3 heap-retainers.py after.heapsnapshot WritableState`).
import { bootNode } from '@dyspel/webcontainer/node';
import { createContainerTools } from '@dyspel/webcontainer';
const [kind, n = '1500'] = process.argv.slice(2);
const c = await bootNode();
const t = createContainerTools(c);
await c.fs.mkdir('src', { recursive: true });
for (let i = 0; i < 20; i++) await c.fs.writeFile(`src/f${i}.js`, `export const x = ${i};\n`.repeat(20));
const ops = {
  exec: (i) => t.call('exec', { command: `node -e "console.log(${i})"` }),
  rawexec: (i) => c.exec('node', ['-e', `console.log(${i})`]),
  shellexec: (i) => c.exec(`node -e "console.log(${i})"`),
  echo: (i) => c.exec(`echo ${i}`),
  spawn: async (i) => { const p = await c.spawn('node', ['-e', `console.log(${i})`]); p.output.pipeTo(new WritableStream()); await p.exit; },
  write: (i) => t.call('write_file', { path: `src/w${i % 30}.js`, content: `export const w = ${i};\n` }),
  read: (i) => t.call('read_file', { path: `src/f${i % 20}.js` }),
  search: () => t.call('search', { query: 'export', path: 'src' }),
  snap: async (i) => { const r = await t.call('snapshot', {}); await t.call('delete_snapshot', { id: r.structuredContent.id }); },
};
const gcHeap = () => { for (let k = 0; k < 4; k++) globalThis.gc(); return process.memoryUsage().heapUsed / 1048576; };
for (let i = 0; i < 100; i++) await ops[kind](i);   // warm up
const h0 = gcHeap(); const t0 = Date.now();
const { writeHeapSnapshot } = await import('node:v8');
if (process.env.HEAP_SNAPSHOTS) writeHeapSnapshot('before.heapsnapshot');
for (let i = 0; i < Number(n); i++) await ops[kind](i);
const h1 = gcHeap();
if (process.env.HEAP_SNAPSHOTS) writeHeapSnapshot('after.heapsnapshot');
console.log(JSON.stringify({ kind, n: Number(n), heapBeforeMB: Math.round(h0), heapAfterMB: Math.round(h1), kbPerOp: Math.round(((h1 - h0) * 1024) / Number(n)), seconds: Math.round((Date.now() - t0) / 1000) }));
t.dispose(); process.exit(0);
