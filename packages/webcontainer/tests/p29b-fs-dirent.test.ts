/**
 * P29b — `fs.Dirent` must be a real constructor.
 *
 * Found by P28d's corpus sample: `@nodelib/fs.walk` fails with
 * `Class extends value undefined is not a constructor or null`, thrown from
 * `@nodelib/fs.scandir/out/utils/fs.js:15`:
 *
 *     class DirentFromStats extends fs.Dirent { … }
 *
 * `Dirent` existed only as a TypeScript type in our fs builtin, so `fs.Dirent`
 * was `undefined` at runtime. Real Node exports the class (differentialed in
 * P28d: real Node loads the package), so this is ours.
 *
 * The package also walks `Reflect.ownKeys(fs.Dirent.prototype)` and reads each
 * property descriptor, so the predicates must live on the PROTOTYPE, not be
 * per-instance closures.
 */
import { describe, it, expect } from 'vitest';
import { createFsModule } from '../worker/builtins/fs.js';

// Minimal kernel surface: this row only touches the module's exported shape,
// never the filesystem, so a stub that throws ENOENT everywhere is enough.
const enoent = (p: string) => { throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' }); };
const fs = createFsModule({
  fsResolve: (p: string) => p,
  fsExists: () => false,
  fsReadFile: enoent,
  fsReadFileUtf8: enoent,
  fsReadDir: enoent,
  fsStat: enoent,
} as never) as unknown as Record<string, unknown>;

describe('P29b — fs.Dirent', () => {
  it('is exported as a constructor', () => {
    expect(typeof fs.Dirent, 'fs.Dirent must be a class, not undefined').toBe('function');
  });

  it('can be extended — the exact @nodelib/fs.scandir pattern', () => {
    const Dirent = fs.Dirent as new (name: string, type: unknown, parentPath?: string) => object;
    class DirentFromStats extends Dirent {
      constructor(name: string, parentPath: string) { super(name, null, parentPath); }
    }
    const d = new DirentFromStats('x.txt', '/tmp');
    expect(d).toBeInstanceOf(Dirent);
    expect((d as { name: string }).name).toBe('x.txt');
  });

  it('carries its predicates on the PROTOTYPE, where ownKeys can see them', () => {
    const Dirent = fs.Dirent as { prototype: object };
    const keys = Reflect.ownKeys(Dirent.prototype).map(String);
    for (const m of ['isFile', 'isDirectory', 'isSymbolicLink']) {
      expect(keys, `${m} must be an own key of Dirent.prototype`).toContain(m);
    }
  });

  it('exposes the full Node predicate surface', () => {
    const d = new (fs.Dirent as new (n: string, t: unknown) => Record<string, unknown>)('f', 1);
    for (const m of ['isFile', 'isDirectory', 'isSymbolicLink', 'isBlockDevice', 'isCharacterDevice', 'isFIFO', 'isSocket']) {
      expect(typeof d[m], `${m} missing`).toBe('function');
    }
  });
});
