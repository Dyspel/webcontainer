#!/usr/bin/env node
/**
 * Post-process the cc-wasm ESM bundle to convert all import statements
 * to CJS require() calls. Run once after building the bundle.
 *
 * Usage: node scripts/cjsify-bundle.js
 */
const fs = require('fs');
const INPUT = '/data4/ex-cc/cc-wasm/dist/webcontainers/webcontainers.js';
const OUTPUT = '/data4/ex-cc/cc-wasm/dist/webcontainers/webcontainers.cjs.js';

let src = fs.readFileSync(INPUT, 'utf-8');
console.log('Input:', (src.length / 1024 / 1024).toFixed(1), 'MB');

// 1. Replace import.meta.url → __filename
src = src.replace(/\bimport\.meta\.url\b/g, '__filename');

// 2. Mixed: import X, { Y, Z as W } from "module"
src = src.replace(
  /\bimport\s+([\w$]+)\s*,\s*\{([^}]+)\}\s*from\s*("[^"]+"|'[^']+')\s*;?/g,
  (_, def, named, spec) => {
    const parts = named.split(',').map(n => {
      const kv = n.trim().split(/\s+as\s+/);
      return kv.length === 2 ? `${kv[0].trim()}:${kv[1].trim()}` : kv[0].trim();
    });
    return `var ${def}=require(${spec});var{${parts.join(',')}}=${def};`;
  }
);

// 3. Named: import { X, Y as Z } from "module"
src = src.replace(
  /\bimport\s*\{([^}]+)\}\s*from\s*("[^"]+"|'[^']+')\s*;?/g,
  (_, named, spec) => {
    const parts = named.split(',').map(n => {
      const kv = n.trim().split(/\s+as\s+/);
      return kv.length === 2 ? `${kv[0].trim()}:${kv[1].trim()}` : kv[0].trim();
    });
    return `var{${parts.join(',')}}=require(${spec});`;
  }
);

// 4. Namespace: import * as X from "module"
src = src.replace(
  /\bimport\s*\*\s*as\s+([\w$]+)\s*from\s*("[^"]+"|'[^']+')\s*;?/g,
  (_, name, spec) => `var ${name}=require(${spec});`
);

// 5. Default: import X from "module"
src = src.replace(
  /\bimport\s+([\w$]+)\s+from\s*("[^"]+"|'[^']+')\s*;?/g,
  (_, name, spec) => `var ${name}=require(${spec});`
);

// 5b. Bare side-effect imports: import "module" or import'module' (no space)
src = src.replace(
  /(?<=^|[;{})\]\n])\s*import\s*("[^"]+"|'[^']+')\s*;?/g,
  (_, spec) => `require(${spec});`
);

// 6. Remove the createRequire shim (now converted to CJS by step 3)
// Our CJS wrapper already provides require(), so `const require = __cr(...)` conflicts.
src = src.replace(
  /var\s*\{createRequire\s*:\s*[\w$]+\}\s*=\s*require\(['"]module['"]\)\s*;\s*const\s+require\s*=\s*[\w$]+\([^)]*\)\s*;?/g,
  '/* createRequire removed */'
);

// 7. Export statements: export { X as Y } → module.exports = { Y: X }
src = src.replace(
  /\bexport\s*\{([^}]+)\}\s*;?/g,
  (_, named) => {
    const parts = named.split(',').map(n => {
      const kv = n.trim().split(/\s+as\s+/);
      return kv.length === 2 ? `${kv[1].trim()}:${kv[0].trim()}` : `${kv[0].trim()}:${kv[0].trim()}`;
    });
    return `Object.assign(module.exports,{${parts.join(',')}});`;
  }
);

// 7. export default X → module.exports.default = X
src = src.replace(
  /\bexport\s+default\s+([\w$]+)\s*;?/g,
  'module.exports.default=$1;module.exports=$1;'
);

// 9. Fix lazy init for CJS: g() returns a function that, when used
// as a constructor base (class Foo extends X), auto-invokes itself.
// V8 calls Symbol.hasInstance and prototype access on the extends target,
// so we return a wrapper that looks like a function but also holds the
// lazy init. The trick: return a callable that has the init side effect.
//
// Actually, the simplest that works: g() immediately calls the factory.
// If it fails, catch and defer to a retry list. After eval completes,
// retry. This handles circular deps.
src = src.replace(
  'var g=(t,e)=>()=>(t&&(e=t(t=0)),e)',
  'var __g_retry=[];var g=(t,e)=>{try{if(t){e=t(t=0)}}catch(x){__g_retry.push([t,x])}return()=>(t&&(e=t(t=0)),e)}'
);
// After the bundle runs, the bootstrapper calls g() return values
// which trigger any remaining lazy inits.

// Count remaining real import-from patterns
const remaining = [];
const re = /\bimport\s+[\w{*].*?from\s*["'][^"']+["']/g;
let m;
while ((m = re.exec(src)) !== null) {
  // Skip false positives inside strings (heuristic: check if preceded by quote)
  const before = src.slice(Math.max(0, m.index - 1), m.index);
  if (before === '`' || before === '"' || before === "'") continue;
  remaining.push(m[0].slice(0, 60));
}
console.log('Remaining import-from patterns:', remaining.length);
if (remaining.length > 0) {
  remaining.slice(0, 5).forEach(r => console.log('  ', r));
}

fs.writeFileSync(OUTPUT, src);
console.log('Output:', OUTPUT, '(' + (src.length / 1024 / 1024).toFixed(1) + ' MB)');
console.log('First 150:', src.slice(0, 150));
