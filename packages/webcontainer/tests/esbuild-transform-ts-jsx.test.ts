/**
 * Phase 11 — clause 4: esbuild-wasm transform behavior matrix.
 *
 * The stub at worker/builtins/esbuild-stub.ts routes TS/TSX/JSX
 * transforms through esbuild-wasm (browser-mode in the kernel,
 * Node-mode here in the test runner — same `transform` API, same
 * output contract). This file pins six concrete cases that the
 * stub's clause-3 wiring depends on producing valid JS for.
 *
 * Why test esbuild-wasm directly instead of the stub's `transform`:
 *   - The stub's browser-mode init path needs `/node_modules/...`
 *     URLs served by a host dev-server. Vitest's Node runtime has
 *     no such serving layer, so the stub would fall through to
 *     passthrough here. The transform CONTRACT is what we care
 *     about — what bytes esbuild-wasm emits for these inputs —
 *     because that's what the cache will store and the kernel
 *     will execute.
 *   - tests/esbuild-wasm-transform.test.ts already pins 4
 *     baseline cases. This file extends to 6 cases per the
 *     Phase 11 /goal clause 4.
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as esbuild from 'esbuild-wasm';

afterAll(async () => {
  await esbuild.stop();
});

describe('Phase 11 — esbuild transform matrix (clause 4)', () => {
  it('strips bare TS type annotations (loader: ts)', async () => {
    const r = await esbuild.transform(
      'function add(a: number, b: number): number { return a + b; }',
      { loader: 'ts' },
    );
    expect(r.code, 'no type annotations remain').not.toMatch(/:\s*number/);
    expect(r.code, 'function body preserved').toContain('return a + b');
  });

  it('`import type` emits NO runtime import statement (loader: ts)', async () => {
    const r = await esbuild.transform(
      [
        "import type { Foo } from './types';",
        "import { bar } from './runtime';",
        "export const v: Foo = bar;",
      ].join('\n'),
      { loader: 'ts' },
    );
    // The runtime import survives; the type-only import is erased.
    expect(r.code, 'runtime import kept').toMatch(/from ["']\.\/runtime["']/);
    expect(r.code, 'type-only import erased').not.toMatch(/from ["']\.\/types["']/);
  });

  it('JSX → React.createElement (loader: jsx)', async () => {
    const r = await esbuild.transform(
      'const el = <div className="root"><span>{name}</span></div>;',
      { loader: 'jsx' },
    );
    // Default JSX factory is React.createElement.
    expect(r.code).toMatch(/React\.createElement/);
    // No raw angle brackets remain in the JSX expression position.
    expect(r.code).not.toMatch(/<div/);
    expect(r.code).toContain('className');
  });

  it('TSX combines JSX + types in one file (loader: tsx)', async () => {
    const r = await esbuild.transform(
      [
        "interface Props { name: string }",
        "const App = (p: Props) => <h1>Hi {p.name}</h1>;",
        "export default App;",
      ].join('\n'),
      { loader: 'tsx' },
    );
    // Interface is erased.
    expect(r.code, 'interface erased').not.toMatch(/\binterface\b/);
    // Type annotation on parameter erased.
    expect(r.code, 'parameter type annotation erased').not.toMatch(/p:\s*Props/);
    // JSX transformed.
    expect(r.code).toMatch(/React\.createElement/);
    expect(r.code).not.toMatch(/<h1/);
  });

  it('const enum is inlined (loader: ts)', async () => {
    // esbuild's TS treats `const enum` and inlines the value at the use
    // site. Verify the enum declaration is gone AND the use site has
    // the literal value substituted.
    const r = await esbuild.transform(
      [
        "const enum Status { Idle = 0, Ready = 1 }",
        "export const initial = Status.Idle;",
        "export const ready = Status.Ready;",
      ].join('\n'),
      { loader: 'ts' },
    );
    // Inlined: the literal numeric values appear in the output.
    expect(r.code, 'Status.Idle inlined to 0').toMatch(/initial\s*=\s*0\b/);
    expect(r.code, 'Status.Ready inlined to 1').toMatch(/ready\s*=\s*1\b/);
    // The enum declaration itself is gone (no `const enum Status` left
    // in output — esbuild folds it).
    expect(r.code, 'enum declaration folded').not.toMatch(/const enum Status/);
  });

  it('decorator metadata is NOT emitted by default (Vite-default behavior)', async () => {
    // Vite leaves `experimentalDecorators` off by default. esbuild's
    // default TS config matches: decorators pass through but no
    // metadata is emitted. This test pins that the absence of
    // `tsconfigRaw.compilerOptions.emitDecoratorMetadata` produces
    // a clean output — no `Reflect.metadata` injection.
    const r = await esbuild.transform(
      [
        "function logged(target: unknown, key: string) { /* stub */ }",
        "class Service {",
        "  @logged",
        "  run(a: number) { return a + 1; }",
        "}",
        "export default Service;",
      ].join('\n'),
      { loader: 'ts' },
    );
    // No Reflect.metadata calls injected.
    expect(r.code, 'no decorator metadata injected').not.toMatch(/Reflect\.metadata/);
  });
});
