/**
 * Full IDE Example
 *
 * Demonstrates a complete browser-based IDE with:
 * - File tree explorer with auto-refresh
 * - Tabbed editor (uses <textarea>; swap for Monaco in production)
 * - Multiple terminal sessions
 * - File save (Ctrl+S)
 * - npm install + run support
 * - Server-ready preview
 */

import { WebContainer } from '@dyspel/webcontainer';

// Where this page serves the package's service worker (see vite.config.js).
globalThis.__WC_SW_SCRIPT_URL__ = '/service-worker.js';

// --- State ---

let container = null;

const openFiles = new Map();   // path -> contents
let activeFile = null;
let terminalCount = 0;
const terminals = new Map();   // id -> { process, element }

// Default project files
const projectFiles = {
  'src': {
    directory: {
      'index.js': {
        file: {
          contents: `const http = require('http');
const { readFileSync } = require('fs');
const path = require('path');

const server = http.createServer((req, res) => {
  if (req.url === '/') {
    const html = readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

server.listen(3000, () => {
  console.log('Dev server running at http://localhost:3000');
});
`,
        },
      },
      'utils.js': {
        file: {
          contents: `/**
 * Utility functions
 */

function greet(name) {
  return \`Hello, \${name}! Welcome to WebContainer IDE.\`;
}

function timestamp() {
  return new Date().toISOString();
}

module.exports = { greet, timestamp };
`,
        },
      },
    },
  },
  'public': {
    directory: {
      'index.html': {
        file: {
          contents: `<!DOCTYPE html>
<html>
<head>
  <title>My App</title>
  <style>
    body { font-family: system-ui; padding: 40px; background: #f5f5f5; }
    h1 { color: #333; }
    .card { background: white; padding: 20px; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); }
  </style>
</head>
<body>
  <div class="card">
    <h1>Hello from WebContainer!</h1>
    <p>This page is served by a Node.js server running entirely in your browser.</p>
  </div>
</body>
</html>
`,
        },
      },
    },
  },
  'package.json': {
    file: {
      contents: JSON.stringify(
        {
          name: 'webcontainer-ide-demo',
          version: '1.0.0',
          scripts: {
            start: 'node src/index.js',
            dev: 'node src/index.js',
          },
        },
        null,
        2
      ),
    },
  },
};

// --- DOM refs ---

const fileTreeEl = document.getElementById('file-tree');
const editorTabsEl = document.getElementById('editor-tabs');
const editorContainer = document.getElementById('editor-container');
const termTabBar = document.getElementById('terminal-tab-bar');
const termContainer = document.getElementById('terminal-container');
const statusLeft = document.getElementById('status-left');
const statusRight = document.getElementById('status-right');
const newFileBtn = document.getElementById('new-file-btn');
const newTermBtn = document.getElementById('new-terminal-btn');
const saveBtn = document.getElementById('save-btn');

// --- File Tree ---

async function refreshFileTree() {
  if (!container) return;
  const tree = await buildTree(container.workdir);
  fileTreeEl.innerHTML = '';
  renderTree(tree, fileTreeEl, '');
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

function renderTree(tree, parentEl, indent) {
  // Sort: dirs first, then files
  const entries = Object.entries(tree).sort(([, a], [, b]) => {
    if (a.type === 'dir' && b.type !== 'dir') return -1;
    if (a.type !== 'dir' && b.type === 'dir') return 1;
    return 0;
  });

  for (const [name, node] of entries) {
    const el = document.createElement('div');
    el.className = `tree-item ${node.type === 'dir' ? 'dir' : ''}`;
    el.style.paddingLeft = `${12 + indent * 16}px`;

    const icon = node.type === 'dir' ? '📁' : '📄';
    el.innerHTML = `<span class="icon">${icon}</span>${name}`;

    if (node.type === 'file') {
      el.addEventListener('click', () => openFile(node.path));
    }

    parentEl.appendChild(el);

    if (node.type === 'dir' && node.children) {
      renderTree(node.children, parentEl, indent + 1);
    }
  }
}

// --- Editor ---

async function openFile(path) {
  if (!openFiles.has(path)) {
    try {
      const contents = await container.fs.readFile(path, 'utf8');
      openFiles.set(path, contents);
    } catch (err) {
      setStatus(`Failed to open: ${err.message}`);
      return;
    }
  }

  activeFile = path;
  renderEditorTabs();
  renderEditor();
  highlightTreeItem(path);
}

function renderEditorTabs() {
  editorTabsEl.innerHTML = '';
  for (const path of openFiles.keys()) {
    const name = path.split('/').pop();
    const tab = document.createElement('div');
    tab.className = `tab ${path === activeFile ? 'active' : ''}`;
    tab.innerHTML = `${name} <span class="close">&times;</span>`;
    tab.addEventListener('click', (e) => {
      if (e.target.classList.contains('close')) {
        closeFile(path);
      } else {
        activeFile = path;
        renderEditorTabs();
        renderEditor();
      }
    });
    editorTabsEl.appendChild(tab);
  }
}

function renderEditor() {
  if (!activeFile) {
    editorContainer.innerHTML = '<div style="padding:40px;color:var(--text-dim)">Select a file to edit</div>';
    return;
  }

  let textarea = editorContainer.querySelector('textarea');
  if (!textarea) {
    textarea = document.createElement('textarea');
    textarea.spellcheck = false;
    textarea.addEventListener('input', () => {
      if (activeFile) {
        openFiles.set(activeFile, textarea.value);
      }
    });
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = textarea.selectionStart;
        textarea.value = textarea.value.substring(0, start) + '  ' + textarea.value.substring(textarea.selectionEnd);
        textarea.selectionStart = textarea.selectionEnd = start + 2;
        openFiles.set(activeFile, textarea.value);
      }
    });
    editorContainer.innerHTML = '';
    editorContainer.appendChild(textarea);
  }

  textarea.value = openFiles.get(activeFile) || '';
  statusRight.textContent = activeFile;
}

function closeFile(path) {
  openFiles.delete(path);
  if (activeFile === path) {
    const remaining = [...openFiles.keys()];
    activeFile = remaining.length > 0 ? remaining[remaining.length - 1] : null;
  }
  renderEditorTabs();
  renderEditor();
}

function highlightTreeItem(path) {
  fileTreeEl.querySelectorAll('.tree-item').forEach((el) => {
    el.classList.remove('active');
  });
  // Simple match by text content
  fileTreeEl.querySelectorAll('.tree-item').forEach((el) => {
    const name = path.split('/').pop();
    if (el.textContent.trim().endsWith(name)) {
      el.classList.add('active');
    }
  });
}

async function saveCurrentFile() {
  if (!activeFile || !container) return;
  const contents = openFiles.get(activeFile);
  if (contents === undefined) return;

  try {
    await container.fs.writeFile(activeFile, contents);
    setStatus(`Saved: ${activeFile.split('/').pop()}`);
  } catch (err) {
    setStatus(`Save failed: ${err.message}`);
  }
}

// --- Terminal ---

function createTerminal(title) {
  terminalCount++;
  const id = terminalCount;

  // Tab
  const tab = document.createElement('div');
  tab.className = 'tab active';
  tab.textContent = title || `Terminal ${id}`;
  tab.dataset.termId = id;
  tab.addEventListener('click', () => switchTerminal(id));

  // Deactivate other tabs
  termTabBar.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
  termTabBar.appendChild(tab);

  terminals.set(id, { element: null, output: '' });
  switchTerminal(id);
  return id;
}

function switchTerminal(id) {
  termTabBar.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', Number(t.dataset.termId) === id);
  });
  const term = terminals.get(id);
  if (term) {
    termContainer.textContent = term.output;
    termContainer.scrollTop = termContainer.scrollHeight;
  }
}

function termWrite(id, text) {
  const term = terminals.get(id);
  if (!term) return;
  term.output += text;

  // If this terminal is active, update display
  const activeTab = termTabBar.querySelector('.tab.active');
  if (activeTab && Number(activeTab.dataset.termId) === id) {
    termContainer.textContent = term.output;
    termContainer.scrollTop = termContainer.scrollHeight;
  }
}

async function runInTerminal(id, command, args) {
  if (!container) return;

  termWrite(id, `$ ${command} ${args.join(' ')}\n`);

  const process = await container.spawn(command, args);

  const reader = process.output.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      termWrite(id, value);
    }
  } catch {
    // Stream closed
  }

  const exitCode = await process.exit;
  termWrite(id, `\n[Process exited with code ${exitCode}]\n`);
  return exitCode;
}

// --- Status ---

function setStatus(text) {
  statusLeft.textContent = text;
}

// --- Keyboard shortcuts ---

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault();
    saveCurrentFile();
  }
});

// --- Button handlers ---

newFileBtn.addEventListener('click', async () => {
  const name = prompt('File name (relative to project root):');
  if (!name) return;
  const path = `${container.workdir}/${name}`;
  await container.fs.writeFile(path, '');
  await refreshFileTree();
  openFile(path);
});

newTermBtn.addEventListener('click', () => {
  const id = createTerminal();
  termWrite(id, 'New terminal. Use the console to run commands.\n');
});

saveBtn.addEventListener('click', saveCurrentFile);

// --- Boot ---

async function boot() {
  setStatus('Booting WebContainer...');

  container = await WebContainer.boot();

  // Mount project files
  await container.mount(projectFiles);
  setStatus('Container ready');

  // Listen for server-ready
  container.on('server-ready', (port, url) => {
    setStatus(`Server running on port ${port}`);
  });

  // Populate file tree
  await refreshFileTree();

  // Open default file
  openFile(`${container.workdir}/src/index.js`);

  // Create first terminal and run npm install + start
  const termId = createTerminal('Dev');
  await runInTerminal(termId, 'npm', ['install']);
  runInTerminal(termId, 'npm', ['start']);
}

boot().catch((err) => {
  setStatus(`Boot failed: ${err.message}`);
  console.error(err);
});
