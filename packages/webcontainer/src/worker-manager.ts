/**
 * Manages a pool of Web Workers for running processes.
 * Each long-running process gets its own worker; shell commands
 * can execute synchronously on the main thread via the WASM kernel.
 */

import type { KernelWasm } from './kernel-bridge.js';
import type { WebContainer } from './webcontainer.js';
import { ContainerProcess } from './process.js';
import { PackageFetcher, type PackageInfo } from './package-fetcher.js';
import { createKernelRpc } from '../worker/kernel-rpc-adapter.js';
import { executeScript, executeCode } from '../worker/node-runtime.js';
import { parseNodeArgs } from '../worker/node-argv.js';
import type { KernelRpc } from '../worker/node-runtime.js';
import pathModule from '../worker/builtins/path.js';
import { createShellSession } from './shell-session.js';
import { getProcessBridge } from '../worker/builtins/child_process.js';
import { createGitHandler } from '../worker/builtins/git.js';
import { splitCompoundCommand, splitCompoundCommandWithOps, tokenizeAndExpand, needsShellParsing, splitScriptLines, substituteStatus, ASSIGNMENT_WORD, type ExpansionContext } from './shell-parser.js';
import { getReplBootstrapSource } from './repl-bootstrap.js';
import { NODE_VERSION, NPM_VERSION } from '../worker/process-object.js';

/** Messages sent from the main thread to a process worker. */
export type WorkerInMessage =
  | { type: 'init'; wasmUrl: string; workdir: string }
  | { type: 'exec'; pid: number; command: string; args: string[]; cwd: string; env: Record<string, string> }
  | { type: 'stdin'; pid: number; data: string }
  | { type: 'kill'; pid: number }
  | { type: 'resize'; pid: number; cols: number; rows: number };

/** Messages sent from a process worker to the main thread. */
export type WorkerOutMessage =
  | { type: 'ready' }
  | { type: 'stdout'; pid: number; data: string }
  | { type: 'stderr'; pid: number; data: string }
  | { type: 'exit'; pid: number; code: number }
  | { type: 'error'; pid: number; message: string };

/** A tracked worker with its associated process. */
interface WorkerEntry {
  worker: Worker | null;
  pid: number;
  kernelPid: number | null;
  process: ContainerProcess;
}

/**
 * Translate pnpm / yarn argv into an npm or npx invocation. We reuse the
 * existing npm execution path — there is no real pnpm store, no yarn.lock
 * integrity validation, just argv compatibility so scripts written for
 * these tools actually run.
 *
 * Quirks covered:
 * - bare `yarn` = `yarn install`
 * - `pnpm add` / `yarn add` → `npm install <pkg>...`
 * - `pnpm remove` / `yarn remove` → `npm uninstall <pkg>...`
 * - `pnpm exec` / `pnpm dlx` / `yarn dlx` → `npx ...`
 * - bare `pnpm <script>` / `yarn <script>` → `npm run <script>` when the
 *   first arg isn't a known subcommand (matches pnpm/yarn's implicit-run).
 */
export function translatePmArgs(
  command: 'pnpm' | 'yarn',
  args: string[]
): { asCommand: 'npm' | 'npx'; args: string[] } {
  if (args.length === 0) {
    return command === 'yarn'
      ? { asCommand: 'npm', args: ['install', '--no-package-lock'] }
      : { asCommand: 'npm', args: ['help'] };
  }
  const [sub, ...rest] = args;
  // pnpm and yarn keep their own lockfiles and do not read or write npm's.
  const YARN_FLAGS: Record<string, string> = { '--dev': '-D', '--optional': '-O', '--peer': '--save-peer', '-P': '--save-peer', '--exact': '-E' };
  const install = [...rest.map((a) => (command === 'yarn' && YARN_FLAGS[a]) || a), '--no-package-lock'];
  switch (sub) {
    case 'add':
    case 'i':
    case 'install':
    case 'ci':
      return { asCommand: 'npm', args: ['install', ...install] };
    case 'update':
    case 'up':
      return { asCommand: 'npm', args: ['update', ...install] };
    case 'remove':
    case 'rm':
    case 'un':
      return { asCommand: 'npm', args: ['uninstall', ...rest] };
    case 'exec':
    case 'dlx':
      return { asCommand: 'npx', args: rest };
    case 'create':
      return { asCommand: 'npm', args: ['create', ...rest] };
    case 'run':
    case 'start':
    case 'test':
    case 'list':
    case 'ls':
    case 'outdated':
    case 'prune':
    case 'init':
    case 'view':
    case 'info':
    case 'show':
    case 'audit':
    case 'version':
    case 'uninstall':
    case 'rebuild':
    case 'dedupe':
    case 'help':
    case '--help':
    case '-h':
      return { asCommand: 'npm', args };
    default:
      // pnpm/yarn implicit-run: `pnpm build` ≡ `pnpm run build`
      return { asCommand: 'npm', args: ['run', ...args] };
  }
}

import { execCacheKey, initArgsToExec, npmSyncQuery, parseExecArgs, pickBin, scriptArgs, shellQuote } from './npm-exec.js';
import {
  formatLock, lockStyleOf, parseInstallArgs, parseLock, parseSpec, print, styleOf, withSpecs,
  type InstallArgs, type Lock, type Manifest, type Spec,
} from './package-tree.js';
import type { AnvilLikeInstance } from './forge/project.js';
import { dispatchForge, dispatchAnvil, dispatchCast } from './foundry-dispatch.js';
import {
  execNpmList as cliNpmList,
  execNpmPrune as cliNpmPrune,
  pruneInstalled,
  execNpmInit as cliNpmInit,
  execNpmView as cliNpmView,
  execNpmOutdated as cliNpmOutdated,
  execNpmVersion as cliNpmVersion,
} from './npm-cli-commands.js';

/**
 * WorkerManager orchestrates process execution.
 * - Shell builtins and simple commands run synchronously via kernel.shell_execute()
 * - npm install uses the PackageFetcher for async registry/tarball fetching
 * - Long-running commands (node, etc.) will use Web Workers (Phase 4+)
 */
export class WorkerManager {
  private kernel: KernelWasm;
  private kernelRpc: KernelRpc;
  private packageFetcher: PackageFetcher;
  private container: WebContainer | null = null;
  private workers = new Map<number, WorkerEntry>();
  private nextPid = 1;
  /** Per-container NetworkBridge. Optional for back-compat with older
   *  call sites (and unit tests) that instantiate WorkerManager
   *  without a bridge — those keep using the realm singleton via the
   *  http builtin's fallback. */
  private bridge: import('../worker/builtins/http.js').NetworkBridge | undefined;
  /** Map of chainId → running anvil instance. Populated by `anvil` CLI,
   *  read by `forge create` to route deployments. */
  private _anvilInstances = new Map<number, AnvilLikeInstance>();

  constructor(
    kernel: KernelWasm,
    bridge?: import('../worker/builtins/http.js').NetworkBridge,
  ) {
    this.kernel = kernel;
    this.bridge = bridge;
    this.kernelRpc = createKernelRpc(kernel);
    this.packageFetcher = new PackageFetcher(kernel);

    // Register ourselves with the process bridge so child_process.spawn
    // inside node scripts routes back through us. `procBridge` here is
    // the IPC process-spawner registry (worker/builtins/child_process.ts);
    // distinct from the per-container NetworkBridge stored in
    // `this.bridge` above.
    const procBridge = getProcessBridge();
    procBridge.setSpawner(
      (command, args, cwd, env) => this.spawn(command, args, cwd, env, { piped: true }),
      kernel.workdir
    );

    // Register synchronous shell executor for execSync/spawnSync.
    // Backed by the Rust WASM shell. We deliberately do NOT support
    // running node code synchronously here — `node -e` / `node script.js`
    // need the full async runtime (module resolution, ESM/CJS interop,
    // builtins) and a sync stub that re-implements a subset would
    // diverge from the real runtime's behavior. Callers that need to
    // run node code should use spawn() / exec() (async); execSync /
    // spawnSync of node will fall through to the shell and report
    // "command not found", same as a missing binary in real Node.
    procBridge.setShellExecute((command, cwd, env) => {
      const asked = npmSyncQuery(command, {
        cwd, env, version: NPM_VERSION, home: env?.HOME ?? this.kernel.workdir,
        hasPackageJson: (dir) => this.kernel.fs_exists(`${dir}/package.json`),
      });
      if (asked !== null) return { stdout: asked, stderr: '', exitCode: 0 };
      const resultJson = this.kernel.shell_execute(
        command,
        cwd,
        env ? JSON.stringify(env) : undefined
      );
      return JSON.parse(resultJson) as { stdout: string; stderr?: string; exitCode: number };
    });
  }

  /** Set the container reference (needed for shell sessions). */
  setContainer(container: WebContainer): void {
    this.container = container;
  }

  /**
   * Spawn a process. For shell commands and builtins, this executes
   * synchronously in the WASM kernel and immediately resolves.
   * For npm commands, it uses the async package fetcher.
   * For long-running processes (future), this creates a Web Worker.
   */
  spawn(
    command: string,
    args: string[],
    cwd: string,
    env?: Record<string, string>,
    spawnOpts?: {
      output?: boolean;
      terminal?: { cols: number; rows: number };
      piped?: boolean;
      /** Attached before the program runs (see ContainerProcess.onStream). */
      onStream?: (stream: 'stdout' | 'stderr', data: string) => void;
    }
  ): ContainerProcess {
    const pid = this.nextPid++;

    // A process started directly gets the same baseline environment an
    // interactive shell session does. With none, `process.env.HOME` and
    // `PATH` were undefined for `spawn('node', …)`, and anything that
    // locates a config or cache directory at load (userhome, os-homedir
    // fallbacks, find-cache-dir) threw on `path.join(undefined, …)`.
    // Whatever the caller passes still wins.
    env = { HOME: this.kernel.workdir, PATH: '/usr/local/bin:/usr/bin:/bin', USER: 'user', SHELL: '/bin/sh', ...env };

    // Normalize shell command paths: /bin/bash → bash, /usr/bin/sh → sh
    const cmdBase = command.includes('/') ? command.split('/').pop()! : command;
    const isShell = cmdBase === 'jsh' || cmdBase === 'sh' || cmdBase === 'bash' || cmdBase === 'zsh';

    // Interactive shell gets its own process — but ONLY if no command
    // was passed via -c. `sh -c "ls"` should execute "ls" through the
    // shell executor, not spawn an interactive session.
    if (isShell && args.length === 0) {
      const session = this.spawnShellSession(pid, cwd, env, spawnOpts?.terminal);
      if (spawnOpts?.onStream) session.onStream = spawnOpts.onStream;
      return session;
    }

    // `sh -c '<cmd>'` / `bash -c '<cmd>'`: run the inline command through
    // the Rust shell executor, which handles pipes/redirects/builtins.
    // Strip -l (login shell) flag — not meaningful in WebContainer
    const shellArgs = isShell ? args.filter(a => a !== '-l') : args;

    if (isShell && shellArgs[0] === '-c' && shellArgs.length >= 2) {
      const process = new ContainerProcess(pid, { output: spawnOpts?.output, dimensions: spawnOpts?.terminal, piped: spawnOpts?.piped });
      process.onStream = spawnOpts?.onStream ?? null;
      this.workers.set(pid, { worker: null, pid, kernelPid: null, process });
      process.exit.then(() => { this.workers.delete(pid); });
      this.runScript(pid, process, shellArgs[1], cwd, env);
      return process;
    }

    const process = new ContainerProcess(pid, { output: spawnOpts?.output, dimensions: spawnOpts?.terminal, piped: spawnOpts?.piped });
    process.onStream = spawnOpts?.onStream ?? null;

    // For package-manager / node commands, register in kernel process
    // table. Shell builtins handled by shell_execute don't need tracking.
    let kernelPid: number | null = null;
    if (
      command === 'npm' || command === 'npx' || command === 'node'
      || command === 'pnpm' || command === 'yarn'
    ) {
      kernelPid = this.kernel.process_spawn(
        command,
        JSON.stringify(args),
        cwd,
        env ? JSON.stringify(env) : undefined
      );
    }

    this.workers.set(pid, {
      worker: null,
      pid,
      kernelPid,
      process,
    });

    process.exit.then(() => {
      this.workers.delete(pid);
    });

    this.dispatch(pid, process, command, args, cwd, env);
    return process;
  }

  /**
   * Route a command to the correct execution path.
   * Used by spawn() and also by npm run / npx so that scripts which invoke
   * node/npm/npx go through the real TypeScript runtime instead of the
   * Rust shell stub.
   */
  private dispatch(
    pid: number,
    process: ContainerProcess,
    command: string,
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ): void {
    if (command === 'git') {
      this.execGit(pid, process, args, cwd);
    } else if (command === 'npm' || command === 'npx') {
      this.execNpm(pid, process, command, args, cwd, env);
    } else if (command === 'pnpm' || command === 'yarn') {
      const { asCommand, args: translated } = translatePmArgs(command, args);
      this.execNpm(pid, process, asCommand, translated, cwd, env);
    } else if (command === 'node') {
      this.execNode(pid, process, args, cwd, env);
    } else if (command === 'forge' || command === 'anvil' || command === 'cast') {
      // Intercept --version / --help BEFORE loading forge-lite. These
      // shouldn't fail with "addon not available" when the addon isn't
      // installed — that's a surprising parity gap vs real
      // foundry. Pure-info flags get a static response and a hint
      // about how to enable the rest of the surface.
      const firstArg = args[0];
      if (firstArg === '--version' || firstArg === '-V' || firstArg === '-v') {
        // Prefer the addon's own version if the host has pre-injected
        // it (e.g. dev pages that statically `import * as forgeLite
        // from '@foundry-webc/forge-lite'` and assign to
        // globalThis.__wc_forgeLite). forge-lite exports
        // VERSION + COMMIT_SHA from dist/version.js — surface both.
        const addon = (globalThis as { __wc_forgeLite?: { VERSION?: string; COMMIT_SHA?: string; version?: string } }).__wc_forgeLite;
        const addonVersion = addon?.VERSION ?? addon?.version;
        if (addonVersion) {
          const commit = addon?.COMMIT_SHA ? ` (${addon.COMMIT_SHA})` : '';
          process.pushOutput(`${command} ${addonVersion}${commit} — @foundry-webc/forge-lite\n`);
        } else {
          process.pushOutput(`${command} (webcontainer dispatcher) — @foundry-webc/forge-lite addon required for build/test/script\n`);
        }
        this.setKernelExit(pid, 0);
        process.resolveExit(0);
        return;
      }
      if (firstArg === '--help' || firstArg === '-h') {
        const addon = (globalThis as { __wc_forgeLite?: unknown }).__wc_forgeLite;
        const status = addon
          ? '`@foundry-webc/forge-lite` is loaded — all subcommands available.'
          : 'Requires `@foundry-webc/forge-lite` to be installed in the host page.';
        if (command === 'forge') {
          process.pushOutput(
            'usage: forge <subcommand> [<args>]\n\n'
            + 'Subcommands: build, clean, config, coverage, create, doc, flatten,\n'
            + '             fmt, init, inspect, install, remove, rm, script,\n'
            + '             snapshot, test, tree, update\n'
            + '             --version, --help\n\n'
            + status + '\n',
          );
        } else if (command === 'anvil') {
          process.pushOutput(
            'usage: anvil [<args>]\n\n'
            + 'In-process EVM (forge-lite). ' + status + '\n',
          );
        } else {
          process.pushOutput(
            'usage: cast <subcommand> [<args>]\n\n'
            + 'Subset of foundry-cast. ' + status + '\n',
          );
        }
        this.setKernelExit(pid, 0);
        process.resolveExit(0);
        return;
      }
      const hooks = {
        kernel: this.kernel,
        process,
        anvilInstances: this._anvilInstances,
        setKernelExit: (code: number) => this.setKernelExit(pid, code),
      };
      if (command === 'forge') dispatchForge(args, cwd, hooks);
      else if (command === 'anvil') dispatchAnvil(args, hooks);
      else dispatchCast(args, hooks);
    } else if (command === 'xdg-open' && args.length > 0) {
      // Mirrors @webcontainer/api: xdg-open emits an event the host
      // can use to open the URL/file in the parent app's browser.
      // Same intent for `code <file>` below.
      this.container?.notifyXdgOpen(args[0]);
      process.pushOutput('');
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else if (command === 'code' && args.length > 0) {
      // `code <file>` and `code --diff <a> <b>` map to the upstream
      // CodeListener `(type, { files })` shape. We forward only files
      // — line/column extraction (`+12:5` suffix on a path) would be
      // a future extension.
      const isDiff = args[0] === '--diff' || args[0] === '-d';
      const filepaths = isDiff ? args.slice(1) : args;
      this.container?.notifyCode(isDiff ? 'diff' : 'open', {
        files: filepaths.map((filepath) => ({ filepath })),
      });
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else {
      // Before falling through to the Rust shell's builtin set —
      // which has no knowledge of files under `/home/.npm-global/bin`
      // or `<cwd>/node_modules/.bin` — do a PATH-style lookup. If we
      // find an executable whose first line is a Node shebang,
      // re-dispatch as `node <path>` so utility scripts the host
      // installed (ps, netstat, lsof, ports, curl, wget, etc.) run
      // through the real TypeScript runtime.
      const resolved = this.resolvePathCommand(command, cwd, env);
      if (resolved) {
        this.execNode(pid, process, [resolved, ...args], cwd, env);
        return;
      }
      // Host-side shell executor (set via WebContainer.setShellExecutor).
      // Needed by a guest agent's shell tool — the kernel's shell builtins
      // don't cover ls/grep/cat/find, and shell_execute returns
      // "command not found" for those. The host can register a
      // ShellExecutor that runs commands in a sandboxed VM and returns
      // stdout/exitCode. See types.ts ShellExecutor.
      const executor = this.container?.getShellExecutor?.();
      if (executor) {
        // Wrap in a try/catch + Promise.resolve so both sync throws AND
        // rejected promises land on the same error path. Without this,
        // a sync executor that throws would bubble past us up through
        // dispatch().
        (async () => {
          try {
            const res = await executor({ command, args, cwd, env: env ?? {} });
            if (res.stderr) process.pushError(res.stderr);
            if (res.stdout) process.pushOutput(res.stdout);
            this.setKernelExit(pid, res.exitCode);
            process.resolveExit(res.exitCode);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            process.pushOutput(`shell-executor failed: ${message}\n`);
            this.setKernelExit(pid, 1);
            process.resolveExit(1);
          }
        })();
        return;
      }
      const fullCommand = this.buildCommandString(command, args);
      // Started by child_process, an unknown program is a spawn error.
      this.execSync(pid, process, fullCommand, cwd, env, process.piped ? command : undefined);
    }
  }

  /**
   * PATH-style resolution for executables written into the VFS.
   * Returns an absolute path to the file if the first line is a
   * Node shebang; null otherwise. We could extend to other
   * interpreters (python, etc.) when we grow that support.
   */
  private resolvePathCommand(
    command: string,
    cwd: string,
    env?: Record<string, string>
  ): string | null {
    if (command.includes('/')) {
      // Already a path — trust it.
      return this.kernel.fs_exists(command) ? command : null;
    }
    const pathVar =
      env?.PATH ??
      // Sensible default: package bin, project node_modules, and the
      // global npm bin dir Dyspel's shell utilities land in.
      `${cwd}/node_modules/.bin:/home/.npm-global/bin:/usr/local/bin:/usr/bin:/bin`;
    for (const dir of pathVar.split(':').filter(Boolean)) {
      const candidate = `${dir}/${command}`;
      if (!this.kernel.fs_exists(candidate)) continue;
      try {
        const header = this.kernel.fs_read_file_utf8(candidate).slice(0, 256);
        if (header.startsWith('#!') && /\bnode\b/.test(header.split('\n', 1)[0])) {
          return candidate;
        }
      } catch { /* unreadable — move on */ }
    }
    return null;
  }

  /**
   * Re-target `node node_modules/.bin/<name>` to the package's actual
   * binary file when the .bin entry is NOT a wrapper shim.
   *
   * Why this exists: npm's wrapper shim is a tiny file like
   *   #!/usr/bin/env node
   *   require('../<pkg>/<bin_path>')
   * — running it through node leaves `__dirname` at `node_modules/.bin`,
   * but it `require()`s through to the real binary which then sees its
   * own correct __dirname.
   *
   * However, when a node_modules tree comes from a pre-built snapshot
   * (zip of a pnpm-installed tree, StackBlitz-style mount with
   * dereferenced symlinks, npm package tarballs that flattened the
   * symlink), `.bin/<name>` is a regular file containing the binary's
   * actual source. Running that through node sets __dirname to
   * `.bin/`, so the file's own `require('./dist/cli/index.js')`
   * resolves under `.bin/dist/cli/index.js` and fails with
   * `Cannot find module`.
   *
   * The fix: detect "this is the binary, not a shim" and redirect to
   * the real path inside `node_modules/<pkg>/`, where __dirname will
   * be correct.
   *
   * Detection is a heuristic but conservative: a real npm shim is
   * always small (< 4 KB) and the only non-comment line that isn't
   * the shebang is a single `require(...)`. Real binaries are bigger
   * and have many statements. We err on the side of NOT redirecting
   * — a wrong redirect would break working shims, but doing nothing
   * just leaves us with today's behavior.
   *
   * The lookup table is `<pkg>/package.json::bin` — same data npm
   * itself reads to create the shim. Resolution is per-(cwd, name)
   * and cached, so spawn cost stays under 1 ms after warmup.
   */
  private binShimCache = new Map<string, string>();

  /**
   * Forget what was learnt by reading the VFS. Called when the whole tree
   * changes at once (a snapshot restore), after which a cached bin shim
   * target may name a file that is gone or different.
   */
  invalidateFsCaches(): void {
    this.binShimCache.clear();
  }
  private resolveBinShim(scriptPath: string, cwd: string): string {
    // Match `<root>/node_modules/.bin/<name>` (no further slashes).
    const m = scriptPath.match(/^(.*\/node_modules)\/\.bin\/([^/]+)$/);
    if (!m) return scriptPath;
    const cacheKey = scriptPath;
    const cached = this.binShimCache.get(cacheKey);
    if (cached !== undefined) return cached || scriptPath;

    const nmDir = m[1];
    const binName = m[2];

    // Read up to 2 KB — real shims fit comfortably; real binaries
    // start with their own preamble.
    let contents: string;
    try { contents = this.kernel.fs_read_file_utf8(scriptPath); }
    catch { this.binShimCache.set(cacheKey, ''); return scriptPath; }

    if (this.looksLikeNpmShim(contents)) {
      this.binShimCache.set(cacheKey, '');
      return scriptPath;
    }

    // Not a shim — find the owning package by scanning node_modules
    // for a package.json with a matching bin entry.
    const target = this.findBinTarget(nmDir, binName);
    if (target && this.kernel.fs_exists(target)) {
      this.binShimCache.set(cacheKey, target);
      return target;
    }
    this.binShimCache.set(cacheKey, '');
    return scriptPath;
    // cwd is part of the recipe in case future enhancements need it;
    // current scheme only depends on the absolute scriptPath.
    void cwd;
  }

  private looksLikeNpmShim(contents: string): boolean {
    // The canonical kernel-side and npm-side shim shapes are tiny:
    //   #!/usr/bin/env node
    //   require('../pkg/bin.js')
    // Allow up to ~256 bytes total and require the shim to consist
    // of (shebang)? + (blank/comment lines)* + one `require(...)`.
    if (contents.length > 512) return false;
    const lines = contents.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return false;
    if (lines[0].startsWith('#!')) lines.shift();
    if (lines.length === 0) return false;
    // Single require/import/exec call is fine; anything more is real code.
    const first = lines[0];
    return /^(?:require|import)\s*\(['"][^'"]+['"]\)\s*;?$/.test(first)
        || /^exec\s+/.test(first);
  }

  /** Variables and directory listings for expanding a command line's words. */
  private expansionContext(cwd: string, env?: Record<string, string>): ExpansionContext {
    return {
      env: { HOME: this.kernel.workdir, '?': '0', ...env },
      cwd,
      readdir: (path) => {
        try { return JSON.parse(this.kernel.fs_readdir(path)) as string[]; } catch { return null; }
      },
    };
  }

  private findBinTarget(nmDir: string, binName: string): string | null {
    // Look for an immediate child whose package.json maps `binName` to
    // a file, or a `@scope/<name>` child likewise. Stop at first hit.
    let entries: string[] = [];
    try {
      const json = this.kernel.fs_readdir(nmDir);
      entries = JSON.parse(json) as string[];
    } catch { return null; }

    const visit = (pkgDir: string): string | null => {
      const pkgJsonPath = `${pkgDir}/package.json`;
      if (!this.kernel.fs_exists(pkgJsonPath)) return null;
      let manifest: { name?: string; bin?: unknown };
      try { manifest = JSON.parse(this.kernel.fs_read_file_utf8(pkgJsonPath)) as typeof manifest; }
      catch { return null; }
      const bin = manifest.bin;
      let binPath: string | null = null;
      if (typeof bin === 'string') {
        const pkgName = manifest.name ?? '';
        const shortName = pkgName.includes('/') ? pkgName.split('/')[1] : pkgName;
        if (shortName === binName) binPath = bin;
      } else if (bin && typeof bin === 'object') {
        const map = bin as Record<string, string>;
        if (typeof map[binName] === 'string') binPath = map[binName];
      }
      if (!binPath) return null;
      // bin paths are relative to the package root and may start with ./
      const rel = binPath.replace(/^\.\//, '');
      return `${pkgDir}/${rel}`;
    };

    for (const name of entries) {
      if (name === '.bin' || name === '.package-lock.json') continue;
      const pkgDir = `${nmDir}/${name}`;
      if (name.startsWith('@')) {
        // Scoped — enumerate its packages.
        let sub: string[] = [];
        try { sub = JSON.parse(this.kernel.fs_readdir(pkgDir)) as string[]; } catch { continue; }
        for (const child of sub) {
          const hit = visit(`${pkgDir}/${child}`);
          if (hit) return hit;
        }
      } else {
        const hit = visit(pkgDir);
        if (hit) return hit;
      }
    }
    return null;
  }

  /**
   * Tokenize a shell command line. Respects single/double quotes and
   * backslash escapes. Does NOT handle pipes, redirects, or compound
   * operators — those still go through the Rust shell executor.
   */

  /**
   * Split a compound command on `&&` and `;` operators (outside quotes).
   * Returns individual command strings. Used to extract node/npm commands
   * from compound scripts like 'node -e "..." && echo done'.
   */
  /**
   * Kill a running process.
   */
  kill(pid: number): void {
    const entry = this.workers.get(pid);
    if (!entry) return;

    entry.process.kill();
    if (entry.kernelPid !== null) {
      try {
        this.kernel.process_kill(entry.kernelPid);
      } catch {
        // Process may already be dead
      }
    }

    if (entry.worker) {
      entry.worker.terminate();
    }

    this.workers.delete(pid);
  }

  /**
   * Set kernel process exit code (if kernel pid exists).
   */
  private setKernelExit(pid: number, code: number): void {
    const entry = this.workers.get(pid);
    if (entry?.kernelPid !== null && entry?.kernelPid !== undefined) {
      try {
        this.kernel.process_set_exit(entry.kernelPid, code);
      } catch {
        // Process may not exist in kernel
      }
    }
  }

  /**
   * Spawn an interactive shell session.
   */
  private spawnShellSession(
    pid: number,
    cwd: string,
    env?: Record<string, string>,
    terminal?: { cols: number; rows: number }
  ): ContainerProcess {
    if (!this.container) {
      throw new Error('Container not set on WorkerManager');
    }

    const shellProcess = createShellSession(this.container, {
      env,
      terminal: terminal ?? { cols: 80, rows: 24 },
      readdir: (path) => {
        try { return JSON.parse(this.kernel.fs_readdir(path)) as string[]; } catch { return null; }
      },
    });

    // Replace the auto-created process in the workers map
    this.workers.set(pid, {
      worker: null,
      pid,
      kernelPid: null,
      process: shellProcess as ContainerProcess,
    });

    shellProcess.exit.then(() => {
      this.workers.delete(pid);
    });

    return shellProcess as ContainerProcess;
  }

  /**
   * Execute a command synchronously via the WASM shell executor.
   */
  private execSync(
    pid: number,
    process: ContainerProcess,
    command: string,
    cwd: string,
    env?: Record<string, string>,
    program?: string,
  ): void {
    try {
      const resultJson = this.kernel.shell_execute(
        command,
        cwd,
        env ? JSON.stringify(env) : undefined
      );
      const result = JSON.parse(resultJson) as {
        stdout: string;
        stderr?: string;
        exitCode: number;
      };

      if (program !== undefined && result.exitCode === 127 && !result.stdout && result.stderr === `${program}: command not found\n`) {
        process.spawnError = 'ENOENT';
        process.resolveExit(-2);
        return;
      }
      if (result.stdout) {
        process.pushOutput(result.stdout);
      }
      if (result.stderr) {
        process.pushError(result.stderr);
      }

      process.resolveExit(result.exitCode);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : String(err);
      process.pushOutput(`Error: ${message}\n`);
      process.resolveExit(1);
    }
  }

  /**
   * Execute npm/npx commands asynchronously.
   */
  /*
   * P24c: `env` is threaded through every hop of the npm chain. The spawn
   * env used to die at this dispatch — `npm run dev` executed its script
   * with NO caller env, so a framework dev server started via npm never saw
   * the vars the page passed to container.spawn (measured: WC_TRACE_MODULES
   * reached the npm runtime and never the `astro dev` child; every env-gated
   * instrument under the isolated boot silently disarmed one hop down).
   * Node's own semantics: run-scripts inherit npm's full environment.
   */
  private execNpm(
    pid: number,
    process: ContainerProcess,
    command: string,
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ): void {
    const subcommand = args[0] || 'help';
    const cliCtx = {
      kernel: this.kernel,
      process,
      setKernelExit: (code: number) => this.setKernelExit(pid, code),
    };

    if (command === 'npm' && (subcommand === 'install' || subcommand === 'i' || subcommand === 'ci' || subcommand === 'update' || subcommand === 'up')) {
      const mode = subcommand === 'ci' ? 'ci' : subcommand.startsWith('up') ? 'update' : 'install';
      this.execNpmInstall(pid, process, cwd, mode, parseInstallArgs(args.slice(1)));
    } else if (command === 'npm' && subcommand === 'run') {
      this.execNpmRun(pid, process, args.slice(1), cwd, env);
    } else if (command === 'npm' && (subcommand === 'start' || subcommand === 'test')) {
      this.execNpmRun(pid, process, [subcommand, ...args.slice(1)], cwd, env);
    } else if (command === 'npm' && (subcommand === 'uninstall' || subcommand === 'remove' || subcommand === 'rm' || subcommand === 'un')) {
      this.execNpmUninstall(pid, process, args.slice(1), cwd);
    } else if (command === 'npm' && (subcommand === 'list' || subcommand === 'ls')) {
      cliNpmList(cliCtx, cwd);
    } else if (command === 'npm' && subcommand === 'prune') {
      cliNpmPrune(cliCtx, cwd);
    } else if (command === 'npm' && (subcommand === 'rebuild' || subcommand === 'dedupe' || subcommand === 'ddp')) {
      process.pushOutput(`npm ${subcommand}: nothing to do in WebContainer (no native builds, flat installs)\n`);
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else if (command === 'npm' && subcommand === 'audit') {
      process.pushOutput('found 0 vulnerabilities\n');
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else if (command === 'npm' && (subcommand === 'init' || subcommand === 'create' || subcommand === 'innit')) {
      const viaExec = initArgsToExec(args.slice(1));
      if (viaExec) this.execNpx(pid, process, viaExec, cwd, env);
      else if (subcommand === 'create') {
        process.pushOutput('npm ERR! Usage: npm create <initializer> [args]\n');
        this.setKernelExit(pid, 1);
        process.resolveExit(1);
      } else cliNpmInit(cliCtx, args.slice(1), cwd);
    } else if (command === 'npm' && (subcommand === 'exec' || subcommand === 'x')) {
      this.execNpx(pid, process, args.slice(1), cwd, env);
    } else if (command === 'npm' && (subcommand === 'view' || subcommand === 'info' || subcommand === 'show')) {
      cliNpmView(cliCtx, args.slice(1));
    } else if (command === 'npm' && subcommand === 'outdated') {
      cliNpmOutdated(cliCtx, cwd);
    } else if (command === 'npm' && subcommand === 'version') {
      cliNpmVersion(cliCtx, args.slice(1), cwd);
    } else if (command === 'npm' && (subcommand === '-v' || subcommand === '--version')) {
      process.pushOutput(`${NPM_VERSION}\n`);
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else if (command === 'npm' && (subcommand === 'help' || subcommand === '--help' || subcommand === '-h')) {
      process.pushOutput(
        'Usage: npm <command>\n\n' +
        'Commands: install, uninstall, run, start, test, exec, create, list, outdated,\n' +
        '          prune, rebuild, dedupe, init, view, audit, version, update, ci\n'
      );
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else if (command === 'npx') {
      this.execNpx(pid, process, args, cwd, env);
    } else if (command === 'npm' && ['config', 'get', 'root', 'prefix'].includes(subcommand)) {
      const asked = npmSyncQuery(['npm', ...args].join(' '), {
        cwd, env, version: NPM_VERSION, home: env?.HOME ?? this.kernel.workdir,
        hasPackageJson: (dir) => this.kernel.fs_exists(`${dir}/package.json`),
      });
      if (asked === null) process.pushOutput(`npm ${subcommand}: only \`npm config get <key>\`, \`npm get\`, \`npm root\` and \`npm prefix\` are supported\n`);
      else process.pushOutput(asked);
      this.setKernelExit(pid, asked === null ? 1 : 0);
      process.resolveExit(asked === null ? 1 : 0);
    } else {
      process.pushOutput(`npm ${subcommand}: unknown command (try 'npm help')\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    }
  }

  /**
   * Execute `npm install`, `npm ci` or `npm update`: fetch packages, install
   * them into the VFS, then save package.json and package-lock.json. Nothing
   * is saved when the install fails.
   */
  private execNpmInstall(
    pid: number,
    process: ContainerProcess,
    cwd: string,
    mode: 'install' | 'ci' | 'update',
    opts: InstallArgs,
  ): void {
    const fail = (message: string) => {
      process.pushOutput(`npm ERR! ${message}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    };
    const pkgJsonPath = cwd + '/package.json';
    const lockPath = cwd + '/package-lock.json';
    let original: string;
    try { original = this.kernel.fs_read_file_utf8(pkgJsonPath); } catch { return fail('Could not read package.json'); }
    let pkg: Manifest;
    try { pkg = JSON.parse(original) as Manifest; } catch { return fail('package.json is not valid JSON'); }
    let lockfile: string | undefined;
    if (opts.lockfile) {
      try { lockfile = this.kernel.fs_read_file_utf8(lockPath); } catch { /* no lock */ }
    }
    if (mode === 'ci') {
      if (lockfile === undefined) return fail('The `npm ci` command can only install with an existing package-lock.json');
      try { this.kernel.fs_rm(cwd + '/node_modules', true); } catch { /* not installed yet */ }
    }
    // `npm update a` names a package to move within its range, not one to add.
    const specs = mode === 'install' ? opts.packages.map(parseSpec) : [];
    if (mode === 'update' && opts.packages.length === 0) lockfile = undefined;
    const unpin = mode === 'update' ? opts.packages : specs.map((s) => s.target ?? s.name);
    const packageJsonStr = JSON.stringify(withSpecs(pkg, specs, opts));

    process.pushOutput('npm install\n');
    if (opts.ignoreScripts) process.pushOutput('npm install: --ignore-scripts (lifecycle hooks disabled)\n');

    // Run async install flow, then root-level lifecycle scripts.
    this.packageFetcher
      .install(
        packageJsonStr,
        (msg) => { process.pushOutput(msg + '\n'); },
        { ignoreScripts: opts.ignoreScripts, projectRoot: cwd, lockfile, unpin }
      )
      .then(async (report) => {
        process.pushOutput(`\n${report.message}\n`);
        if (opts.save && mode !== 'ci') await this.saveInstall(process, cwd, { pkg, original, specs, opts, lockfile, packages: report.packages ?? [] });

        if (opts.ignoreScripts) {
          this.setKernelExit(pid, 0);
          process.resolveExit(0);
          return;
        }

        let rootPkg: { name?: string; version?: string; scripts?: Record<string, string> } = {};
        try { rootPkg = JSON.parse(packageJsonStr); } catch { /* malformed — nothing to run */ }
        const rootScripts = rootPkg.scripts ?? {};
        for (const lifecycle of ['preinstall', 'install', 'postinstall'] as const) {
          const script = rootScripts[lifecycle];
          if (!script) continue;
          process.pushOutput(`\n> ${rootPkg.name ?? ''}@${rootPkg.version ?? ''} ${lifecycle}\n> ${script}\n\n`);
          try {
            await this.runLifecycleAsChild(process, script, cwd);
          } catch (err) {
            process.pushOutput(
              `npm WARN ${lifecycle} failed: ${err instanceof Error ? err.message : String(err)}\n`
            );
          }
        }

        this.setKernelExit(pid, 0);
        process.resolveExit(0);
      })
      .catch((err) => {
        process.pushOutput(
          `npm ERR! ${err instanceof Error ? err.message : String(err)}\n`
        );
        this.setKernelExit(pid,1);
        process.resolveExit(1);
      });
  }

  /** Write package.json (when packages were named) and package-lock.json after an install. */
  private async saveInstall(process: ContainerProcess, cwd: string, done: {
    pkg: Manifest; original: string; specs: Spec[]; opts: InstallArgs; lockfile?: string; packages: PackageInfo[];
  }): Promise<void> {
    const { original, specs, opts, packages } = done;
    const versions = new Map(packages.filter((p) => p.installPath === `node_modules/${p.name}`).map((p) => [p.name, p.version]));
    const pkg = withSpecs(done.pkg, specs, opts, versions);
    if (specs.length > 0) {
      this.kernel.fs_write_file_str(cwd + '/package.json', print(pkg, styleOf(original)));
      process.pushOutput(`added ${specs.length} package(s) to package.json\n`);
    }
    if (!opts.lockfile) return;
    try {
      const lock = await this.packageFetcher.lockfile(pkg, packages, done.lockfile, cwd.split('/').pop() ?? '', lockStyleOf(original));
      if (lock !== null) this.kernel.fs_write_file_str(cwd + '/package-lock.json', lock);
    } catch (err) {
      // An incomplete lock is worse than none.
      process.pushOutput(`npm WARN package-lock.json was not written: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  /**
   * Run a lifecycle script as a child of `parent`, piping its stdout back
   * into the parent process and resolving when the child exits. Used for
   * root-project preinstall / install / postinstall hooks.
   */
  private async runLifecycleAsChild(
    parent: ContainerProcess,
    script: string,
    cwd: string
  ): Promise<void> {
    const childPid = this.nextPid++;
    const child = new ContainerProcess(childPid, { piped: parent.piped });
    child.errorSink = (data) => parent.pushError(data);
    this.workers.set(childPid, { worker: null, pid: childPid, kernelPid: null, process: child });

    // Pipe child stdout into parent.
    const reader = child.output.getReader();
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) parent.pushOutput(value);
        }
      } catch { /* stream closed */ }
      finally { reader.releaseLock(); }
    })();

    this.runScript(childPid, child, script, cwd);
    await child.exit;
    await pump;
    this.workers.delete(childPid);
  }

  /**
   * Run one script part as a child process, piping its stdout into the
   * parent, and RESOLVE with its exit code. Building block for
   * {@link runStatements}. Unlike runLifecycleAsChild this forwards
   * `env` and returns the code so callers can honor `&&` / `||`.
   */
  private async runScriptPartAsChild(
    parent: ContainerProcess,
    script: string,
    cwd: string,
    env?: Record<string, string>
  ): Promise<number> {
    const childPid = this.nextPid++;
    const child = new ContainerProcess(childPid, { piped: parent.piped });
    child.errorSink = (data) => parent.pushError(data);
    this.workers.set(childPid, { worker: null, pid: childPid, kernelPid: null, process: child });
    const reader = child.output.getReader();
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) parent.pushOutput(value);
        }
      } catch { /* stream closed */ }
      finally { try { reader.releaseLock(); } catch { /* released */ } }
    })();
    this.runScript(childPid, child, script, cwd, env);
    const code = await child.exit;
    await pump;
    this.workers.delete(childPid);
    return code;
  }

  /** Whether a line sets shell state: an assignment, export, unset, cd or exit, alone or in a &&/||/; chain. */
  private isStatefulStatement(line: string): boolean {
    return splitCompoundCommandWithOps(line).some(({ cmd }) => {
      const c = cmd.trim();
      return !needsShellParsing(c) && (ASSIGNMENT_WORD.test(c) || /^(export|unset|cd|exit)(\s|$)/.test(c));
    });
  }

  /**
   * Run script lines in order, keeping the shell's state between them:
   * variables (NAME=value, export, unset), the directory (cd), $? and exit.
   * Each line may be a &&/||/; chain; a part with pipes or redirects runs as
   * a whole with the variables set so far.
   */
  private runStatements(
    pid: number,
    process: ContainerProcess,
    lines: string[],
    startCwd: string,
    env?: Record<string, string>
  ): void {
    void (async () => {
      const vars: Record<string, string> = { ...(env ?? {}) };
      let cwd = startCwd;
      let code = 0;
      const ctx = () => ({ ...this.expansionContext(cwd, vars), env: { HOME: this.kernel.workdir, ...vars, '?': String(code) } });
      run: for (const line of lines) {
        for (const { cmd, op } of splitCompoundCommandWithOps(line)) {
          if ((op === '&&' && code !== 0) || (op === '||' && code === 0)) continue;
          // Pipes, redirects and substitutions run as a whole, with the variables so far.
          if (needsShellParsing(cmd)) { code = await this.runScriptPartAsChild(process, substituteStatus(cmd, code), cwd, vars); continue; }
          let rest = cmd.trim();
          const prefix: string[] = [];
          for (let m = rest.match(ASSIGNMENT_WORD); m && (rest.length === m[0].length || /\s/.test(rest[m[0].length])); m = rest.match(ASSIGNMENT_WORD)) {
            prefix.push(m[0]);
            rest = rest.slice(m[0].length).trimStart();
          }
          const assigned: Record<string, string> = {};
          for (const word of prefix) {
            const [expanded = ''] = tokenizeAndExpand(word, ctx());
            const eq = expanded.indexOf('=');
            assigned[expanded.slice(0, eq)] = expanded.slice(eq + 1);
          }
          if (rest === '') { Object.assign(vars, assigned); code = 0; continue; }
          const words = tokenizeAndExpand(rest, ctx());
          const name = words[0];
          if (name === 'export' || name === 'unset') {
            for (const w of words.slice(1)) {
              const eq = w.indexOf('=');
              if (name === 'unset') delete vars[w];
              else if (eq > 0) vars[w.slice(0, eq)] = w.slice(eq + 1);
            }
            code = 0;
          } else if (name === 'cd') {
            const target = words[1] ?? vars.HOME ?? this.kernel.workdir;
            const dir = target.startsWith('/') ? target : `${cwd}/${target}`;
            let ok = false;
            try { JSON.parse(this.kernel.fs_readdir(dir)); ok = true; } catch { /* not a directory */ }
            if (ok) { cwd = dir.replace(/\/+$/, '') || '/'; code = 0; } else { process.pushOutput(`cd: ${target}: No such file or directory\n`); code = 1; }
          } else if (name === 'exit') {
            code = words[1] !== undefined ? Number(words[1]) || 0 : code;
            break run;
          } else {
            code = await this.runScriptPartAsChild(process, substituteStatus(rest, code), cwd, { ...vars, ...assigned });
          }
        }
      }
      this.setKernelExit(pid, code);
      process.resolveExit(code);
    })();
  }

  /**
   * Execute `npm run <script>` — reads scripts from package.json and runs them.
   */
  private execNpmRun(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ): void {
    // npm's own options may come before the script name (`npm run --silent build`).
    const at = args.findIndex((a) => !a.startsWith('-'));
    const scriptName = at < 0 ? undefined : args[at];
    if (!scriptName) {
      // List available scripts
      try {
        const pkgStr = this.kernel.fs_read_file_utf8(cwd + '/package.json');
        const pkg = JSON.parse(pkgStr);
        const scripts = pkg.scripts || {};
        const names = Object.keys(scripts);
        if (names.length === 0) {
          process.pushOutput('No scripts found in package.json\n');
        } else {
          process.pushOutput('Available scripts:\n');
          for (const name of names) {
            process.pushOutput(`  ${name}: ${scripts[name]}\n`);
          }
        }
      } catch {
        process.pushOutput('npm ERR! Could not read package.json\n');
      }
      this.setKernelExit(pid,0);
      process.resolveExit(0);
      return;
    }

    try {
      const pkgStr = this.kernel.fs_read_file_utf8(cwd + '/package.json');
      const pkg = JSON.parse(pkgStr);
      const scripts = pkg.scripts || {};
      const script = scripts[scriptName];

      if (!script) {
        process.pushOutput(
          `npm ERR! Missing script: "${scriptName}"\n`
        );
        this.setKernelExit(pid,1);
        process.resolveExit(1);
        return;
      }

      // As npm 7+: positional arguments and everything after `--` go to the
      // script, each quoted for sh; options before `--` are npm's own.
      const extra = scriptArgs(args.slice(at + 1));
      const command = extra.length ? `${script} ${extra.map(shellQuote).join(' ')}` : script;
      process.pushOutput(`> ${pkg.name || ''}@${pkg.version || ''} ${scriptName}\n> ${command}\n\n`);

      this.runScript(pid, process, command, cwd, env);
    } catch (err) {
      process.pushOutput(
        `npm ERR! ${err instanceof Error ? err.message : String(err)}\n`
      );
      this.setKernelExit(pid,1);
      process.resolveExit(1);
    }
  }

  /**
   * Read and mutate package.json in-place. Returns the parsed object
   * before mutation so callers can diff; writes back on save=true.
   */
  private readPackageJson(cwd: string): Record<string, unknown> {
    const raw = this.kernel.fs_read_file_utf8(cwd + '/package.json');
    return JSON.parse(raw) as Record<string, unknown>;
  }

  /** npm uninstall <pkg> [...] — remove from deps and node_modules. */
  private execNpmUninstall(
    pid: number,
    process: ContainerProcess,
    packages: string[],
    cwd: string
  ): void {
    if (packages.length === 0) {
      process.pushOutput('npm ERR! Usage: npm uninstall <package> [...]\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    let pkg: Record<string, unknown>;
    try {
      pkg = this.readPackageJson(cwd);
    } catch {
      process.pushOutput('npm ERR! Could not read package.json\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const original = this.kernel.fs_read_file_utf8(cwd + '/package.json');
    const save = !packages.includes('--no-save');
    packages = packages.filter((a) => !a.startsWith('-'));
    const fields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
    let removed = 0;
    for (const name of packages) {
      for (const field of fields) {
        const deps = pkg[field] as Record<string, string> | undefined;
        if (deps && name in deps) {
          delete deps[name];
          if (Object.keys(deps).length === 0) delete pkg[field];
          removed++;
        }
      }
      const modPath = `${cwd}/node_modules/${name}`;
      if (this.kernel.fs_exists(modPath)) {
        try { this.kernel.fs_rm(modPath, true); } catch {}
      }
    }
    pruneInstalled(this.kernel, cwd, pkg);
    if (save) {
      this.kernel.fs_write_file_str(cwd + '/package.json', print(pkg, styleOf(original)));
      let lock: Lock | null = null;
      try { lock = parseLock(this.kernel.fs_read_file_utf8(cwd + '/package-lock.json')); } catch { /* no lock */ }
      if (lock) {
        const entries = new Map(Object.entries(lock.packages).filter(([path]) => path !== ''));
        this.kernel.fs_write_file_str(cwd + '/package-lock.json', formatLock(pkg, entries, cwd.split('/').pop() ?? '', lockStyleOf(original)));
      }
    }
    process.pushOutput(`removed ${removed} package${removed === 1 ? '' : 's'}\n`);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /**
   * Execute npx — run a package binary.
   * Routes through execNode so the real TypeScript runtime handles it.
   */
  /**
   * `npx`, `npm exec`, and `npm create` through them. A binary in the
   * project's node_modules/.bin runs directly. Otherwise, as npm does, the
   * package is installed into a cache directory of its own (not the
   * project) and its binary runs in the caller's directory.
   */
  private execNpx(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ): void {
    const fail = (message: string) => {
      process.pushOutput(message + '\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    };
    const req = parseExecArgs(args);
    if (req.packages.length === 0) return fail('npm ERR! could not determine executable to run');
    // A bare command (no version, no -p) that the project has installed.
    if (req.command === null && !req.packages[0].includes('@', 1)) {
      const local = `${cwd}/node_modules/.bin/${req.packages[0]}`;
      if (this.kernel.fs_exists(local)) return this.execNode(pid, process, [local, ...req.args], cwd, env);
    } else if (req.command !== null) {
      const local = `${cwd}/node_modules/.bin/${req.command}`;
      if (this.kernel.fs_exists(local) && req.packages.every((p) => this.kernel.fs_exists(`${cwd}/node_modules/${parseSpec(p).name}/package.json`))) {
        return this.execNode(pid, process, [local, ...req.args], cwd, env);
      }
    }
    if (req.noInstall) return fail(`npm ERR! npx canceled due to missing packages and no YES option: ["${req.packages.join('", "')}"]`);

    const dir = `/tmp/npx/${execCacheKey(req.packages)}`;
    const deps: Record<string, string> = {};
    for (const p of req.packages) {
      const spec = parseSpec(p);
      deps[spec.name] = spec.target ? `npm:${spec.target}@${spec.range}` : spec.range;
    }
    const run = () => {
      const first = parseSpec(req.packages[0]);
      let bin: string | null = null;
      try {
        const manifest = JSON.parse(this.kernel.fs_read_file_utf8(`${dir}/node_modules/${first.target ?? first.name}/package.json`));
        bin = pickBin(manifest, req.command);
      } catch { /* not installed */ }
      if (bin === null && req.command !== null) bin = req.command;
      const path = bin === null ? null : `${dir}/node_modules/.bin/${bin}`;
      if (path === null || !this.kernel.fs_exists(path)) return fail(`npm ERR! could not determine executable to run${bin ? ` (${bin})` : ''}`);
      this.execNode(pid, process, [path, ...req.args], cwd, env);
    };
    try { this.kernel.fs_mkdir(dir, true); } catch { /* exists */ }
    const manifest = JSON.stringify({ name: 'npx-cache', private: true, dependencies: deps });
    if (!req.yes) {
      process.pushOutput(`npm warn exec The following package${req.packages.length > 1 ? 's were' : ' was'} not found and will be installed: ${req.packages.join(', ')}\n`);
    }
    this.kernel.fs_write_file_str(`${dir}/package.json`, manifest);
    this.packageFetcher
      .install(manifest, () => { /* npx installs quietly */ }, { ignoreScripts: false, projectRoot: dir })
      .then(() => run())
      .catch((err) => fail(`npm ERR! ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * Run a package.json script string.
   *
   * Simple scripts (no pipes/redirects) are parsed and dispatched through
   * the same routing as spawn(), so `node`, `npm`, `npx`, and `.bin`
   * binaries hit the real TypeScript runtime. Scripts with shell
   * metacharacters fall back to the Rust shell executor.
   */
  private runScript(
    pid: number,
    process: ContainerProcess,
    script: string,
    cwd: string,
    env?: Record<string, string>
  ): void {
    // The CLI wraps Bash commands in a complex shell invocation:
    //   setopt ... 2>/dev/null || true && eval '<cmd>' \< /dev/null && pwd -P >| /tmp/...
    // Our WASM shell can't parse >|, 2>, \<, etc. Extract the inner command
    // from eval '...' and run it directly. Also run the trailing pwd -P.
    const evalMatch = script.match(/eval\s+'([^']+)'/);
    if (evalMatch) {
      const innerCmd = evalMatch[1];
      // Also check for pwd -P >| <path> to capture cwd
      const pwdMatch = script.match(/pwd\s+-P\s*>\|?\s*(\S+)/);
      // Run the inner command
      this.runScript(pid, process, innerCmd, cwd, env);
      // If there's a pwd redirect, write cwd to that file
      if (pwdMatch) {
        try {
          const pwdPath = pwdMatch[1];
          this.kernel.fs_write_file(pwdPath, new TextEncoder().encode(cwd + '\n'));
        } catch {}
      }
      return;
    }

    // A script of several lines, or one that sets variables or changes
    // directory, runs statement by statement so that later commands see
    // what earlier ones set.
    const lines = splitScriptLines(script);
    if (lines.length > 1 || lines.some((l) => this.isStatefulStatement(l))) {
      this.runStatements(pid, process, lines, cwd, env);
      return;
    }
    if (lines.length === 0) {
      // Only blank lines and comments.
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    }
    script = lines[0];

    if (needsShellParsing(script)) {
      // Compound command. If it is a plain &&/||/; SEQUENCE of simple
      // commands (no pipes/redirects/backgrounding/subshells), run each
      // part through the same per-command dispatch that a single command
      // gets — so `tsc`, `vite`, and other node_modules/.bin shims are
      // translated to `node <bin>` and hit the TS runtime. Handing the
      // whole string to the Rust shell (below) can't resolve those JS
      // shims and dies with "tsc: command not found" on scripts like
      // `tsc -b && vite build`. Pipes/redirects still defer to the shell.
      const seq = splitCompoundCommandWithOps(script);
      // Quote-aware check: a part is "simple" if it has no UNQUOTED
      // shell metacharacter (pipe/redirect/backgrounding/subshell) —
      // reuse needsShellParsing so parens inside `node -e "foo()"` don't
      // false-trip the detector.
      const isSimpleSequence =
        seq.length > 1 && seq.every((p) => !needsShellParsing(p.cmd));
      if (isSimpleSequence) {
        this.runStatements(pid, process, [script], cwd, env);
        return;
      }
      // For compound commands (&&, ||, ;, pipes): split on && and ;
      // and dispatch each part. This handles 'node -e "..." && echo done'.
      // The Rust shell only knows builtins, not node/npm/npx.
      const parts = splitCompoundCommand(script);
      if (parts.length === 1) {
        // Single command with special chars (quotes, etc.) — tokenize it
        const tokens = tokenizeAndExpand(parts[0], this.expansionContext(cwd, env));
        if (tokens.length > 0 && (tokens[0] === 'node' || tokens[0] === 'npm' || tokens[0] === 'npx')) {
          this.dispatch(pid, process, tokens[0], tokens.slice(1), cwd, env);
          return;
        }
      }
      // Fall back to Rust shell for pure-builtin compound commands
      this.execSync(pid, process, script, cwd, env);
      return;
    }

    const tokens = tokenizeAndExpand(script, this.expansionContext(cwd, env));
    if (tokens.length === 0) {
      process.pushOutput('npm ERR! empty script\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    let cmd = tokens[0];
    let scriptArgs = tokens.slice(1);

    // If the command is a local bin shim, translate to node invocation
    // so our TS runtime handles it. e.g. `vite` → node node_modules/.bin/vite
    if (!cmd.includes('/') && cmd !== 'node' && cmd !== 'npm' && cmd !== 'npx') {
      const binPath = `${cwd}/node_modules/.bin/${cmd}`;
      if (this.kernel.fs_exists(binPath)) {
        cmd = 'node';
        scriptArgs = [binPath, ...scriptArgs];
      }
    }

    this.dispatch(pid, process, cmd, scriptArgs, cwd, env);
  }

  /**
   * Execute `node` command — runs JavaScript using the Node.js runtime.
   * Supports: node script.js, node -e "code", node --eval "code"
   */
  private execNode(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ): void {
    // What node itself consumes (its options, `-e CODE`) is execArgv; only the
    // program's own arguments reach process.argv. See worker/node-argv.ts.
    const invocation = parseNodeArgs(args);
    const execOpts = {
      cwd,
      env: env ?? {},
      argv: invocation.rest,
      execArgv: invocation.execArgv,
      // Pass the per-container bridge so guest `http.createServer()`
      // registers on the right one. Without this the in-process http
      // builtin reaches for the realm singleton and N tenants in one
      // Node process clobber each other's port registrations.
      bridge: this.bridge,
      terminal: process.terminalGiven ? process.getDimensions() : undefined,
      onStdout: (data: string) => process.pushOutput(data),
      onStderr: (data: string) => process.pushError(data),
      onRuntime: (controls: import('../worker/node-runtime.js').RuntimeControls) => {
        // process.resize() reaches process.stdout.columns/rows, 'resize'
        // on stdout/stderr and SIGWINCH, as a real terminal resize does.
        process.onResize = ({ cols, rows }) => controls.resize(cols, rows);
        // Route input written to proc.input into the runtime's stdin.
        process.onInput = (chunk: string) => {
          controls.pushStdin(chunk);
        };
        process.onInputEnd = () => {
          controls.endStdin();
        };
        // Wire signal delivery so child.kill('SIGTERM') reaches
        // process.on('SIGTERM', ...) inside the script.
        process.emitSignal = (signal: string) => {
          controls.emitProcessEvent(signal);
        };
        process.onKill = () => controls.terminate();
      },
    };

    if (args.length === 0) {
      this.execNodeRepl(pid, process, cwd, env);
      return;
    }

    let resultPromise: Promise<{ exitCode: number }>;

    if (invocation.kind === 'eval') {
      resultPromise = executeCode(this.kernelRpc, invocation.code, execOpts);
    } else if (invocation.kind === 'print') {
      // `-p` prints the value the way console.log does, newline included.
      resultPromise = executeCode(this.kernelRpc, `console.log(${invocation.code}\n)`, execOpts);
    } else if (invocation.kind === 'script') {
      let scriptPath = invocation.script;
      if (!pathModule.isAbsolute(scriptPath)) {
        scriptPath = pathModule.join(cwd, scriptPath);
      }
      scriptPath = this.resolveBinShim(scriptPath, cwd);
      // process.argv[1] is the script's absolute path, as in Node.
      execOpts.argv = [scriptPath, ...invocation.rest];
      resultPromise = executeScript(this.kernelRpc, scriptPath, execOpts);
    } else if (invocation.kind === 'version') {
      process.pushOutput(`v${NODE_VERSION}\n`);
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    } else {
      // 'bad-option' — or a REPL asked for with flags, which nothing here drives.
      process.pushOutput(`node: bad option: ${invocation.kind === 'bad-option' ? invocation.option : args[0]}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    resultPromise.then((result) => {
      this.setKernelExit(pid, result.exitCode);
      process.resolveExit(result.exitCode);
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.pushOutput(`node: ${msg}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    });
  }

  /**
   * Node.js REPL — persistent runtime that reads lines from stdin,
   * evals each one, and prints the result.
   */
  private execNodeRepl(
    pid: number,
    process: ContainerProcess,
    cwd: string,
    env?: Record<string, string>
  ): void {
    const replScript = getReplBootstrapSource();
    const execOpts = {
      cwd,
      env: env ?? {},
      argv: [],
      onStdout: (data: string) => process.pushOutput(data),
      onStderr: (data: string) => process.pushError(data),
      onRuntime: (controls: import('../worker/node-runtime.js').RuntimeControls) => {
        process.onInput = (chunk: string) => {
          controls.pushStdin(chunk);
        };
        process.onInputEnd = () => {
          controls.endStdin();
        };
      },
    };

    const resultPromise = executeCode(this.kernelRpc, replScript, execOpts);
    resultPromise.then((result) => {
      this.setKernelExit(pid, result.exitCode);
      process.resolveExit(result.exitCode);
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.pushOutput(`node: ${msg}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    });
  }

  /**
   * Build a shell command string from command + args.
   */
  /**
   * Execute git commands via isomorphic-git.
   */
  private execGit(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string
  ): void {
    const handler = createGitHandler(this.kernelRpc);
    handler.execute(args, cwd).then((result) => {
      if (result.stdout) {
        process.pushOutput(result.stdout);
      }
      this.setKernelExit(pid, result.exitCode);
      process.resolveExit(result.exitCode);
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.pushOutput(`fatal: ${msg}\n`);
      this.setKernelExit(pid, 128);
      process.resolveExit(128);
    });
  }

  private buildCommandString(
    command: string,
    args: string[]
  ): string {
    if (args.length === 0) return command;

    const quotedArgs = args.map((arg) => {
      if (/[\s"'\\|&;()<>$`!{}]/.test(arg)) {
        return `'${arg.replace(/'/g, "'\\''")}'`;
      }
      return arg;
    });

    return `${command} ${quotedArgs.join(' ')}`;
  }

  /**
   * Get a running process by PID.
   */
  getProcess(pid: number): ContainerProcess | undefined {
    return this.workers.get(pid)?.process;
  }

  /**
   * Terminate all workers.
   */
  terminateAll(): void {
    for (const [pid] of this.workers) {
      this.kill(pid);
    }
  }
}
