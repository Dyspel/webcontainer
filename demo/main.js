/**
 * WebContainer Terminal Demo
 *
 * Boots the Rust/WASM kernel, mounts a sample project,
 * and connects an xterm.js terminal to an interactive shell.
 */

import { WebContainer } from '@dyspel/webcontainer';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';

// ---- State ----

let container = null;
let shellProcess = null;

// ---- DOM refs ----

const terminalContainer = document.getElementById('terminal-container');
const loadingOverlay = document.getElementById('loading-overlay');
const loadingText = document.getElementById('loading-text');
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const fileTreeEl = document.getElementById('file-tree');
const footerLeft = document.getElementById('footer-left');
const terminalInfo = document.getElementById('terminal-info');
const statWasm = document.getElementById('stat-wasm');
const statFiles = document.getElementById('stat-files');
const statDirs = document.getElementById('stat-dirs');
const statBoot = document.getElementById('stat-boot');

// ---- Sample project files ----

const sampleProject = {
  'package.json': {
    file: {
      contents: JSON.stringify({
        name: 'demo-project',
        version: '1.0.0',
        scripts: {
          start: 'node src/index.js',
          greet: 'echo "Hello from npm script!"',
        },
      }, null, 2),
    },
  },
  'src': {
    directory: {
      'index.js': {
        file: {
          contents: `const os = require('os');
const path = require('path');

console.log('=== WebContainer Node.js Runtime ===');
console.log('Platform:', os.platform());
console.log('Architecture:', os.arch());
console.log('Home directory:', os.homedir());
console.log('Temp directory:', os.tmpdir());
console.log('');

const items = [3, 1, 4, 1, 5, 9, 2, 6];
console.log('Array:', items);
console.log('Sorted:', [...items].sort((a, b) => a - b));
console.log('Sum:', items.reduce((a, b) => a + b, 0));
console.log('');

console.log('Path operations:');
console.log('  join:', path.join('/home', 'user', 'project'));
console.log('  dirname:', path.dirname('/home/user/project/file.js'));
console.log('  basename:', path.basename('/home/user/project/file.js'));
console.log('  extname:', path.extname('file.tar.gz'));
`,
        },
      },
      'hello.js': {
        file: {
          contents: `// A simple hello world script
const name = process.argv[2] || 'WebContainer';
console.log(\`Hello, \${name}! Welcome to the Dyspel runtime.\`);
console.log(\`Running in Node.js \${process.version} (WebContainer)\`);
console.log(\`Current directory: \${process.cwd()}\`);
`,
        },
      },
    },
  },
  'README.md': {
    file: {
      contents: `# Demo Project

This project runs entirely in your browser via WebContainer.

Try these commands:
  ls              - list files
  cat README.md   - read this file
  node src/index.js  - run the demo script
  node src/hello.js World - say hello
  echo "hi" > test.txt && cat test.txt - write and read
`,
    },
  },
  'data': {
    directory: {
      'config.json': {
        file: {
          contents: JSON.stringify({
            version: '0.1.0',
            runtime: 'webcontainer',
            kernel: 'rust-wasm',
            features: ['vfs', 'shell', 'node', 'npm', 'persistence'],
          }, null, 2),
        },
      },
    },
  },
};

// ---- Terminal setup ----

const terminal = new Terminal({
  theme: {
    background: '#0d1117',
    foreground: '#c9d1d9',
    cursor: '#58a6ff',
    cursorAccent: '#0d1117',
    selectionBackground: 'rgba(88, 166, 255, 0.3)',
    black: '#484f58',
    red: '#ff7b72',
    green: '#3fb950',
    yellow: '#d29922',
    blue: '#58a6ff',
    magenta: '#bc8cff',
    cyan: '#39c5cf',
    white: '#b1bac4',
    brightBlack: '#6e7681',
    brightRed: '#ffa198',
    brightGreen: '#56d364',
    brightYellow: '#e3b341',
    brightBlue: '#79c0ff',
    brightMagenta: '#d2a8ff',
    brightCyan: '#56d4dd',
    brightWhite: '#f0f6fc',
  },
  fontFamily: "'Cascadia Code', 'Fira Code', 'SF Mono', Menlo, Monaco, 'Courier New', monospace",
  fontSize: 14,
  lineHeight: 1.4,
  cursorBlink: true,
  cursorStyle: 'bar',
  allowProposedApi: true,
});

const fitAddon = new FitAddon();
terminal.loadAddon(fitAddon);
terminal.loadAddon(new WebLinksAddon());

terminal.open(terminalContainer);
fitAddon.fit();

// Handle window resize
const resizeObserver = new ResizeObserver(() => {
  fitAddon.fit();
  if (shellProcess) {
    shellProcess.resize({ cols: terminal.cols, rows: terminal.rows });
  }
});
resizeObserver.observe(terminalContainer);

terminalInfo.textContent = `${terminal.cols}x${terminal.rows}`;

// ---- File tree ----

async function refreshFileTree() {
  if (!container) return;
  const tree = await buildTree(container.workdir);
  fileTreeEl.innerHTML = '';
  renderTree(tree, fileTreeEl, 0);
  updateStats();
}

async function buildTree(dirPath) {
  try {
    const entries = await container.fs.readdir(dirPath, { withFileTypes: true });
    const result = {};
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullPath = dirPath + '/' + entry.name;
      if (entry.isDirectory()) {
        result[entry.name] = { type: 'dir', children: await buildTree(fullPath), path: fullPath };
      } else {
        result[entry.name] = { type: 'file', path: fullPath };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function renderTree(tree, parentEl, depth) {
  const entries = Object.entries(tree).sort(([, a], [, b]) => {
    if (a.type === 'dir' && b.type !== 'dir') return -1;
    if (a.type !== 'dir' && b.type === 'dir') return 1;
    return 0;
  });

  for (const [name, node] of entries) {
    const el = document.createElement('div');
    el.className = `tree-item ${node.type === 'dir' ? 'dir' : ''}`;
    el.style.paddingLeft = `${16 + depth * 14}px`;

    const icon = node.type === 'dir' ? '\u{1F4C1}' : '\u{1F4C4}';
    el.textContent = `${icon} ${name}`;

    if (node.type === 'file') {
      el.addEventListener('click', () => {
        runCommand(`cat ${node.path}`);
      });
    }

    parentEl.appendChild(el);

    if (node.type === 'dir' && node.children) {
      renderTree(node.children, parentEl, depth + 1);
    }
  }
}

function updateStats() {
  try {
    const stats = JSON.parse(container.export().length ? '{}' : '{}');
    // Use kernel stats via internal access
  } catch { /* ignore */ }
}

// ---- Quick command runner ----

window.runCommand = function(cmd) {
  if (!shellProcess) return;
  const writer = shellProcess.input.getWriter();
  writer.write(cmd + '\r');
  writer.releaseLock();
  terminal.focus();
};

// ---- Boot sequence ----

async function boot() {
  const t0 = performance.now();

  setLoading('Initializing WASM kernel...');
  setStatus('Booting...', false);

  try {
    container = await WebContainer.boot();
    const t1 = performance.now();
    const bootMs = Math.round(t1 - t0);

    setLoading('Mounting project files...');
    await container.mount(sampleProject);

    setLoading('Starting shell...');

    // Spawn interactive shell
    shellProcess = await container.spawn('jsh');

    // Connect terminal to shell process
    connectTerminal(shellProcess);

    // Hide loading overlay
    loadingOverlay.classList.add('hidden');
    setStatus('Connected', true);
    footerLeft.textContent = `Kernel booted in ${bootMs}ms`;

    // Update stats
    statBoot.textContent = `${bootMs}ms`;
    statWasm.textContent = '376KB';

    // Refresh file tree
    await refreshFileTree();

    terminal.focus();
  } catch (err) {
    setLoading(`Boot failed: ${err.message}`);
    setStatus('Error', false);
    console.error('Boot failed:', err);
  }
}

function connectTerminal(process) {
  // Process output → terminal
  const reader = process.output.getReader();
  const readLoop = async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        terminal.write(value);
      }
    } catch {
      // Stream closed
    }
  };
  readLoop();

  // Terminal input → process stdin
  const writer = process.input.getWriter();
  terminal.onData((data) => {
    writer.write(data).catch(() => {});
  });

  // Terminal resize → process resize
  terminal.onResize(({ cols, rows }) => {
    process.resize({ cols, rows });
    terminalInfo.textContent = `${cols}x${rows}`;
  });

  // Set initial size
  process.resize({ cols: terminal.cols, rows: terminal.rows });
}

// ---- Helpers ----

function setLoading(text) {
  loadingText.textContent = text;
}

function setStatus(text, ready) {
  statusText.textContent = text;
  statusDot.className = `status-dot ${ready ? 'ready' : ''}`;
}

// ---- Start ----

boot();
