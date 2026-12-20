#!/usr/bin/env node
// The `webcontainer-mcp` command: an MCP server (stdio) whose tools drive a
// WebContainer booted on this machine. Point an MCP client at it:
//
//   { "mcpServers": { "webcontainer": { "command": "npx", "args": ["-y", "-p", "@dyspel/webcontainer", "webcontainer-mcp", "--dir", "."] } } }
//
// stdout carries the protocol only; everything else goes to stderr.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const usage = `webcontainer-mcp ${version}: an MCP server (stdio) whose tools run in a WebContainer

  webcontainer-mcp [options]

  --dir <path>            load this project directory into the container (node_modules and .git are skipped)
  --persist               write the container's file changes back to --dir after each tool call
  --include-node-modules  also load node_modules from --dir
  --read-only             only tools that change nothing (no exec, write_file, apply_patch, restore, fork)
  --tools <a,b,...>       only these tools
  --exclude <a,b,...>     leave these tools out
  --no-forks              leave out fork and discard_fork
  --no-browser            leave out preview_logs, preview_dom and screenshot_preview
                          (they are left out anyway when Playwright is not installed)
  --exec-timeout <ms>     exec's default timeout (default 120000)
  --max-output <chars>    characters of text per tool result (default 40000)
  --version, --help

Without --persist the container is a sandbox: nothing it does touches your files.
`;

function parseArgs(argv) {
  const o = {};
  const list = (v) => v.split(',').map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined) fail(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--help': case '-h': o.help = true; break;
      case '--version': case '-v': o.version = true; break;
      case '--dir': case '-d': o.dir = value(); break;
      case '--persist': o.persist = true; break;
      case '--include-node-modules': o.includeNodeModules = true; break;
      case '--read-only': o.readOnly = true; break;
      case '--tools': o.tools = list(value()); break;
      case '--exclude': o.exclude = list(value()); break;
      case '--no-forks': o.maxForks = 0; break;
      case '--no-browser': o.browserTools = false; break;
      case '--exec-timeout': o.execTimeoutMs = Number(value()); break;
      case '--max-output': o.maxOutputChars = Number(value()); break;
      default: fail(`unknown option ${a}`);
    }
  }
  for (const k of ['execTimeoutMs', 'maxOutputChars']) {
    if (o[k] !== undefined && !(Number.isFinite(o[k]) && o[k] > 0)) fail(`--${k === 'execTimeoutMs' ? 'exec-timeout' : 'max-output'} needs a positive number`);
  }
  if (o.persist && !o.dir) fail('--persist needs --dir');
  return o;
}

function fail(message) {
  process.stderr.write(`webcontainer-mcp: ${message}\n\n${usage}`);
  process.exit(2);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  process.stdout.write(usage);
  process.exit(0);
}
if (opts.version) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

// Nothing but protocol messages may reach stdout: send stray host logging to stderr.
for (const level of ['log', 'info', 'debug', 'warn']) {
  console[level] = (...args) => console.error(...args);
}

const { startMcpStdioServer } = await import('@dyspel/webcontainer/node');
try {
  const { done } = await startMcpStdioServer({ ...opts, name: 'webcontainer', version });
  await done;
  process.exit(0);
} catch (err) {
  process.stderr.write(`webcontainer-mcp: ${err?.stack ?? err}\n`);
  process.exit(1);
}
