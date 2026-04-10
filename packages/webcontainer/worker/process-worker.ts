/**
 * Web Worker entry point for running long-lived processes.
 *
 * Each worker:
 * 1. Receives an 'init' message with kernel connection info
 * 2. Receives 'exec' messages to run a command
 * 3. Posts 'stdout'/'stderr' messages as output is produced
 * 4. Posts 'exit' when the process terminates
 *
 * Currently, the Node.js runtime executes on the main thread
 * via WorkerManager.execNode(). This worker scaffold is ready
 * for future migration of long-running processes to dedicated workers.
 */

import type { WorkerInMessage, WorkerOutMessage } from '../src/worker-manager.js';
import { executeScript, executeCode } from './node-runtime.js';
import type { KernelRpc } from './node-runtime.js';
import pathModule from './builtins/path.js';

declare const self: DedicatedWorkerGlobalScope;

let initialized = false;
let rpc: KernelRpc | null = null;

self.onmessage = async (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;

  switch (msg.type) {
    case 'init': {
      try {
        // In worker mode, KernelRpc would be backed by postMessage
        // to the main thread. For now, mark as initialized with a
        // placeholder — actual execution happens on the main thread.
        initialized = true;
        post({ type: 'ready' });
      } catch (err) {
        post({
          type: 'error',
          pid: 0,
          message: `Worker init failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      break;
    }

    case 'exec': {
      if (!initialized || !rpc) {
        post({
          type: 'error',
          pid: msg.pid,
          message: 'Worker not initialized',
        });
        return;
      }

      const { pid, command, args, cwd, env } = msg;

      (async () => {
        try {
          const execOpts = {
            cwd,
            env: env || {},
            argv: args,
            onStdout: (data: string) => post({ type: 'stdout', pid, data }),
            onStderr: (data: string) => post({ type: 'stderr', pid, data }),
          };

          let result;

          if (command === 'node') {
            const evalIdx = args.indexOf('-e') !== -1 ? args.indexOf('-e') : args.indexOf('--eval');
            if (evalIdx !== -1 && evalIdx + 1 < args.length) {
              result = await executeCode(rpc, args[evalIdx + 1], execOpts);
            } else if (args[0] && !args[0].startsWith('-')) {
              let scriptPath = args[0];
              if (!pathModule.isAbsolute(scriptPath)) {
                scriptPath = pathModule.join(cwd, scriptPath);
              }
              result = await executeScript(rpc, scriptPath, execOpts);
            } else {
              post({ type: 'stdout', pid, data: 'node: unsupported arguments\n' });
              post({ type: 'exit', pid, code: 1 });
              return;
            }
          } else {
            post({ type: 'stdout', pid, data: `${command}: not supported in worker mode\n` });
            post({ type: 'exit', pid, code: 127 });
            return;
          }

          post({ type: 'exit', pid, code: result.exitCode });
        } catch (err) {
          post({
            type: 'stderr',
            pid,
            data: `${command}: ${err instanceof Error ? err.message : String(err)}\n`,
          });
          post({ type: 'exit', pid, code: 1 });
        }
      })();
      break;
    }

    case 'stdin':
    case 'kill':
    case 'resize':
      // Not yet implemented — worker-based process execution is scaffolded
      // but processes currently run on the main thread via WorkerManager.
      break;
  }
};

function post(msg: WorkerOutMessage): void {
  self.postMessage(msg);
}
