#!/usr/bin/env node
// Load EVERY sampled package in the host's real Node, from the same fixture
// directory, sandboxed (bwrap: read-only fs, no network). require() first,
// import() as fallback - the same leniency the harness gives this runtime.
// usage: node differential.mjs <sample.json> <fixturesRoot> <outdir> [parallel]
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
const [samplePath, root, out, parS] = process.argv.slice(2);
const sample = JSON.parse(readFileSync(samplePath, 'utf8'));
const PAR = Number(parS ?? 8);
const PROBE = `const P=process.argv[1];let ok=false,err='';try{const m=require(P);ok=m!=null;if(!ok)err='null export';}catch(e){err=String(e&&e.message||e).split('\\n')[0];}
if(ok){console.log('@@NODE-OK require');process.exit(0);}
import(P).then(()=>{console.log('@@NODE-OK import');process.exit(0);},e=>{console.log('@@NODE-FAIL '+err+' || '+String(e&&e.message||e).split('\\n')[0]);process.exit(1);});`;
function probe(e) {
  return new Promise((resolve) => {
    const cwd = join(root, e.slug);
    const ch = spawn('bwrap', ['--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-net', '--tmpfs', '/tmp', '--chdir', cwd,
      process.execPath, '-e', PROBE, e.pkg], { stdio: ['ignore', 'pipe', 'pipe'] });
    let o = '', done = false;
    const fin = (r) => { if (!done) { done = true; clearTimeout(t); resolve({ pkg: e.pkg, ...r }); } };
    const t = setTimeout(() => { ch.kill('SIGKILL'); fin({ node: 'hang' }); }, 30000);
    ch.stdout.on('data', (d) => { if (o.length < 200000) o += d; });
    ch.stderr.on('data', () => {});
    ch.on('close', (code) => {
      const ok = /@@NODE-OK (\w+)/.exec(o), fail = /@@NODE-FAIL (.*)/.exec(o);
      if (ok) fin({ node: 'ok', via: ok[1] });
      else fin({ node: 'fail', nodeErr: (fail ? fail[1] : `exit ${code} without marker`).slice(0, 240) });
    });
  });
}
const res = []; let next = 0;
await Promise.all(Array.from({ length: PAR }, async () => { while (next < sample.length) { const e = sample[next++]; res.push(await probe(e)); } }));
writeFileSync(join(out, 'node-differential.json'), JSON.stringify(res));
const c = {}; for (const r of res) c[r.node] = (c[r.node] ?? 0) + 1;
console.log(JSON.stringify({ n: res.length, ...c }));
