import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
const MANIFEST = '/home/binyu/Desktop/webcontainer/webcontainer-oss/.claude/worktrees/mega-matrix-tasks/packages/webcontainer/tests/fixtures/npm-manifest-1m-top100k.json';
const DEST = '/data2/top100-fixtures-peer';
const WORKERS = Number(process.env.WORKERS || 96);
const ENTRIES = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const hyd = new Set(readdirSync(DEST));
const todo = ENTRIES.filter(e => !hyd.has(e.slug));
console.log(`[npm-hyd] ${todo.length} packages to hydrate, ${WORKERS} workers`);
let cursor = 0, ok = 0, fail = 0, done = 0;
const start = Date.now();
function progress() {
  const elapsed = (Date.now() - start) / 1000;
  const rate = done / elapsed;
  const eta = (todo.length - done) / rate / 60;
  process.stdout.write(`\r[npm-hyd] ${done}/${todo.length} (${(done/todo.length*100).toFixed(1)}%) - ${ok} ok - ${fail} fail - ${rate.toFixed(1)}/s - ETA ${eta.toFixed(0)}m   `);
}
function spawnOne() {
  if (cursor >= todo.length) return null;
  const e = todo[cursor++];
  const dir = `${DEST}/${e.slug}`;
  try { mkdirSync(dir, { recursive: true }); } catch {}
  try {
    writeFileSync(`${dir}/package.json`, JSON.stringify({ name: e.slug, version: '1.0.0', private: true, dependencies: { [e.pkg]: '*' } }));
  } catch { fail++; done++; return Promise.resolve(); }
  return new Promise(res => {
    const child = spawn('npm', ['install', '--no-audit', '--no-fund', '--silent'], { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] });
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 25000);
    child.on('exit', () => {
      clearTimeout(t);
      const probe = `${dir}/node_modules/${e.pkg}/package.json`;
      if (existsSync(probe)) ok++;
      else fail++;
      done++;
      if (done % 50 === 0) progress();
      res();
    });
    child.on('error', () => {
      clearTimeout(t);
      fail++;
      done++;
      res();
    });
  });
}
async function worker() {
  while (true) {
    const p = spawnOne();
    if (!p) break;
    await p;
  }
}
Promise.all(Array.from({ length: WORKERS }, worker)).then(() => {
  progress();
  console.log(`\n[npm-hyd] DONE: ${ok} ok / ${fail} fail in ${((Date.now()-start)/60000).toFixed(1)}m`);
});
