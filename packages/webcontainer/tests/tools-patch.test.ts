/**
 * apply_patch's engine (src/tools/patch.ts): parsing both patch formats and
 * placing hunks like `patch` does: offsets, fuzz, whitespace, CRLF, missing
 * final newlines, new / deleted / renamed / copied files, and the errors a
 * model gets back when a hunk does not fit. Pure: no container.
 */
import { describe, it, expect } from 'vitest';
import { applyPatch, applyHunks, parsePatch, PatchParseError } from '../src/tools/patch.js';

const A = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n';

function io(files: Record<string, string>) {
  return { read: async (p: string) => (p in files ? files[p] : null) };
}

async function apply(patch: string, files: Record<string, string>) {
  return applyPatch(patch, io(files));
}

describe('apply_patch: unified diffs', () => {
  it('applies a git diff with an exact hunk', async () => {
    const r = await apply(
      'diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -2,3 +2,3 @@\n two\n-three\n+THREE\n four\n',
      { 'a.txt': A },
    );
    expect(r.ok).toBe(true);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatchObject({ path: 'a.txt', action: 'modified' });
    expect(r.files[0].content).toBe(A.replace('three', 'THREE'));
    expect(r.files[0].hunks[0]).toMatchObject({ applied: true, line: 2, offset: 0 });
  });

  it('applies several hunks and several files', async () => {
    const patch = [
      '--- a/a.txt', '+++ b/a.txt',
      '@@ -1,2 +1,2 @@', '-one', '+ONE', ' two',
      '@@ -8,3 +8,4 @@', ' eight', ' nine', '+nine and a half', ' ten',
      '--- a/b.txt', '+++ b/b.txt',
      '@@ -1 +1 @@', '-b', '+B',
    ].join('\n');
    const r = await apply(patch, { 'a.txt': A, 'b.txt': 'b\n' });
    expect(r.ok).toBe(true);
    expect(r.files.map((f) => f.path)).toEqual(['a.txt', 'b.txt']);
    expect(r.files[0].content).toBe('ONE\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nnine and a half\nten\n');
    expect(r.files[1].content).toBe('B\n');
  });

  it('finds a hunk whose line number is off, and reports the offset', async () => {
    const r = await apply('--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n five\n-six\n+SIX\n seven\n', { 'a.txt': A });
    expect(r.ok).toBe(true);
    expect(r.files[0].hunks[0]).toMatchObject({ line: 5, offset: 4 });
    expect(r.files[0].content).toContain('five\nSIX\nseven');
  });

  it('prefers the match nearest the stated line when the context repeats', async () => {
    const file = 'x\nsame\nx\nfiller\nfiller\nx\nsame\nx\n';
    const r = await apply('--- a/f\n+++ b/f\n@@ -6,3 +6,3 @@\n x\n-same\n+CHANGED\n x\n', { f: file });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe('x\nsame\nx\nfiller\nfiller\nx\nCHANGED\nx\n');
  });

  it('ignores wrong line counts in @@ headers', async () => {
    const r = await apply('--- a/a.txt\n+++ b/a.txt\n@@ -2,1 +2,7 @@\n two\n-three\n+3\n four\n', { 'a.txt': A });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe(A.replace('three', '3'));
  });

  it('accepts a bare @@ with no line numbers', async () => {
    const r = await apply('--- a/a.txt\n+++ b/a.txt\n@@\n four\n-five\n+5\n', { 'a.txt': A });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe(A.replace('five', '5'));
  });

  it('applies with fuzz when the outer context lines do not match', async () => {
    const r = await apply('--- a/a.txt\n+++ b/a.txt\n@@ -3,5 +3,5 @@\n WRONG\n four\n-five\n+FIVE\n six\n ALSO WRONG\n', { 'a.txt': A });
    expect(r.ok).toBe(true);
    expect(r.files[0].hunks[0].fuzz).toBe(1);
    expect(r.files[0].content).toBe(A.replace('five', 'FIVE'));
  });

  it('does not fuzz away the lines being removed', async () => {
    const r = await apply('--- a/a.txt\n+++ b/a.txt\n@@ -3,3 +3,3 @@\n three\n-not-in-file\n+x\n five\n', { 'a.txt': A });
    expect(r.ok).toBe(false);
  });

  it('matches despite whitespace differences, keeping the file\'s own context lines', async () => {
    const file = 'function f() {\n    return 1;   \n}\n';
    const r = await apply('--- a/f.js\n+++ b/f.js\n@@ -1,3 +1,3 @@\n function f() {\n-  return 1;\n+  return 2;\n }\n', { 'f.js': file });
    expect(r.ok).toBe(true);
    expect(r.files[0].hunks[0].whitespace).toBe('any');
    expect(r.files[0].content).toBe('function f() {\n  return 2;\n}\n');
  });

  it('keeps CRLF line endings, whatever the patch uses', async () => {
    const file = 'a\r\nb\r\nc\r\n';
    const lf = await apply('--- a/w.txt\n+++ b/w.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n', { 'w.txt': file });
    expect(lf.files[0].content).toBe('a\r\nB\r\nc\r\n');
    const crlf = await apply('--- a/w.txt\r\n+++ b/w.txt\r\n@@ -1,3 +1,4 @@\r\n a\r\n-b\r\n+B\r\n+b2\r\n c\r\n', { 'w.txt': file });
    expect(crlf.ok).toBe(true);
    expect(crlf.files[0].content).toBe('a\r\nB\r\nb2\r\nc\r\n');
  });

  it('handles "\\ No newline at end of file" on either side', async () => {
    // Adds the final newline.
    const add = await apply('--- a/n\n+++ b/n\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n', { n: 'a\nb' });
    expect(add.files[0].content).toBe('a\nb\n');
    // Removes it.
    const remove = await apply('--- a/n\n+++ b/n\n@@ -1,2 +1,2 @@\n a\n-b\n+b\n\\ No newline at end of file\n', { n: 'a\nb\n' });
    expect(remove.files[0].content).toBe('a\nb');
    // Changes the last line of a file without one, keeping it without.
    const keep = await apply(
      '--- a/n\n+++ b/n\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n',
      { n: 'a\nb' },
    );
    expect(keep.files[0].content).toBe('a\nc');
    // A patch that forgot the marker keeps the file's ending as it was.
    const sloppy = await apply('--- a/n\n+++ b/n\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n', { n: 'a\nb' });
    expect(sloppy.files[0].content).toBe('a\nc');
  });

  it('inserts with a zero-length old side (-N,0)', async () => {
    const r = await apply('--- a/a.txt\n+++ b/a.txt\n@@ -2,0 +3,2 @@\n+2.1\n+2.2\n', { 'a.txt': A });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe('one\ntwo\n2.1\n2.2\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n');
  });

  it('creates a file from /dev/null, with or without a final newline', async () => {
    const r = await apply('--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+export const x = 1;\n+export const y = 2;\n', {});
    expect(r.ok).toBe(true);
    expect(r.files[0]).toMatchObject({ path: 'src/new.ts', action: 'created', content: 'export const x = 1;\nexport const y = 2;\n' });
    const noEol = await apply('--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+only\n\\ No newline at end of file\n', {});
    expect(noEol.files[0].content).toBe('only');
  });

  it('creates an empty file from a git header alone', async () => {
    const r = await apply('diff --git a/empty b/empty\nnew file mode 100644\nindex 0000000..e69de29\n', {});
    expect(r.ok).toBe(true);
    expect(r.files[0]).toMatchObject({ path: 'empty', action: 'created', content: '' });
  });

  it('refuses to create a file that exists with other contents', async () => {
    const r = await apply('--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+new\n', { 'a.txt': A });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/already exists/);
  });

  it('deletes a file, with its contents as hunks or with only the git header', async () => {
    const withHunk = await apply('--- a/b.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-b1\n-b2\n', { 'b.txt': 'b1\nb2\n' });
    expect(withHunk.ok).toBe(true);
    expect(withHunk.files[0]).toMatchObject({ path: 'b.txt', action: 'deleted' });
    const headerOnly = await apply('diff --git a/b.txt b/b.txt\ndeleted file mode 100644\nindex 1..0\n', { 'b.txt': 'x\n' });
    expect(headerOnly.files[0]).toMatchObject({ path: 'b.txt', action: 'deleted' });
    const partial = await apply('--- a/b.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-b1\n', { 'b.txt': 'b1\nb2\n' });
    expect(partial.ok).toBe(false);
    expect(partial.errors[0]).toMatch(/not the whole file/);
    const missing = await apply('--- a/gone\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n', {});
    expect(missing.ok).toBe(false);
    expect(missing.errors[0]).toMatch(/does not exist/);
  });

  it('renames, with and without changes, and copies', async () => {
    const pure = await apply('diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n', { 'old.txt': 'x\n' });
    expect(pure.ok).toBe(true);
    expect(pure.files[0]).toMatchObject({ path: 'new.txt', from: 'old.txt', action: 'renamed', content: 'x\n' });
    const edited = await apply(
      'diff --git a/old.txt b/dir/new.txt\nsimilarity index 80%\nrename from old.txt\nrename to dir/new.txt\n--- a/old.txt\n+++ b/dir/new.txt\n@@ -1 +1 @@\n-x\n+y\n',
      { 'old.txt': 'x\n' },
    );
    expect(edited.files[0]).toMatchObject({ path: 'dir/new.txt', from: 'old.txt', action: 'renamed', content: 'y\n' });
    const copy = await apply('diff --git a/a b/c\nsimilarity index 100%\ncopy from a\ncopy to c\n', { a: 'A\n' });
    expect(copy.files[0]).toMatchObject({ path: 'c', from: 'a', action: 'copied', content: 'A\n' });
    const clash = await apply('diff --git a/a b/c\nrename from a\nrename to c\n', { a: 'A\n', c: 'C\n' });
    expect(clash.ok).toBe(false);
    expect(clash.errors[0]).toMatch(/already exists/);
  });

  it('applies later sections to the result of earlier ones on the same file', async () => {
    const patch =
      '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-1\n+2\n' +
      '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-2\n+3\n';
    const r = await apply(patch, { f: '1\n' });
    expect(r.ok).toBe(true);
    expect(r.files[1].content).toBe('3\n');
  });

  it('reads plain diff -u headers with timestamps, and paths without a/ b/', async () => {
    const r = await apply(
      '--- src/x.c\t2024-01-01 10:00:00.000000000 +0000\n+++ src/x.c\t2024-01-02 10:00:00.000000000 +0000\n@@ -1 +1 @@\n-int a;\n+int b;\n',
      { 'src/x.c': 'int a;\n' },
    );
    expect(r.ok).toBe(true);
    expect(r.files[0].path).toBe('src/x.c');
  });

  it('reads quoted paths with spaces', async () => {
    const r = await apply('diff --git "a/my file.txt" "b/my file.txt"\n--- "a/my file.txt"\n+++ "b/my file.txt"\n@@ -1 +1 @@\n-a\n+b\n', { 'my file.txt': 'a\n' });
    expect(r.ok).toBe(true);
    expect(r.files[0].path).toBe('my file.txt');
  });

  it('ignores prose and code fences around the diff', async () => {
    const r = await apply('Here is the fix:\n\n```diff\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-b\n+B\n```\nDone.\n', { 'b.txt': 'b\n' });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe('B\n');
  });

  it('keeps blank context lines that lost their leading space', async () => {
    const file = 'a\n\nb\nc\n';
    const r = await apply('--- a/f\n+++ b/f\n@@ -1,4 +1,4 @@\n a\n\n b\n-c\n+C\n', { f: file });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe('a\n\nb\nC\n');
  });

  it('does not take a git format-patch signature as a removed line', async () => {
    const r = await apply('From 1 Mon Sep 17 00:00:00 2001\nSubject: x\n---\n b | 2 +-\n\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-b\n+B\n-- \n2.43.0\n', { b: 'b\n' });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe('B\n');
  });

  it('rejects binary patches with a pointer to write_file', async () => {
    const r = await apply('diff --git a/i.png b/i.png\nindex 1..2 100644\nGIT binary patch\nliteral 5\nxyz\n', { 'i.png': 'x' });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/binary.*write_file/);
  });

  it('applies all or nothing, and says which hunk failed and where the closest match is', async () => {
    const patch =
      '--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-one\n+ONE\n two\n' +
      '@@ -5,3 +5,3 @@\n five\n-SIX\n+6\n seven\n' +
      '--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-b\n+B\n';
    const r = await apply(patch, { 'a.txt': A, 'b.txt': 'b\n' });
    expect(r.ok).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^a\.txt: hunk 2 \(@@ -5,3 \+5,3 @@\) failed/);
    expect(r.errors[0]).toMatch(/closest place is line 5, where 2 of its 3 old lines match/);
    const failed = r.files[0].hunks[1];
    expect(failed).toMatchObject({ applied: false, expected: ['five', 'SIX', 'seven'] });
    expect(failed.closest).toMatchObject({ line: 5, actual: ['five', 'six', 'seven'] });
    expect(r.files[0].hunks[0].applied).toBe(true);
  });

  it('says what to do with a file that does not exist', async () => {
    const r = await apply('--- a/nope.txt\n+++ b/nope.txt\n@@ -1 +1 @@\n-a\n+b\n', {});
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/does not exist.*\/dev\/null/);
  });

  it('reports a parse error for text that is not a patch', async () => {
    const r = await apply('just some words', {});
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/no file changes found/);
    expect(() => parsePatch('@@ -1 +1 @@\n-a\n+b\n')).toThrow(PatchParseError);
  });

  it('maps paths through normalizePath', async () => {
    const r = await applyPatch('--- a//home/project/x\n+++ b//home/project/x\n@@ -1 +1 @@\n-a\n+b\n', io({ x: 'a\n' }), {
      normalizePath: (p) => p.replace(/^\/home\/project\//, ''),
    });
    expect(r.ok).toBe(true);
    expect(r.files[0].path).toBe('x');
  });
});

describe('apply_patch: the *** Begin Patch format', () => {
  it('updates, adds, deletes and moves files', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ' four',
      '-five',
      '+5',
      ' six',
      '*** Add File: docs/new.md',
      '+# Title',
      '+',
      '+text',
      '*** Delete File: gone.txt',
      '*** Update File: old/name.js',
      '*** Move to: new/name.js',
      '@@',
      '-const a = 1;',
      '+const a = 2;',
      '*** End Patch',
    ].join('\n');
    const r = await apply(patch, { 'a.txt': A, 'gone.txt': 'x\n', 'old/name.js': 'const a = 1;\n' });
    expect(r.ok).toBe(true);
    expect(r.files.map((f) => [f.path, f.action])).toEqual([
      ['a.txt', 'modified'], ['docs/new.md', 'created'], ['gone.txt', 'deleted'], ['new/name.js', 'renamed'],
    ]);
    expect(r.files[0].content).toBe(A.replace('five', '5'));
    expect(r.files[1].content).toBe('# Title\n\ntext\n');
    expect(r.files[3]).toMatchObject({ from: 'old/name.js', content: 'const a = 2;\n' });
  });

  it('uses @@ anchors to pick between repeated blocks', async () => {
    const file = 'class A {\n  run() {\n    return 1;\n  }\n}\nclass B {\n  run() {\n    return 1;\n  }\n}\n';
    const patch = '*** Begin Patch\n*** Update File: c.ts\n@@ class B {\n   run() {\n-    return 1;\n+    return 2;\n   }\n*** End Patch\n';
    const r = await apply(patch, { 'c.ts': file });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe(file.replace(/return 1;(?![\s\S]*return 1;)/, 'return 2;'));
    const missing = await apply('*** Begin Patch\n*** Update File: c.ts\n@@ class C {\n-x\n+y\n*** End Patch', { 'c.ts': file });
    expect(missing.ok).toBe(false);
    expect(missing.errors[0]).toMatch(/anchor line "@@ class C \{" was not found/);
  });

  it('applies hunks in order, each after the previous one', async () => {
    const file = 'x = 1\ny\nx = 1\ny\n';
    const patch = '*** Begin Patch\n*** Update File: f\n@@\n-x = 1\n+x = 2\n@@\n-x = 1\n+x = 3\n*** End Patch';
    const r = await apply(patch, { f: file });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe('x = 2\ny\nx = 3\ny\n');
  });

  it('honours *** End of File', async () => {
    const file = 'end\nmiddle\nend\n';
    const patch = '*** Begin Patch\n*** Update File: f\n@@\n-end\n+END\n*** End of File\n*** End Patch';
    const r = await apply(patch, { f: file });
    expect(r.ok).toBe(true);
    expect(r.files[0].content).toBe('end\nmiddle\nEND\n');
  });
});

describe('applyHunks', () => {
  it('leaves the content alone when a hunk fails', () => {
    const [fp] = parsePatch('--- a/f\n+++ b/f\n@@ -1 +1 @@\n-nope\n+x\n');
    const r = applyHunks('a\n', fp.hunks);
    expect(r.ok).toBe(false);
    expect(r.content).toBe('a\n');
  });

  it('applies hunks given out of order', () => {
    const [fp] = parsePatch('--- a/f\n+++ b/f\n@@ -9,2 +9,2 @@\n nine\n-ten\n+TEN\n@@ -1,2 +1,2 @@\n-one\n+ONE\n two\n');
    const r = applyHunks(A, fp.hunks);
    expect(r.ok).toBe(true);
    expect(r.content).toBe(A.replace('one', 'ONE').replace('ten', 'TEN'));
  });
});
