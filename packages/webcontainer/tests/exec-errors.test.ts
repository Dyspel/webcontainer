/**
 * parseErrors(): the errors container.exec() reports, read out of output
 * as each tool prints it. The samples are the tools' own formats (tsc 5,
 * esbuild 0.2x, Vite 5/6, Node 22/24, npm 10).
 */
import { describe, it, expect } from 'vitest';
import { parseErrors, stripAnsi, toWorkdirPath } from '../src/exec-errors.js';

describe('toWorkdirPath', () => {
  it('makes paths under the workdir relative, from any form', () => {
    expect(toWorkdirPath('/home/project/src/a.ts')).toBe('src/a.ts');
    expect(toWorkdirPath('wc:///home/project/src/a.ts')).toBe('src/a.ts');
    expect(toWorkdirPath('file:///home/project/src/a%20b.ts')).toBe('src/a b.ts');
    expect(toWorkdirPath('src/a.ts')).toBe('src/a.ts');
    expect(toWorkdirPath('src/a.ts', '/home/project', '/home/project/app')).toBe('app/src/a.ts');
    expect(toWorkdirPath('../lib/x.js', '/home/project', '/home/project/app')).toBe('lib/x.js');
    expect(toWorkdirPath('/home/project')).toBe('.');
  });

  it('leaves paths outside the workdir and node: internals alone', () => {
    expect(toWorkdirPath('/tmp/x.js')).toBe('/tmp/x.js');
    expect(toWorkdirPath('node:internal/modules/cjs/loader')).toBe('node:internal/modules/cjs/loader');
    expect(toWorkdirPath('/w/a.js', '/w')).toBe('a.js');
  });
});

describe('parseErrors', () => {
  it('strips colour codes first', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07')).toBe('red link');
  });

  it('reads tsc one-line errors, with chained message lines', () => {
    const out = [
      "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts(10,1): error TS2345: Argument of type '{}' is not assignable to parameter of type 'Opts'.",
      "  Property 'x' is missing in type '{}' but required in type 'Opts'.",
      "error TS5058: The specified path does not exist: 'tsconfig.app.json'.",
      '',
    ].join('\n');
    expect(parseErrors(out)).toEqual([
      { file: 'src/a.ts', line: 3, column: 7, message: "Type 'string' is not assignable to type 'number'.", kind: 'typescript', code: 'TS2322' },
      { file: 'src/b.ts', line: 10, column: 1, message: "Argument of type '{}' is not assignable to parameter of type 'Opts'.\nProperty 'x' is missing in type '{}' but required in type 'Opts'.", kind: 'typescript', code: 'TS2345' },
      { message: "The specified path does not exist: 'tsconfig.app.json'.", kind: 'typescript', code: 'TS5058' },
    ]);
  });

  it('reads tsc --pretty errors, colours and code frame included', () => {
    const out = "\x1b[96msrc/a.ts\x1b[0m:\x1b[93m3\x1b[0m:\x1b[93m7\x1b[0m - \x1b[91merror\x1b[0m\x1b[90m TS2322: \x1b[0mType 'string' is not assignable to type 'number'.\n\n\x1b[7m3\x1b[0m const x: number = 'a';\n\x1b[7m \x1b[0m \x1b[91m      ~\x1b[0m\n\n\nFound 1 error in src/a.ts\x1b[90m:3\x1b[0m\n";
    expect(parseErrors(out)).toEqual([
      { file: 'src/a.ts', line: 3, column: 7, message: "Type 'string' is not assignable to type 'number'.", kind: 'typescript', code: 'TS2322' },
    ]);
  });

  it('takes tsc paths from the directory it ran in', () => {
    const [e] = parseErrors("src/a.ts(1,1): error TS1005: ';' expected.", { cwd: '/home/project/packages/app' });
    expect(e.file).toBe('packages/app/src/a.ts');
  });

  it('reads an uncaught Node error and points at the first frame in the project', () => {
    const out = [
      '/home/project/index.js:2',
      '  undefinedFn();',
      '  ^',
      '',
      'ReferenceError: undefinedFn is not defined',
      '    at helper (/home/project/node_modules/dep/index.js:4:2)',
      '    at Object.<anonymous> (/home/project/index.js:2:3)',
      '    at Module._compile (node:internal/modules/cjs/loader:1554:14)',
      '',
      'Node.js v24.15.0',
    ].join('\n');
    expect(parseErrors(out)).toEqual([
      { message: 'ReferenceError: undefinedFn is not defined', kind: 'node', file: 'index.js', line: 2, column: 3 },
    ]);
  });

  it('reads wc:/// and file:// frames, and frames with no function name', () => {
    const out = 'Uncaught TypeError: x is not a function\n    at async Promise.all (index 0)\n    at wc:///home/project/src/app.mjs:10:5\n';
    expect(parseErrors(out)).toEqual([
      { message: 'TypeError: x is not a function', kind: 'node', file: 'src/app.mjs', line: 10, column: 5 },
    ]);
    expect(parseErrors('Error: boom\n    at main (file:///home/project/m.mjs:1:7)\n')[0]).toMatchObject({ file: 'm.mjs', line: 1, column: 7 });
  });

  it('places a SyntaxError by the header Node prints above the source line', () => {
    const out = "/home/project/bad.js:1\nconst a b = 1\n        ^\n\nSyntaxError: Unexpected identifier 'b'\n    at wrapSafe (node:internal/modules/cjs/loader:1469:18)\n\nNode.js v24.15.0\n";
    expect(parseErrors(out)).toEqual([
      { message: "SyntaxError: Unexpected identifier 'b'", kind: 'node', file: 'bad.js', line: 1 },
    ]);
  });

  it('reads module-not-found errors, with their code', () => {
    const cjs = "node:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\nError: Cannot find module 'left-pad'\nRequire stack:\n- /home/project/index.js\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)\n    at Object.<anonymous> (/home/project/index.js:1:1) {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: [ '/home/project/index.js' ]\n}\n";
    expect(parseErrors(cjs)).toEqual([
      { message: "Error: Cannot find module 'left-pad'", kind: 'node', file: 'index.js', line: 1, column: 1 },
    ]);
    const esm = "node:internal/modules/esm/resolve:873\n  throw new ERR_MODULE_NOT_FOUND(packageName, fileURLToPath(base), null);\n        ^\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'x' imported from /home/project/a.mjs\n    at packageResolve (node:internal/modules/esm/resolve:873:9) {\n  code: 'ERR_MODULE_NOT_FOUND'\n}\n";
    expect(parseErrors(esm)).toEqual([
      { message: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x' imported from /home/project/a.mjs", kind: 'node', code: 'ERR_MODULE_NOT_FOUND' },
    ]);
  });

  it('reads esbuild errors, moving its 0-based column to 1-based', () => {
    const out = '\x1b[31m✘ \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mExpected ";" but found "b"\x1b[0m\n\n    src/main.ts:1:8:\n\x1b[37m      1 │ const a b = 1\n        │         ^\n        ╵         ;\n\x1b[0m\n1 error\n';
    expect(parseErrors(out)).toEqual([
      { message: 'Expected ";" but found "b"', kind: 'esbuild', file: 'src/main.ts', line: 1, column: 9 },
    ]);
    expect(parseErrors('X [ERROR] Could not resolve "nope"\n\n    app.js:1:7:\n')[0]).toMatchObject({ file: 'app.js', line: 1, column: 8, message: 'Could not resolve "nope"' });
  });

  it('reads a vite build failure once, not once per wrapper', () => {
    const out = 'vite v6.0.0 building for production...\nerror during build:\n[vite:esbuild] Transform failed with 1 error:\n/home/project/src/main.ts:1:8: ERROR: Expected ";" but found "b"\nfile: /home/project/src/main.ts:1:8\n';
    expect(parseErrors(out)).toEqual([
      { file: 'src/main.ts', line: 1, column: 9, message: 'Expected ";" but found "b"', kind: 'esbuild' },
    ]);
  });

  it('reads a vite dev server error located by its File: line', () => {
    const out = '3:04:05 PM [vite] Internal server error: Failed to resolve import "./missing" from "src/main.ts". Does the file exist?\n  Plugin: vite:import-analysis\n  File: /home/project/src/main.ts:1:7\n  1  |  import \'./missing\'\n';
    expect(parseErrors(out)).toEqual([
      { message: 'Failed to resolve import "./missing" from "src/main.ts". Does the file exist?', kind: 'vite', file: 'src/main.ts', line: 1, column: 8 },
    ]);
    expect(parseErrors('[plugin:vite:css] [postcss] Unknown word\n')).toEqual([{ message: '[postcss] Unknown word', kind: 'vite' }]);
    expect(parseErrors('[vite]: Rollup failed to resolve import "x" from "/home/project/src/a.ts".\n')).toHaveLength(1);
  });

  it('does not take ordinary vite or bracketed log lines for errors', () => {
    expect(parseErrors('3:04:05 PM [vite] hmr update /src/main.ts\n[info] ready\n  VITE v6.0.0  ready in 300 ms\n')).toEqual([]);
  });

  it('reads one npm error per block, its code apart, without the log-file line', () => {
    const out = 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nopkgxyz - Not found\nnpm error 404\nnpm error A complete log of this run can be found in: /home/project/.npm/_logs/x.log\n';
    expect(parseErrors(out)).toEqual([
      { message: '404 Not Found - GET https://registry.npmjs.org/nopkgxyz - Not found\n404', kind: 'npm', code: 'E404' },
    ]);
    expect(parseErrors('npm ERR! Missing script: "build"\n')).toEqual([{ message: 'Missing script: "build"', kind: 'npm' }]);
  });

  it('finds nothing in clean output, and reports each error once', () => {
    expect(parseErrors('added 12 packages in 2s\n\nfound 0 vulnerabilities\nBuild ok, 0 errors\n')).toEqual([]);
    expect(parseErrors("a.ts(1,1): error TS1005: ';' expected.\na.ts(1,1): error TS1005: ';' expected.\n")).toHaveLength(1);
  });

  it('is plain data that survives JSON', () => {
    const errors = parseErrors("src/a.ts(3,7): error TS2322: x\nError: boom\n    at /home/project/a.js:1:1\n");
    expect(JSON.parse(JSON.stringify(errors))).toEqual(errors);
  });
});
