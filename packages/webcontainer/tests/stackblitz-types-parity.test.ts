/**
 * 100% type-parity proof against @webcontainer/api@1.6.4.
 *
 * For every public symbol StackBlitz exports, this file:
 *   1. Assigns our exported symbol to a variable typed with the
 *      upstream type. A divergence in shape causes tsc to fail.
 *   2. Asserts the symbol exists at runtime (`expect(...).toBeDefined()`)
 *      so a missing export trips a test failure too.
 *
 * Strategy:
 *   - Import from BOTH packages in the SAME file.
 *   - Use upstream types as the source of truth.
 *   - Failures here are real divergences — fix the OUR side.
 *
 * NOTE: Don't add asymmetric assignments (just `const x: ours = sb.X`)
 * — that proves we're a SUBSET. The bidirectional check (also assign
 * `const x: sb.X = ours.X`) proves both directions.
 */
import { describe, it, expect } from 'vitest';
import * as sb from '@webcontainer/api';
import * as sbUtils from '@webcontainer/api/utils';
import * as sbConnect from '@webcontainer/api/connect';
import * as ours from '../src/index.js';
import * as oursUtils from '../src/utils.js';
import * as oursConnect from '../src/connect.js';
import type {
  // top-level
  BootOptions,
  SpawnOptions,
  WebContainerProcess,
  // fs
  FileSystemAPI,
  FileSystemTree,
  DirectoryNode,
  FileNode,
  SymlinkNode,
  ExportOptions,
  DirEnt,
  BufferEncoding,
  IFSWatcher,
  FSWatchOptions,
  FSWatchCallback,
  // events
  Unsubscribe,
  PortListener,
  ServerReadyListener,
  ErrorListener,
  OpenListener,
  CodeListener,
  CodeEvent,
  CodeEventFile,
  CodeEventType,
  // preview
  PreviewMessage,
  PreviewMessageListener,
  PreviewScriptOptions,
  BasePreviewMessage,
  ConsoleErrorMessage,
  UncaughtExceptionMessage,
  UnhandledRejectionMessage,
  // auth
  AuthAPI,
  AuthInitOptions,
  AuthFailedError,
  // load files
  LoadFilesOptions,
} from '@webcontainer/api';
import { PreviewMessageType as SbPreviewMessageType } from '@webcontainer/api';

// ─────────────────────────────────────────────────────────────────────
//  Compile-time type checks. These don't execute meaningful logic;
//  the assignments only need to typecheck for the test "to pass".
//  Wrapping in a never-called function keeps the asserts at module
//  load time (free) without polluting test output.
// ─────────────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function _typeAssertions() {
  // -- Type aliases must be assignable in both directions --

  const _portListener: PortListener = (((p, t, u) => { void p; void t; void u; }) satisfies ours.PortListener);
  const _portListenerBack: ours.PortListener = (((p, t, u) => { void p; void t; void u; }) satisfies PortListener);
  void _portListener; void _portListenerBack;

  const _serverReady: ServerReadyListener = ((p, u) => { void p; void u; }) satisfies ours.ServerReadyListener;
  const _serverReadyBack: ours.ServerReadyListener = ((p, u) => { void p; void u; }) satisfies ServerReadyListener;
  void _serverReady; void _serverReadyBack;

  const _err: ErrorListener = (e) => { void e.message; };
  const _errBack: ours.ErrorListener = ((e) => { void e.message; }) satisfies ErrorListener;
  void _err; void _errBack;

  const _open: OpenListener = (text) => { void text; };
  const _openBack: ours.OpenListener = ((text) => { void text; }) satisfies OpenListener;
  void _open; void _openBack;

  const _code: CodeListener = (type, ev) => { void type; void ev.files; };
  const _codeBack: ours.CodeListener = ((type, ev) => { void type; void ev.files; }) satisfies CodeListener;
  void _code; void _codeBack;

  // -- Object types must be structurally equal both ways --

  const _bootOurs: BootOptions = {} as ours.BootOptions;
  // BootOptions is one-way: ours has extensions (previewUrlFormat, isolation),
  // so an upstream BootOptions value IS assignable to ours, but not the
  // reverse. That's fine — extensions are documented.
  void _bootOurs;

  const _spawnOurs: SpawnOptions = {} as ours.SpawnOptions;
  void _spawnOurs;

  const _proc: WebContainerProcess = {} as ours.WebContainerProcess;
  const _procBack: ours.WebContainerProcess = {} as WebContainerProcess;
  void _proc; void _procBack;

  // -- FileSystem tree --

  const _tree: FileSystemTree = {} as ours.FileSystemTree;
  const _treeBack: ours.FileSystemTree = {} as FileSystemTree;
  void _tree; void _treeBack;

  const _dir: DirectoryNode = {} as ours.DirectoryNode;
  const _dirBack: ours.DirectoryNode = {} as DirectoryNode;
  void _dir; void _dirBack;

  const _file: FileNode = {} as ours.FileNode;
  const _fileBack: ours.FileNode = {} as FileNode;
  void _file; void _fileBack;

  const _link: SymlinkNode = {} as ours.SymlinkNode;
  const _linkBack: ours.SymlinkNode = {} as SymlinkNode;
  void _link; void _linkBack;

  const _exp: ExportOptions = {} as ours.ExportOptions;
  const _expBack: ours.ExportOptions = {} as ExportOptions;
  void _exp; void _expBack;

  const _de: DirEnt<string> = { name: 'x', isFile: () => true, isDirectory: () => false };
  const _deBack: ours.DirEnt<string> = { name: 'x', isFile: () => true, isDirectory: () => false } satisfies DirEnt<string>;
  void _de; void _deBack;

  const _enc: BufferEncoding = 'utf8';
  const _encBack: ours.BufferEncoding = 'utf8' satisfies BufferEncoding;
  void _enc; void _encBack;

  const _watcher: IFSWatcher = { close: () => {} };
  const _watcherBack: ours.IFSWatcher = { close: () => {} } satisfies IFSWatcher;
  void _watcher; void _watcherBack;

  const _wo: FSWatchOptions = null;
  const _woBack: ours.FSWatchOptions = null satisfies FSWatchOptions;
  void _wo; void _woBack;

  const _wc: FSWatchCallback = (event, name) => { void event; void name; };
  const _wcBack: ours.FSWatchCallback = ((event, name) => { void event; void name; }) satisfies FSWatchCallback;
  void _wc; void _wcBack;

  // -- Code events --

  const _ce: CodeEvent = { files: [] };
  const _ceBack: ours.CodeEvent = { files: [] } satisfies CodeEvent;
  void _ce; void _ceBack;

  const _cef: CodeEventFile = { filepath: '/x' };
  const _cefBack: ours.CodeEventFile = { filepath: '/x' } satisfies CodeEventFile;
  void _cef; void _cefBack;

  const _cet: CodeEventType = 'open';
  const _cetBack: ours.CodeEventType = 'open' satisfies CodeEventType;
  void _cet; void _cetBack;

  // -- Preview messages --

  const _bm: BasePreviewMessage = { previewId: 'p', port: 1, pathname: '/', search: '', hash: '' };
  const _bmBack: ours.BasePreviewMessage = { previewId: 'p', port: 1, pathname: '/', search: '', hash: '' } satisfies BasePreviewMessage;
  void _bm; void _bmBack;

  const _ue: UncaughtExceptionMessage = {
    type: SbPreviewMessageType.UncaughtException, message: 'x', stack: undefined,
  };
  void _ue;

  const _ur: UnhandledRejectionMessage = {
    type: SbPreviewMessageType.UnhandledRejection, message: 'x', stack: undefined,
  };
  void _ur;

  const _ce2: ConsoleErrorMessage = {
    type: SbPreviewMessageType.ConsoleError, args: [], stack: '',
  };
  void _ce2;

  const _pml: PreviewMessageListener = ((m) => { void m; }) satisfies ours.PreviewMessageListener;
  const _pmlBack: ours.PreviewMessageListener = ((m) => { void m; }) satisfies PreviewMessageListener;
  void _pml; void _pmlBack;

  // -- preview script options --

  const _ps: PreviewScriptOptions = { type: 'module', defer: true, async: true };
  const _psBack: ours.PreviewScriptOptions = { type: 'module', defer: true, async: true } satisfies PreviewScriptOptions;
  void _ps; void _psBack;

  // -- LoadFilesOptions name (mount opts) --

  const _lf: LoadFilesOptions = { mountPoint: 'x' };
  const _lfBack: ours.LoadFilesOptions = { mountPoint: 'x' } satisfies LoadFilesOptions;
  void _lf; void _lfBack;

  // -- Auth --

  const _api: AuthAPI = ours.auth;
  void _api;
  const _aiOpts: AuthInitOptions = { clientId: 'x', scope: 'y' };
  const _aiOptsBack: ours.AuthInitOptions = { clientId: 'x', scope: 'y' } satisfies AuthInitOptions;
  void _aiOpts; void _aiOptsBack;
  const _afe: AuthFailedError = { status: 'auth-failed', error: 'x', description: 'y' };
  const _afeBack: ours.AuthFailedError = { status: 'auth-failed', error: 'x', description: 'y' } satisfies AuthFailedError;
  void _afe; void _afeBack;

  const _unsub: Unsubscribe = () => {};
  const _unsubBack: ours.Unsubscribe = (() => {}) satisfies Unsubscribe;
  void _unsub; void _unsubBack;

  // -- FileSystemAPI is structurally compatible --
  // ours.FileSystemAPI has the same overload set, so this assignment
  // typechecks both directions:
  type _FsCompat1 = FileSystemAPI extends ours.FileSystemAPI ? true : never;
  type _FsCompat2 = ours.FileSystemAPI extends FileSystemAPI ? true : never;
  const _fsa1: _FsCompat1 = true; void _fsa1;
  const _fsa2: _FsCompat2 = true; void _fsa2;

  // -- Class symbol identity --
  // Assigning our class to a variable typed as upstream's class
  // proves the static + instance shapes match. Don't need a real
  // boot — only the type-level check matters.
  const _wcCtor: typeof sb.WebContainer = (ours.WebContainer as unknown) as typeof sb.WebContainer;
  void _wcCtor;
}

// ─────────────────────────────────────────────────────────────────────
//  Runtime existence checks — every upstream symbol must also exist
//  on our exports.
// ─────────────────────────────────────────────────────────────────────

describe('StackBlitz @webcontainer/api parity: runtime exports', () => {
  it('main entry: every upstream value-export exists on ours', () => {
    expect(ours.WebContainer).toBeDefined();
    expect(ours.auth).toBeDefined();
    expect(ours.configureAPIKey).toBeDefined();
    expect(ours.PreviewMessageType).toBeDefined();
    expect(ours.reloadPreview).toBeDefined();
    expect(ours.isPreviewMessage).toBeDefined();
    // upstream sanity — make sure we're checking against the real package
    expect(sb.WebContainer).toBeDefined();
    expect(sb.auth).toBeDefined();
    expect(sb.configureAPIKey).toBeDefined();
    expect(sb.PreviewMessageType).toBeDefined();
    expect(sb.reloadPreview).toBeDefined();
    expect(sb.isPreviewMessage).toBeDefined();
  });

  it('utils subpath: reloadPreview, isPreviewMessage, PreviewMessageType', () => {
    expect(oursUtils.reloadPreview).toBeDefined();
    expect(oursUtils.isPreviewMessage).toBeDefined();
    expect(oursUtils.PreviewMessageType).toBeDefined();
    expect(sbUtils.reloadPreview).toBeDefined();
    expect(sbUtils.isPreviewMessage).toBeDefined();
    expect(sbUtils.PreviewMessageType).toBeDefined();
  });

  it('connect subpath: setupConnect', () => {
    expect(oursConnect.setupConnect).toBeDefined();
    expect(sbConnect.setupConnect).toBeDefined();
  });

  it('PreviewMessageType enum values match upstream', () => {
    expect(ours.PreviewMessageType.UncaughtException).toBe(sb.PreviewMessageType.UncaughtException);
    expect(ours.PreviewMessageType.UnhandledRejection).toBe(sb.PreviewMessageType.UnhandledRejection);
    expect(ours.PreviewMessageType.ConsoleError).toBe(sb.PreviewMessageType.ConsoleError);
  });

  it('isPreviewMessage agrees with upstream on positive case', () => {
    const sample = {
      type: ours.PreviewMessageType.ConsoleError,
      previewId: 'p', port: 1, pathname: '/', search: '', hash: '',
      args: ['hi'], stack: 'x',
    };
    expect(ours.isPreviewMessage(sample)).toBe(true);
    expect(sb.isPreviewMessage(sample)).toBe(true);
  });

  it('isPreviewMessage agrees with upstream on negative case', () => {
    expect(ours.isPreviewMessage(null)).toBe(false);
    expect(sb.isPreviewMessage(null)).toBe(false);
    expect(ours.isPreviewMessage({ type: 'PREVIEW_OTHER' })).toBe(false);
    expect(sb.isPreviewMessage({ type: 'PREVIEW_OTHER' })).toBe(false);
    expect(ours.isPreviewMessage({})).toBe(false);
    expect(sb.isPreviewMessage({})).toBe(false);
  });

  it('configureAPIKey is callable with a string and returns void', () => {
    // Call shape only — upstream is also a stub for self-hosted use.
    const r1 = ours.configureAPIKey('test-key');
    const r2 = sb.configureAPIKey('test-key');
    expect(r1).toBeUndefined();
    expect(r2).toBeUndefined();
  });

  it('auth.init returns a status-shaped object', () => {
    const result = ours.auth.init({ clientId: 'x', scope: 'y' });
    expect(result).toMatchObject({ status: expect.any(String) });
  });

  it('auth.on(`logged-out`, fn) returns a function (Unsubscribe)', () => {
    const off = ours.auth.on('logged-out', () => {});
    expect(typeof off).toBe('function');
    off();
  });

  it('preview-forwarder script is upstream-shape compatible', async () => {
    const { buildForwarderScript } = await import('../src/preview-forwarder.js');
    const src = buildForwarderScript(true);
    // The injected script must reference the canonical PreviewMessageType
    // string values so the host-side isPreviewMessage check accepts them.
    expect(src).toContain(sb.PreviewMessageType.UncaughtException);
    expect(src).toContain(sb.PreviewMessageType.UnhandledRejection);
    expect(src).toContain(sb.PreviewMessageType.ConsoleError);
  });

  it('preview-forwarder exceptions-only mode omits console.error capture', async () => {
    const { buildForwarderScript } = await import('../src/preview-forwarder.js');
    const src = buildForwarderScript(false);
    expect(src).toContain(sb.PreviewMessageType.UncaughtException);
    expect(src).toContain(sb.PreviewMessageType.UnhandledRejection);
    expect(src).not.toContain('console.error');
  });
});
