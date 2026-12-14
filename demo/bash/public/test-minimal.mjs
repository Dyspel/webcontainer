import fs from 'node:fs';
console.log('hello from mjs');
console.log('cwd:', process.cwd());
console.log('files:', fs.readdirSync('.').join(', '));
