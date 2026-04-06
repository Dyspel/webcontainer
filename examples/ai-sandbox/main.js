/**
 * AI Sandbox Example
 *
 * Demonstrates headless WebContainer usage for AI code execution:
 * - Boot once, execute many times
 * - Capture stdout/stderr
 * - Measure execution time
 * - No terminal UI needed
 *
 * This pattern is ideal for AI assistants that need to run
 * user-generated code in a sandboxed environment.
 */

import { WebContainer } from '@aspect/webcontainer';

const codeInput = document.getElementById('code');
const outputEl = document.getElementById('output');
const metaEl = document.getElementById('meta');
const runBtn = document.getElementById('run-btn');

let container = null;
let executionCount = 0;

// --- Headless API ---

/**
 * Execute JavaScript code in the sandbox.
 * Returns { stdout, stderr, exitCode, duration }.
 */
async function executeCode(code) {
  if (!container) {
    container = await WebContainer.boot();
  }

  const start = performance.now();

  const process = await container.spawn('node', ['-e', code]);

  let stdout = '';
  const reader = process.output.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      stdout += value;
    }
  } catch {
    // Stream closed
  }

  const exitCode = await process.exit;
  const duration = performance.now() - start;

  return {
    stdout,
    stderr: '', // stderr is merged into output for now
    exitCode,
    duration: Math.round(duration),
  };
}

// --- UI ---

function showOutput(text) {
  outputEl.textContent = text;
}

async function run() {
  const code = codeInput.value;
  if (!code.trim()) {
    showOutput('(no code to execute)');
    return;
  }

  runBtn.disabled = true;
  runBtn.textContent = 'Running...';
  showOutput('Executing...');

  try {
    const result = await executeCode(code);
    executionCount++;

    showOutput(result.stdout || '(no output)');
    metaEl.textContent = `Exit code: ${result.exitCode} | Duration: ${result.duration}ms | Execution #${executionCount}`;
  } catch (err) {
    showOutput(`Error: ${err.message}`);
    metaEl.textContent = '';
  } finally {
    runBtn.disabled = false;
    runBtn.textContent = 'Execute';
  }
}

runBtn.addEventListener('click', run);

// Ctrl+Enter to run
codeInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    run();
  }
});

// Boot eagerly
showOutput('Booting WebContainer...');
WebContainer.boot()
  .then((c) => {
    container = c;
    showOutput('Ready. Write code and click Execute (or Ctrl+Enter).');
  })
  .catch((err) => {
    showOutput(`Boot failed: ${err.message}`);
  });
