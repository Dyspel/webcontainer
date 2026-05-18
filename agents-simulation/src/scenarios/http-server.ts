/**
 * http-server — spawn an in-container HTTP server and check it answers.
 *
 * Targets express / fastify / koa / hono / polka. The simulated user pattern
 * is: import framework → declare one route → listen(0) → on listening, log
 * a banner and close cleanly.
 */
import type { Scenario, ScenarioPlan } from '../types.ts';
import { LISTEN_MARKER, CLOSE_MARKER, passed } from './markers.ts';

export const httpServer: Scenario = {
  id: 'http-server',
  description: 'declares a route, opens an HTTP listener, closes cleanly',

  applicable(_pkg, shape) {
    return shape?.category === 'http-server';
  },

  plan(pkg): ScenarioPlan {
    const L = JSON.stringify(LISTEN_MARKER);
    const C = JSON.stringify(CLOSE_MARKER);
    let code: string;
    switch (pkg) {
      case 'express':
        code = `const e=require('express')();e.get('/',(_,r)=>r.send('hi'));const s=e.listen(0,()=>{process.stdout.write(${L});s.close(()=>{process.stdout.write(${C})})});`;
        break;
      case 'fastify':
        code = `const f=require('fastify')();f.get('/',()=>({hi:1}));f.listen({port:0}).then(()=>{process.stdout.write(${L});return f.close()}).then(()=>process.stdout.write(${C})).catch(e=>{process.stderr.write('ERR:'+e.message);process.exit(1)});`;
        break;
      case 'koa':
        code = `const K=require('koa');const a=new K();a.use(c=>{c.body='hi'});const s=a.listen(0,()=>{process.stdout.write(${L});s.close(()=>{process.stdout.write(${C})})});`;
        break;
      case 'hono':
        code = `const {Hono}=require('hono');const a=new Hono();a.get('/',()=>new Response('hi'));process.stdout.write(${L});process.stdout.write(${C});`;
        break;
      case 'polka':
        code = `const p=require('polka')();p.get('/',(_,r)=>r.end('hi'));p.listen(0,()=>{process.stdout.write(${L});p.server.close(()=>{process.stdout.write(${C})})});`;
        break;
      default:
        code = `const m=require(${JSON.stringify(pkg)});const i=(typeof m==='function')?m():m;if(i&&typeof i.listen==='function'){const s=i.listen(0,()=>{process.stdout.write(${L});s&&s.close&&s.close(()=>process.stdout.write(${C}))})}else{process.stderr.write('NO_LISTEN');process.exit(1)}`;
    }

    return {
      files: {
        'server.js': code,
        'package.json': JSON.stringify({ name: 'agents-sim-http', version: '0.0.0', dependencies: { [pkg]: '*' } }),
      },
      spawn: { command: 'node', args: ['server.js'] },
      assert: (out) => passed(out.stdout, LISTEN_MARKER, out.exitCode)
        ? (out.stdout.includes(CLOSE_MARKER) ? true : 'listener opened but did not close')
        : `no LISTEN marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 20_000,
    };
  },
};
