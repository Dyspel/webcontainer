import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const deepPath = '/tmp/claude-0/-home-project/test-session/tasks';

try {
  fs.mkdirSync(deepPath, { recursive: true });
  console.log('mkdir ok');
  
  const outFile = path.join(deepPath, 'test.output');
  fs.writeFileSync(outFile, 'hello from deep path');
  console.log('write ok');
  
  const content = fs.readFileSync(outFile, 'utf-8');
  console.log('read ok:', content);
  
  // Clean up
  fs.unlinkSync(outFile);
  console.log('ALL PASSED');
} catch (e) {
  console.log('FAILED:', e.message);
}
