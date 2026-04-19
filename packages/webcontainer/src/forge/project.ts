/**
 * Project-layout helpers used by forge subcommands: scaffold templates,
 * source-tree walking, remappings.txt I/O, flatten, artifact lookup, and
 * constructor-arg type coercion.
 */

import type { KernelWasm } from '../kernel-bridge.js';

// --- Scaffolding ---

export const SCAFFOLD_COUNTER_SOL = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

contract Counter {
    uint256 public number;

    function setNumber(uint256 newNumber) public {
        number = newNumber;
    }

    function increment() public {
        number++;
    }
}
`;

export const SCAFFOLD_COUNTER_TEST_SOL = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import "../src/Counter.sol";

contract CounterTest {
    Counter public counter;

    function setUp() public {
        counter = new Counter();
    }

    function testIncrement() public {
        counter.increment();
        require(counter.number() == 1, "number should be 1");
    }

    function testSetNumber() public {
        counter.setNumber(42);
        require(counter.number() == 42, "number should be 42");
    }
}
`;

// --- Source tree I/O ---

/** Read every .sol file under src/, test/, and lib/ into a path→content map. */
export function readSolSources(kernel: KernelWasm, cwd: string): Record<string, string> {
  const sources: Record<string, string> = {};
  const decoder = new TextDecoder();
  const collectDir = (dir: string): void => {
    if (!kernel.fs_exists(`${cwd}/${dir}`)) return;
    try {
      const entries = JSON.parse(kernel.fs_readdir(`${cwd}/${dir}`)) as string[];
      for (const entry of entries) {
        if (entry.startsWith('.')) continue;
        const path = `${dir}/${entry}`;
        const fullPath = `${cwd}/${path}`;
        if (entry.endsWith('.sol')) {
          sources[path] = decoder.decode(kernel.fs_read_file(fullPath));
        } else if (!entry.includes('.')) {
          collectDir(path);
        }
      }
    } catch {
      /* unreadable dir */
    }
  };
  collectDir('src');
  collectDir('test');
  collectDir('lib');
  return sources;
}

/** Read remappings.txt as a list of lines (empty + comments filtered out). */
export function readRemappings(kernel: KernelWasm, cwd: string): string[] {
  const path = `${cwd}/remappings.txt`;
  if (!kernel.fs_exists(path)) return [];
  try {
    return new TextDecoder()
      .decode(kernel.fs_read_file(path))
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0 && !l.startsWith('#'));
  } catch {
    return [];
  }
}

/**
 * Append a default remapping for an installed library to `remappings.txt`,
 * idempotently. Picks the prefix from the library's published package.json
 * (falls back to the repo name); picks the target from contracts/ or src/
 * (falls back to the lib root).
 */
export function addRemapping(kernel: KernelWasm, cwd: string, repo: string): void {
  const libBase = `${cwd}/lib/${repo}`;

  let sourceSubdir: string | null = null;
  if (kernel.fs_exists(`${libBase}/contracts`)) sourceSubdir = 'contracts';
  else if (kernel.fs_exists(`${libBase}/src`)) sourceSubdir = 'src';
  const targetRel = sourceSubdir ? `lib/${repo}/${sourceSubdir}/` : `lib/${repo}/`;

  let prefix = `${repo}/`;
  const pkgCandidates = [
    sourceSubdir ? `${libBase}/${sourceSubdir}/package.json` : null,
    `${libBase}/package.json`,
  ].filter((p): p is string => p !== null);
  for (const pkgPath of pkgCandidates) {
    if (!kernel.fs_exists(pkgPath)) continue;
    try {
      const pkg = JSON.parse(new TextDecoder().decode(kernel.fs_read_file(pkgPath))) as {
        name?: string;
        private?: boolean;
      };
      if (pkg.private === true) continue;
      if (pkg.name) {
        prefix = `${pkg.name}/`;
        break;
      }
    } catch {
      /* bad package.json */
    }
  }

  const entry = `${prefix}=${targetRel}`;
  const existing = kernel.fs_exists(`${cwd}/remappings.txt`)
    ? new TextDecoder().decode(kernel.fs_read_file(`${cwd}/remappings.txt`))
    : '';
  if (existing.split('\n').map(l => l.trim()).includes(entry)) return;
  const next =
    existing === '' || existing.endsWith('\n')
      ? existing + entry + '\n'
      : existing + '\n' + entry + '\n';
  kernel.fs_write_file_str(`${cwd}/remappings.txt`, next);
}

// --- Flatten ---

/**
 * Concatenate a file plus all its (transitive) imports into a single unit.
 * Walks imports with remappings applied, emits dependencies before the entry
 * in topological order, and collapses duplicate SPDX + pragma lines. Strips
 * both single-line and multi-line `import { A,\n  B\n} from "x";` forms.
 */
export function flattenSources(
  entry: string,
  sources: Record<string, string>,
  remappings: string[],
): string {
  const sortedRemaps = remappings
    .map(r => {
      const eq = r.indexOf('=');
      return eq > 0 ? { from: r.slice(0, eq), to: r.slice(eq + 1) } : null;
    })
    .filter((r): r is { from: string; to: string } => !!r)
    .sort((a, b) => b.from.length - a.from.length);

  const visited = new Set<string>();
  const order: string[] = [];
  const importRe = /import[\s\S]*?["']([^"']+)["']/g;

  function resolve(spec: string, fromFile: string): string | null {
    for (const { from, to } of sortedRemaps) {
      if (spec.startsWith(from)) {
        const candidate = normalizePath(to + spec.slice(from.length));
        if (sources[candidate] !== undefined) return candidate;
      }
    }
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
      const joined = normalizePath(dir + '/' + spec);
      if (sources[joined] !== undefined) return joined;
    }
    if (sources[spec] !== undefined) return spec;
    return null;
  }

  function walk(file: string): void {
    if (visited.has(file)) return;
    visited.add(file);
    const content = sources[file];
    if (content === undefined) return;
    for (const m of content.matchAll(importRe)) {
      const resolved = resolve(m[1], file);
      if (resolved) walk(resolved);
    }
    order.push(file);
  }
  walk(entry);

  const seenSpdx = new Set<string>();
  const seenPragma = new Set<string>();
  const out: string[] = [];
  for (const file of order) {
    let body = sources[file];
    body = body.replace(/^\s*import\b[^;]*;\s*/gm, '');
    body = body
      .split('\n')
      .filter(line => {
        const spdx = line.match(/SPDX-License-Identifier:\s*(\S+)/);
        if (spdx) {
          if (seenSpdx.has(spdx[1])) return false;
          seenSpdx.add(spdx[1]);
          return true;
        }
        const pragma = line.match(/^\s*pragma\s+(.+);/);
        if (pragma) {
          if (seenPragma.has(pragma[1])) return false;
          seenPragma.add(pragma[1]);
          return true;
        }
        return true;
      })
      .join('\n');
    out.push(`// ==== ${file} ====\n${body}`);
  }
  return out.join('\n\n');
}

function normalizePath(p: string): string {
  const parts: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

// --- Contract artifact lookup + constructor arg coercion ---

/**
 * Locate a compiled contract by `ContractName` (unique match required) or
 * `path:ContractName`.
 */
export function findContractArtifact(
  contracts: Record<string, Record<string, unknown>>,
  spec: string,
): { name: string; contract: unknown } | null {
  if (spec.includes(':')) {
    const [path, name] = spec.split(':');
    const fileContracts = contracts[path];
    const contract = fileContracts?.[name];
    return contract ? { name, contract } : null;
  }
  const matches: { name: string; contract: unknown }[] = [];
  for (const [, byName] of Object.entries(contracts)) {
    for (const [n, c] of Object.entries(byName)) {
      if (n === spec) matches.push({ name: n, contract: c });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Coerce a CLI-supplied string into the Solidity-typed value expected by the
 * ABI encoder. Handles uint/int/address/bool/bytes/string plus naive array
 * literals like `[1,2,3]`.
 */
export function coerceCtorArg(raw: string, type: string): unknown {
  const arrayMatch = type.match(/^(.+?)\[\d*\]$/);
  if (arrayMatch) {
    const trimmed = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
    if (trimmed === '') return [];
    return trimmed.split(',').map(s => coerceCtorArg(s.trim(), arrayMatch[1]));
  }
  if (type === 'bool') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(`bool expects "true" or "false", got "${raw}"`);
  }
  if (type === 'address') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new Error(`invalid address: ${raw}`);
    return raw;
  }
  if (type === 'string') return raw;
  if (type === 'bytes' || /^bytes\d+$/.test(type)) return raw;
  if (/^u?int\d*$/.test(type)) return BigInt(raw);
  throw new Error(`forge create: unsupported constructor arg type "${type}"`);
}

// --- Shared AnvilInstance shape used by forge create + anvil commands ---

export interface AnvilLikeInstance {
  chainId: number;
  accounts: string[];
  fork?: { url: string; blockNumber: number; blockHash: string };
  handleRequest(body: string): Promise<string>;
}
