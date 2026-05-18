/**
 * Curated PackageShape catalog — the top ~200 packages get hand-tuned
 * canonical-usage hints so scenarios drive them realistically instead of
 * settling for a bare `require()` smoke test.
 *
 * Adding an entry is cheap and improves signal quality immediately. The
 * runner falls back to a heuristic category via `manifest.ts:guessCategory`
 * for unknown packages.
 */
import type { PackageShape, ShapeCatalog } from '../types.ts';

const E = <S extends PackageShape>(s: S): S => s;

export const SHAPES: ShapeCatalog = new Map<string, PackageShape>([
  // --- HTTP servers ---
  ['express', E({ pkg: 'express', category: 'http-server', api: { instantiate: 'call', methods: ['get', 'use', 'listen'], sample: `const e=require('express')();e.get('/',(_,r)=>r.send('hello'));const s=e.listen(0,()=>{console.log('OK');s.close()})` } })],
  ['koa',     E({ pkg: 'koa',     category: 'http-server', api: { instantiate: 'new',  methods: ['use', 'listen'],         sample: `const K=require('koa');const a=new K();a.use(c=>c.body='hello');const s=a.listen(0,()=>{console.log('OK');s.close()})` } })],
  ['fastify', E({ pkg: 'fastify', category: 'http-server', api: { instantiate: 'call', methods: ['get', 'listen'],         sample: `const f=require('fastify')();f.get('/',()=>'hello');f.listen({port:0}).then(()=>{console.log('OK');f.close()})` } })],
  ['hono',    E({ pkg: 'hono',    category: 'http-server', api: { instantiate: 'call', methods: ['get'],                   sample: `const {Hono}=require('hono');const a=new Hono();a.get('/',()=>new Response('hello'));console.log('OK')` } })],
  ['polka',   E({ pkg: 'polka',   category: 'http-server' })],
  ['restify', E({ pkg: 'restify', category: 'http-server' })],

  // --- HTTP clients ---
  ['axios',         E({ pkg: 'axios',         category: 'http-client', api: { methods: ['get', 'post', 'create'], sample: `const a=require('axios');if(!a.get||!a.create) throw 0; console.log('OK')` } })],
  ['got',           E({ pkg: 'got',           category: 'http-client' })],
  ['ky',            E({ pkg: 'ky',            category: 'http-client' })],
  ['node-fetch',    E({ pkg: 'node-fetch',    category: 'http-client', api: { sample: `const f=require('node-fetch'); if(typeof f!=='function' && typeof f.default!=='function') throw 0; console.log('OK')` } })],
  ['undici',        E({ pkg: 'undici',        category: 'http-client', api: { methods: ['request', 'fetch'] } })],
  ['cross-fetch',   E({ pkg: 'cross-fetch',   category: 'http-client' })],
  ['isomorphic-fetch', E({ pkg: 'isomorphic-fetch', category: 'http-client' })],

  // --- Validators ---
  ['zod',         E({ pkg: 'zod',         category: 'validator', api: { sample: `const {z}=require('zod');z.string().parse('x');console.log('OK')` } })],
  ['yup',         E({ pkg: 'yup',         category: 'validator', api: { sample: `const y=require('yup');y.string().validateSync('x');console.log('OK')` } })],
  ['joi',         E({ pkg: 'joi',         category: 'validator', api: { sample: `const J=require('joi');J.string().validate('x');console.log('OK')` } })],
  ['ajv',         E({ pkg: 'ajv',         category: 'validator', api: { sample: `const A=require('ajv').default||require('ajv');const a=new A();a.compile({type:'string'})('x')&&console.log('OK')` } })],
  ['valibot',     E({ pkg: 'valibot',     category: 'validator' })],
  ['superstruct', E({ pkg: 'superstruct', category: 'validator' })],

  // --- String / collection utils ---
  ['lodash',     E({ pkg: 'lodash',     category: 'string-util', api: { sample: `const _=require('lodash');console.log(_.chunk([1,2,3,4],2).length===2?'OK':'BAD')` } })],
  ['ramda',      E({ pkg: 'ramda',      category: 'string-util', api: { sample: `const R=require('ramda');console.log(R.add(1,2)===3?'OK':'BAD')` } })],
  ['change-case',E({ pkg: 'change-case',category: 'string-util' })],
  ['semver',     E({ pkg: 'semver',     category: 'string-util', api: { sample: `const s=require('semver');console.log(s.gt('2.0.0','1.0.0')?'OK':'BAD')` } })],
  ['nanoid',     E({ pkg: 'nanoid',     category: 'string-util', api: { sample: `const {nanoid}=require('nanoid');console.log(nanoid().length>0?'OK':'BAD')` } })],
  ['uuid',       E({ pkg: 'uuid',       category: 'string-util', api: { sample: `const {v4}=require('uuid');console.log(v4().length===36?'OK':'BAD')` } })],
  ['ms',         E({ pkg: 'ms',         category: 'string-util', api: { sample: `const ms=require('ms');console.log(ms('2h')===7200000?'OK':'BAD')` } })],
  ['picocolors', E({ pkg: 'picocolors', category: 'string-util', api: { sample: `const c=require('picocolors');console.log(typeof c.red==='function'?'OK':'BAD')` } })],
  ['chalk',      E({ pkg: 'chalk',      category: 'string-util' })],
  ['kleur',      E({ pkg: 'kleur',      category: 'string-util' })],

  // --- Date ---
  ['dayjs',    E({ pkg: 'dayjs',    category: 'date', api: { sample: `const d=require('dayjs');console.log(d().add(1,'day').isValid()?'OK':'BAD')` } })],
  ['date-fns', E({ pkg: 'date-fns', category: 'date', api: { sample: `const {addDays,format}=require('date-fns');console.log(format(addDays(new Date(),1),'yyyy')?'OK':'BAD')` } })],
  ['moment',   E({ pkg: 'moment',   category: 'date', api: { sample: `const m=require('moment');console.log(m().add(1,'day').isValid()?'OK':'BAD')` } })],
  ['luxon',    E({ pkg: 'luxon',    category: 'date', api: { sample: `const {DateTime}=require('luxon');console.log(DateTime.now().toISO()?'OK':'BAD')` } })],

  // --- FS / glob ---
  ['fs-extra',  E({ pkg: 'fs-extra',  category: 'fs-util', api: { sample: `const fse=require('fs-extra');console.log(typeof fse.ensureDir==='function'?'OK':'BAD')` } })],
  ['fast-glob', E({ pkg: 'fast-glob', category: 'fs-util', api: { sample: `const fg=require('fast-glob');console.log(typeof fg==='function'||typeof fg.sync==='function'?'OK':'BAD')` } })],
  ['globby',    E({ pkg: 'globby',    category: 'fs-util' })],
  ['glob',      E({ pkg: 'glob',      category: 'fs-util' })],
  ['chokidar',  E({ pkg: 'chokidar',  category: 'fs-util' })],
  ['graceful-fs', E({ pkg: 'graceful-fs', category: 'fs-util' })],

  // --- Logger ---
  ['pino',    E({ pkg: 'pino',    category: 'logger', api: { sample: `const p=require('pino')();p.info('hello');console.log('OK')` } })],
  ['winston', E({ pkg: 'winston', category: 'logger', api: { sample: `const w=require('winston');const l=w.createLogger({transports:[new w.transports.Console()]});l.info('x');console.log('OK')` } })],
  ['debug',   E({ pkg: 'debug',   category: 'logger', api: { sample: `const d=require('debug')('x');d('hi');console.log('OK')` } })],
  ['consola', E({ pkg: 'consola', category: 'logger' })],
  ['loglevel',E({ pkg: 'loglevel',category: 'logger' })],

  // --- CLI ---
  ['commander', E({ pkg: 'commander', category: 'cli', bin: 'commander', api: { sample: `const {program}=require('commander');program.option('--foo');program.parse(['node','x']);console.log('OK')` } })],
  ['yargs',     E({ pkg: 'yargs',     category: 'cli', bin: 'yargs',     api: { sample: `const y=require('yargs/yargs')(['--foo','1']).argv;console.log('OK')` } })],
  ['meow',      E({ pkg: 'meow',      category: 'cli' })],
  ['cac',       E({ pkg: 'cac',       category: 'cli' })],
  ['sade',      E({ pkg: 'sade',      category: 'cli' })],

  // --- Crypto ---
  ['bcrypt',         E({ pkg: 'bcrypt',         category: 'crypto' })],
  ['bcryptjs',       E({ pkg: 'bcryptjs',       category: 'crypto', api: { sample: `const b=require('bcryptjs');console.log(b.hashSync('x',1).length>0?'OK':'BAD')` } })],
  ['jsonwebtoken',   E({ pkg: 'jsonwebtoken',   category: 'crypto', api: { sample: `const j=require('jsonwebtoken');const t=j.sign({a:1},'s');console.log(j.verify(t,'s').a===1?'OK':'BAD')` } })],
  ['crypto-js',      E({ pkg: 'crypto-js',      category: 'crypto', api: { sample: `const c=require('crypto-js');console.log(c.MD5('x').toString().length===32?'OK':'BAD')` } })],
  ['jose',           E({ pkg: 'jose',           category: 'crypto' })],

  // --- Parsers ---
  ['js-yaml',         E({ pkg: 'js-yaml',         category: 'parser', api: { sample: `const y=require('js-yaml');console.log(y.load('a: 1').a===1?'OK':'BAD')` } })],
  ['toml',            E({ pkg: 'toml',            category: 'parser' })],
  ['xml2js',          E({ pkg: 'xml2js',          category: 'parser' })],
  ['fast-xml-parser', E({ pkg: 'fast-xml-parser', category: 'parser' })],
  ['acorn',           E({ pkg: 'acorn',           category: 'parser', api: { sample: `const a=require('acorn');console.log(a.parse('1+1',{ecmaVersion:2020})?'OK':'BAD')` } })],
  ['parse5',          E({ pkg: 'parse5',          category: 'parser' })],
  ['csv-parse',       E({ pkg: 'csv-parse',       category: 'parser' })],
  ['csv-parser',      E({ pkg: 'csv-parser',      category: 'parser' })],

  // --- Template ---
  ['handlebars', E({ pkg: 'handlebars', category: 'template', api: { sample: `const H=require('handlebars');console.log(H.compile('Hi {{n}}')({n:'x'})==='Hi x'?'OK':'BAD')` } })],
  ['mustache',   E({ pkg: 'mustache',   category: 'template', api: { sample: `const m=require('mustache');console.log(m.render('Hi {{n}}',{n:'x'})==='Hi x'?'OK':'BAD')` } })],
  ['ejs',        E({ pkg: 'ejs',        category: 'template', api: { sample: `const e=require('ejs');console.log(e.render('<%=n%>',{n:'x'})==='x'?'OK':'BAD')` } })],

  // --- Bundlers / transformers ---
  ['esbuild', E({ pkg: 'esbuild', category: 'bundler' })],
  ['rollup',  E({ pkg: 'rollup',  category: 'bundler' })],
  ['sucrase', E({ pkg: 'sucrase', category: 'transformer', api: { sample: `const s=require('sucrase');console.log(s.transform('const x:number=1','{transforms:["typescript"]}'.replace(/'/g,'"')&&{transforms:["typescript"]}).code.length>0?'OK':'BAD')` } })],

  // --- Test ---
  ['tape',  E({ pkg: 'tape',  category: 'test-runner' })],

  // --- DB clients (cheap shape check only — no real DB) ---
  ['knex',     E({ pkg: 'knex',     category: 'db' })],
  ['kysely',   E({ pkg: 'kysely',   category: 'db' })],
  ['mongoose', E({ pkg: 'mongoose', category: 'db' })],

  // --- Misc ESM-popular ones the runner tests as ESM ---
  ['execa', E({ pkg: 'execa', category: 'misc' })],
]);
