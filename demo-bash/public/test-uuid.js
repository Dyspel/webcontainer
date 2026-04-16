// Test uuid require chain - traces exactly where ESM transform fails
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const CWD = process.cwd();

// Ensure package.json exists
const pkgPath = path.join(CWD, 'package.json');
if (!fs.existsSync(pkgPath)) {
  fs.writeFileSync(pkgPath, JSON.stringify({ name: 'test', version: '1.0.0', private: true, dependencies: { uuid: '*' } }, null, 2));
} else {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  pkg.dependencies = pkg.dependencies || {};
  if (!pkg.dependencies.uuid) {
    pkg.dependencies.uuid = '*';
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  }
}

function npmInstall() {
  return new Promise((resolve) => {
    const child = spawn('npm', ['install']);
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    child.on('close', code => resolve({ code, out }));
    setTimeout(() => resolve({ code: -1, out: 'timeout' }), 30000);
  });
}

async function main() {
  console.log('=== uuid require trace ===');

  const uuidDir = path.join(CWD, 'node_modules/uuid');
  if (!fs.existsSync(uuidDir)) {
    console.log('Installing uuid...');
    const result = await npmInstall();
    console.log('npm install exit:', result.code);
  }

  // Check package.json exports
  const uuidPkg = path.join(uuidDir, 'package.json');
  if (fs.existsSync(uuidPkg)) {
    const pkg = JSON.parse(fs.readFileSync(uuidPkg, 'utf-8'));
    console.log('uuid type:', pkg.type);
    console.log('uuid main:', pkg.main);
    console.log('uuid exports:', JSON.stringify(pkg.exports));
  } else {
    console.log('uuid package.json NOT FOUND');
    return;
  }

  // Check what dirs exist
  for (const dir of ['', 'dist-node', 'dist']) {
    const full = path.join(uuidDir, dir);
    try {
      const entries = fs.readdirSync(full);
      console.log(dir || 'root:', entries.slice(0, 10).join(', '));
    } catch(e) { console.log(dir || 'root:', 'ERR -', e.message.split('\n')[0]); }
  }

  // Try requiring
  console.log('\nRequiring uuid...');
  try {
    const uuid = require('uuid');
    console.log('SUCCESS:', typeof uuid, Object.keys(uuid).slice(0, 5));
    if (uuid.v4) console.log('v4():', uuid.v4());
  } catch(e) {
    console.log('FAILED:', e.message);
    // Show which file caused the error
    const match = e.stack.match(/at.*\((.+?):\d+:\d+\)/);
    if (match) console.log('Failed in:', match[1]);
  }
}

await main();
