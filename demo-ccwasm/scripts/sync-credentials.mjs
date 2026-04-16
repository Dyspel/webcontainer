#!/usr/bin/env node
/**
 * Sync credentials from an encrypted credential pool (cc-wasm or Dyspel)
 * into this demo's plaintext credential directory.
 *
 * Usage:
 *   node scripts/sync-credentials.mjs [source-dir]
 *
 * source-dir defaults to /data4/ex-cc/cc-wasm/demo/data
 * Falls back to /data2/code/Dyspel/cwd/frontend/data
 *
 * The script:
 *   1. Reads the .credkey from the source
 *   2. Decrypts each credentials/*.json with AES-256-GCM
 *   3. Writes plaintext JSON to demo-ccwasm/data/credentials/
 */

import { createDecipheriv } from 'crypto';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(__dirname, '..', 'data', 'credentials');

const SOURCES = [
  process.argv[2],
  '/data4/ex-cc/cc-wasm/demo/data',
  '/data2/code/Dyspel/cwd/frontend/data',
].filter(Boolean);

// Also check ~/.claude/.credentials.json (from Claude Code CLI login)
const homeCredFile = resolve(process.env.HOME || '/home', '.claude', '.credentials.json');
if (existsSync(homeCredFile)) {
  try {
    const data = JSON.parse(readFileSync(homeCredFile, 'utf-8'));
    if (data.claudeAiOauth?.accessToken) {
      mkdirSync(OUT_DIR, { recursive: true });
      writeFileSync(resolve(OUT_DIR, 'default.json'), JSON.stringify(data, null, 2), { mode: 0o600 });
      const o = data.claudeAiOauth;
      console.log(`Source: ${homeCredFile}`);
      console.log(`  default.json: copied (${o.subscriptionType || 'unknown'} / ${o.rateLimitTier || 'unknown'})`);
      console.log(`\n1 credential(s) synced to ${OUT_DIR}`);
      process.exit(0);
    }
  } catch {}
}

let sourceDir;
for (const s of SOURCES) {
  if (existsSync(resolve(s, '.credkey')) && existsSync(resolve(s, 'credentials'))) {
    sourceDir = s;
    break;
  }
}

if (!sourceDir) {
  console.error('No credential source found. Checked:', SOURCES.join(', '));
  process.exit(1);
}

console.log(`Source: ${sourceDir}`);

const keyHex = readFileSync(resolve(sourceDir, '.credkey'), 'utf-8').trim();
const key = Buffer.from(keyHex, 'hex');
const credDir = resolve(sourceDir, 'credentials');

mkdirSync(OUT_DIR, { recursive: true });

let count = 0;
for (const f of readdirSync(credDir)) {
  if (!f.endsWith('.json')) continue;
  try {
    const raw = JSON.parse(readFileSync(resolve(credDir, f), 'utf-8'));
    if (!raw.ct) {
      // Already plaintext — copy as-is
      writeFileSync(resolve(OUT_DIR, f), JSON.stringify(raw, null, 2), { mode: 0o600 });
      console.log(`  ${f}: copied (plaintext)`);
      count++;
      continue;
    }
    const iv = Buffer.from(raw.iv, 'base64');
    const ct = Buffer.from(raw.ct, 'base64');
    const tag = Buffer.from(raw.tag, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    let dec = decipher.update(ct, null, 'utf-8');
    dec += decipher.final('utf-8');

    const data = JSON.parse(dec);
    const oauth = data.claudeAiOauth || {};
    writeFileSync(resolve(OUT_DIR, f), dec, { mode: 0o600 });
    console.log(`  ${f}: decrypted (${oauth.subscriptionType || 'unknown'} / ${oauth.rateLimitTier || 'unknown'})`);
    count++;
  } catch (e) {
    console.error(`  ${f}: FAILED — ${e.message}`);
  }
}

console.log(`\n${count} credential(s) synced to ${OUT_DIR}`);
