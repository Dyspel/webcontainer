/**
 * Basic Playground Example
 *
 * Demonstrates:
 * - Booting a WebContainer
 * - Mounting a file system tree
 * - Running npm install
 * - Spawning a dev server (node)
 * - Displaying output in a terminal
 * - Showing a preview iframe
 */

import { WebContainer } from '@dyspel/webcontainer';

// Where this page serves the package's service worker (see vite.config.js).
globalThis.__WC_SW_SCRIPT_URL__ = '/service-worker.js';

// Default files for the playground
const files = {
  'index.js': {
    file: {
      contents: `
const http = require('http');

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h1>Hello from WebContainer!</h1><p>Edit index.js and click Run to see changes.</p>');
});

server.listen(3000, () => {
  console.log('Server running at http://localhost:3000');
});
`.trim(),
    },
  },
  'package.json': {
    file: {
      contents: JSON.stringify(
        {
          name: 'playground-app',
          version: '1.0.0',
          scripts: {
            start: 'node index.js',
          },
        },
        null,
        2
      ),
    },
  },
};

// In-memory file contents for the editor
const fileContents = {
  'index.js': files['index.js'].file.contents,
  'package.json': files['package.json'].file.contents,
};

let currentFile = 'index.js';
let container = null;
let currentProcess = null;

// DOM elements
const editor = document.getElementById('editor');
const terminal = document.getElementById('terminal');
const preview = document.getElementById('preview');
const runBtn = document.getElementById('run-btn');
const installBtn = document.getElementById('install-btn');
const tabs = document.querySelectorAll('.tab');

// --- Editor ---

function loadFile(filename) {
  // Save current file
  fileContents[currentFile] = editor.value;
  // Switch file
  currentFile = filename;
  editor.value = fileContents[filename] || '';
  // Update tab UI
  tabs.forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.file === filename);
  });
}

tabs.forEach((tab) => {
  tab.addEventListener('click', () => loadFile(tab.dataset.file));
});

editor.value = fileContents[currentFile];

// Handle tab key in editor
editor.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const start = editor.selectionStart;
    editor.value = editor.value.substring(0, start) + '  ' + editor.value.substring(editor.selectionEnd);
    editor.selectionStart = editor.selectionEnd = start + 2;
  }
});

// --- Terminal output ---

function termWrite(text) {
  terminal.textContent += text;
  terminal.scrollTop = terminal.scrollHeight;
}

function termClear() {
  terminal.textContent = '';
}

// --- WebContainer ---

async function boot() {
  termWrite('Booting WebContainer...\n');
  container = await WebContainer.boot();
  await container.mount(files);
  termWrite('Container ready.\n\n');

  // Listen for server-ready events
  container.on('server-ready', (port, url) => {
    termWrite(`\nServer ready on port ${port}: ${url}\n`);
    preview.src = url;
  });
}

async function syncFile(filename) {
  if (!container) return;
  fileContents[filename] = editor.value;
  await container.fs.writeFile(filename, fileContents[filename]);
}

async function run() {
  if (!container) {
    termWrite('Container not ready. Please wait...\n');
    return;
  }

  // Kill previous process
  if (currentProcess) {
    currentProcess.kill();
    currentProcess = null;
  }

  termClear();
  termWrite('> Syncing files...\n');

  // Write all files to the container
  for (const [name, contents] of Object.entries(fileContents)) {
    await container.fs.writeFile(name, contents);
  }

  termWrite('> node index.js\n\n');

  const process = await container.spawn('node', ['index.js']);
  currentProcess = process;

  // Stream output
  const reader = process.output.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      termWrite(value);
    }
  } catch {
    // Stream closed
  }

  const exitCode = await process.exit;
  termWrite(`\nProcess exited with code ${exitCode}\n`);
  currentProcess = null;
}

async function npmInstall() {
  if (!container) {
    termWrite('Container not ready. Please wait...\n');
    return;
  }

  termClear();
  termWrite('> npm install\n\n');

  const process = await container.spawn('npm', ['install']);
  const reader = process.output.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      termWrite(value);
    }
  } catch {
    // Stream closed
  }

  const exitCode = await process.exit;
  termWrite(`\nnpm install exited with code ${exitCode}\n`);
}

// --- Event listeners ---

runBtn.addEventListener('click', () => {
  syncFile(currentFile);
  run();
});

installBtn.addEventListener('click', () => {
  syncFile(currentFile);
  npmInstall();
});

// --- Boot on load ---

boot().catch((err) => {
  termWrite(`Boot failed: ${err.message}\n`);
});
