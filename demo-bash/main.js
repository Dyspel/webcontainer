/**
 * Bash Terminal -- WebContainer Demo
 *
 * Boots @dyspel/webcontainer, spawns the built-in jsh shell,
 * and pipes stdin/stdout through xterm.js.
 */

import { Buffer } from 'buffer';
globalThis.Buffer = Buffer;

import { WebContainer } from '@dyspel/webcontainer';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';

// ---- Terminal Setup --------------------------------------------------------

const term = new Terminal({
  theme: {
    background: '#0d1117',
    foreground: '#c9d1d9',
    cursor: '#58a6ff',
    selectionBackground: '#264f78',
    black: '#484f58',
    red: '#ff7b72',
    green: '#3fb950',
    yellow: '#d29922',
    blue: '#58a6ff',
    magenta: '#bc8cff',
    cyan: '#39d353',
    white: '#b1bac4',
  },
  fontFamily: '"Cascadia Code", "Fira Code", "JetBrains Mono", monospace',
  fontSize: 14,
  cursorBlink: true,
  allowProposedApi: true,
});

const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.loadAddon(new WebLinksAddon());

const termContainer = document.getElementById('terminal-container');
term.open(termContainer);
fitAddon.fit();
window.addEventListener('resize', () => fitAddon.fit());

// ---- Status Badge ----------------------------------------------------------

const badge = document.getElementById('status-badge');

function setStatus(text, type = '') {
  badge.textContent = text;
  badge.className = type ? `${type}` : '';
}

// ---- Boot & Shell ----------------------------------------------------------

term.writeln('\x1b[90mBooting WebContainer...\x1b[0m');

async function main() {
  try {
    // Boot the WebContainer runtime
    setStatus('booting');
    const container = await WebContainer.boot();
    term.writeln('\x1b[32mWebContainer ready.\x1b[0m');
    term.writeln('');

    // Write test scripts into the container's VFS
    for (const file of ['test-tools.mjs', 'test-deep-path.mjs', 'test-agentic.js', 'test-minimal.mjs', 'test-npm-install.js', 'test-uuid.js']) {
      try {
        const resp = await fetch('/' + file);
        if (resp.ok) {
          await container.fs.writeFile('/home/project/' + file, await resp.text());
        }
      } catch {}
    }
    // Initialize git repo
    try {
      const gitProc = await container.spawn('git', ['init']);
      await gitProc.exit;
      term.writeln('\x1b[90mGit initialized. Test scripts loaded — run: node test-tools.mjs\x1b[0m');
    } catch {
      term.writeln('\x1b[90mTest scripts loaded — run: node test-tools.mjs\x1b[0m');
    }

    // Spawn the built-in shell
    setStatus('spawning shell');
    const proc = await container.spawn('jsh', [], {
      terminal: {
        cols: term.cols,
        rows: term.rows,
      },
    });

    setStatus('ready', 'ready');

    // Pipe shell stdout -> xterm
    proc.output.pipeTo(
      new WritableStream({
        write(data) {
          term.write(data);
        },
      })
    );

    // Pipe xterm input -> shell stdin
    const writer = proc.input.getWriter();
    term.onData((data) => {
      writer.write(data);
    });

    // Handle terminal resize
    term.onResize(({ cols, rows }) => {
      proc.resize?.({ cols, rows });
    });

    // Handle shell exit
    const exitCode = await proc.exit;
    setStatus(`exited (${exitCode})`, exitCode === 0 ? 'ready' : 'error');
    term.writeln(`\r\n\x1b[90m[shell exited with code ${exitCode}]\x1b[0m`);
  } catch (err) {
    setStatus('error', 'error');
    term.writeln(`\r\n\x1b[31mError: ${err.message}\x1b[0m`);
    console.error(err);
  }
}

main();
