#!/usr/bin/env node
/**
 * Count the cells in the compact capability matrix: docs/PARITY.md where that
 * ledger is present, docs/CAPABILITY-MATRIX.md (the public copy of the same
 * table) otherwise.
 *
 * The summary line under that table is hand-written and has been wrong once
 * already. Counting by hand across an 8-column grid is exactly the arithmetic
 * a person gets away with being slightly wrong about, so the line is derived
 * here instead and pasted verbatim.
 *
 * Usage: node scripts/tally-parity-matrix.mjs [path-to-md]
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ledger = join(__dirname, '..', 'docs', 'PARITY.md');
const file = process.argv[2]
  ?? (existsSync(ledger) ? ledger : join(__dirname, '..', 'docs', 'CAPABILITY-MATRIX.md'));
let text;
try { text = readFileSync(file, 'utf8'); } catch {
  console.error(`tally: cannot read ${file}`);
  process.exit(1);
}

const SYMBOLS = { '✅': 'green', '❌': 'red', '⏸️': 'parked', '➖': 'untested' };

const lines = text.split('\n');
const header = lines.findIndex((l) => /^\|\s*\|\s*vite\s*\|/.test(l));
if (header < 0) {
  console.error('tally: capability matrix header row not found');
  process.exit(1);
}
const columns = lines[header].split('|').slice(2, -1).map((c) => c.trim());

const counts = { green: 0, red: 0, parked: 0, untested: 0 };
const perColumn = new Map(columns.map((c) => [c, { green: 0, red: 0, parked: 0, untested: 0 }]));
let rows = 0;

for (let i = header + 2; i < lines.length; i++) {
  const line = lines[i];
  if (!line.startsWith('|')) break;
  const cells = line.split('|').slice(2, -1).map((c) => c.trim());
  if (cells.length !== columns.length) {
    console.error(`tally: row ${i + 1} has ${cells.length} cells, header has ${columns.length}`);
    process.exit(1);
  }
  rows++;
  cells.forEach((cell, idx) => {
    const kind = SYMBOLS[cell];
    if (!kind) {
      console.error(`tally: row ${i + 1} column "${columns[idx]}" has an unknown cell "${cell}"`);
      process.exit(1);
    }
    counts[kind]++;
    perColumn.get(columns[idx])[kind]++;
  });
}

const total = counts.green + counts.red + counts.parked + counts.untested;
console.log(`columns=${columns.length} rows=${rows} cells=${total}`);
console.log(`${counts.green}/${total} green · ${counts.parked} parked · ${counts.untested} untested · ${counts.red} red`);
for (const [name, c] of perColumn) {
  console.log(`  ${name.padEnd(10)} green=${c.green} red=${c.red} parked=${c.parked} untested=${c.untested}`);
}
