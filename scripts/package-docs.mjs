// Copy the user documentation into the package before it is packed, so it
// ships in node_modules/@dyspel/webcontainer/docs. Run by the package's
// prepack script; the copy is git-ignored.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(repo, 'packages/webcontainer/docs');
mkdirSync(out, { recursive: true });

const docs = ['API.md', 'CAPABILITY-MATRIX.md', 'isolation.md', 'MIGRATION.md'];
for (const name of docs) copyFileSync(join(repo, 'docs', name), join(out, name));

// NODE.md lives next to the package source; the docs link to it as ../packages/webcontainer/NODE.md.
copyFileSync(join(repo, 'packages/webcontainer/NODE.md'), join(out, 'NODE.md'));
for (const name of docs) {
  const p = join(out, name);
  writeFileSync(p, readFileSync(p, 'utf8').replaceAll('../packages/webcontainer/NODE.md', 'NODE.md'));
}
console.log(`packaged ${docs.length + 1} docs into ${out}`);
