#!/usr/bin/env node
// The `webcontainer` command.
//
//   npx webcontainer               an interactive shell inside a new container
//   npx webcontainer examples      list the runnable examples
//   npx webcontainer example 4     run one (by number or name)
//   npx webcontainer --help
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const examplesDir = join(root, 'examples');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const usage = `webcontainer ${version}: Node.js, npm and a shell in a WebAssembly container

  webcontainer               an interactive shell inside a new container
  webcontainer examples      list the runnable examples
  webcontainer example <n>   run example <n> (a number or a name)
  webcontainer --version
`;

function listExamples() {
  return readdirSync(examplesDir)
    .filter((f) => /^\d\d-.*\.mjs$/.test(f))
    .sort()
    .map((file) => {
      const first = readFileSync(join(examplesDir, file), 'utf8').split('\n')[0];
      return { file, num: Number(file.slice(0, 2)), name: file.slice(3, -4), about: first.replace(/^\/\/\s*/, '') };
    });
}

const [cmd, arg] = process.argv.slice(2);

if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  process.stdout.write(usage);
} else if (cmd === '--version' || cmd === '-v') {
  console.log(version);
} else if (cmd === 'examples') {
  for (const e of listExamples()) console.log(`  ${String(e.num).padStart(2)}  ${e.name.padEnd(12)} ${e.about}`);
  console.log('\nRun one with: npx webcontainer example <number or name>');
  console.log(`The files are in ${examplesDir}`);
} else if (cmd === 'example') {
  const e = listExamples().find((x) => String(x.num) === String(Number(arg)) || x.name === arg || x.file === arg);
  if (!e) {
    console.error(`no example "${arg ?? ''}"; npx webcontainer examples lists them`);
    process.exit(2);
  }
  const path = join(examplesDir, e.file);
  console.log(`# ${path}\n`);
  process.exit(spawnSync(process.execPath, [path], { stdio: 'inherit' }).status ?? 1);
} else if (cmd === undefined || cmd === 'shell') {
  await shell();
} else {
  process.stderr.write(`unknown command "${cmd}"\n\n${usage}`);
  process.exit(2);
}

async function shell() {
  const { WebContainer } = await import('@dyspel/webcontainer');
  const tty = Boolean(process.stdin.isTTY);
  const size = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });

  const container = await WebContainer.boot();
  if (!tty) {
    // Piped or redirected input is a script, as with `bash < script.sh`.
    let script = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) script += chunk;
    const proc = await container.spawn('jsh', ['-c', script]);
    proc.output.pipeTo(new WritableStream({ write: (text) => { process.stdout.write(text.replace(/\r\n/g, '\n')); } })).catch(() => {});
    const code = await proc.exit;
    setTimeout(() => process.exit(code), 20);   // let the last output through
    return;
  }

  process.stdout.write(
    `webcontainer ${version}: a shell inside a container; nothing here touches your files.\n` +
      'Try ls, node -v, npm init -y && npm install ms, or node for a REPL. Type exit to leave.\n\n',
  );
  const proc = await container.spawn('jsh', { terminal: size() });
  proc.output.pipeTo(new WritableStream({ write: (text) => { process.stdout.write(text); } })).catch(() => {});

  const input = proc.input.getWriter();
  process.stdin.setRawMode(true);
  process.stdout.on('resize', () => proc.resize(size()));
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data) => input.write(data));

  const code = await proc.exit;
  process.stdin.setRawMode(false);
  process.exit(code);
}
