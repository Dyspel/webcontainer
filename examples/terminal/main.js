/**
 * Terminal example: an interactive shell in the browser.
 *
 * xterm.js draws the terminal; attachTerminal() connects it to a `jsh`
 * process running in the container, including resizes. Try `ls`, `node -v`,
 * `npm init -y && npm install ms`, or `node` for a REPL.
 */
import { WebContainer, attachTerminal } from '@dyspel/webcontainer';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

// Where this page serves the package's service worker (see vite.config.js).
globalThis.__WC_SW_SCRIPT_URL__ = '/service-worker.js';

const status = document.getElementById('status');

const terminal = new Terminal({
  convertEol: true,
  cursorBlink: true,
  fontSize: 14,
  theme: { background: '#0d1117' },
});
const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open(document.getElementById('terminal'));
fit.fit();
window.addEventListener('resize', () => fit.fit());

const container = await WebContainer.boot();
await container.mount({
  'hello.js': { file: { contents: "console.log('Hello from a file in the container')\n" } },
  'package.json': { file: { contents: JSON.stringify({ name: 'playground', version: '1.0.0' }, null, 2) } },
});

const shell = await container.spawn('jsh', { terminal: { cols: terminal.cols, rows: terminal.rows } });
const attachment = attachTerminal(terminal, shell);
status.textContent = 'ready: try ls, node hello.js, or npm install ms';
terminal.focus();

attachment.exit.then((code) => {
  status.textContent = `the shell exited with code ${code}`;
});
