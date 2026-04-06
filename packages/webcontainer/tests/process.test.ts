import { describe, it, expect } from 'vitest';
import { ContainerProcess } from '../src/process.js';

describe('ContainerProcess', () => {
  it('resolves exit promise with code', async () => {
    const proc = new ContainerProcess(1);
    proc.resolveExit(0);
    const code = await proc.exit;
    expect(code).toBe(0);
  });

  it('resolves exit with non-zero code', async () => {
    const proc = new ContainerProcess(42);
    proc.resolveExit(1);
    const code = await proc.exit;
    expect(code).toBe(1);
  });

  it('kill() sets exit code to -1', async () => {
    const proc = new ContainerProcess(1);
    proc.kill();
    const code = await proc.exit;
    expect(code).toBe(-1);
  });

  it('kill() is idempotent', async () => {
    const proc = new ContainerProcess(1);
    proc.kill();
    proc.kill(); // should not throw
    const code = await proc.exit;
    expect(code).toBe(-1);
  });

  it('pushOutput normalizes \\n to \\r\\n', async () => {
    const proc = new ContainerProcess(1);
    const reader = proc.output.getReader();

    proc.pushOutput('line1\nline2\n');
    proc.resolveExit(0);

    const { value } = await reader.read();
    expect(value).toBe('line1\r\nline2\r\n');
  });

  it('pushOutput preserves existing \\r\\n', async () => {
    const proc = new ContainerProcess(1);
    const reader = proc.output.getReader();

    proc.pushOutput('already\r\nnormalized\r\n');
    proc.resolveExit(0);

    const { value } = await reader.read();
    expect(value).toBe('already\r\nnormalized\r\n');
  });

  it('output stream closes on resolveExit', async () => {
    const proc = new ContainerProcess(1);
    const reader = proc.output.getReader();

    proc.pushOutput('data');
    proc.resolveExit(0);

    const chunk1 = await reader.read();
    expect(chunk1.done).toBe(false);
    expect(chunk1.value).toBe('data');

    const chunk2 = await reader.read();
    expect(chunk2.done).toBe(true);
  });

  it('does not push output after kill', async () => {
    const proc = new ContainerProcess(1);
    const reader = proc.output.getReader();

    proc.pushOutput('before');
    proc.kill();
    proc.pushOutput('after'); // should be ignored

    const { value } = await reader.read();
    expect(value).toBe('before');
  });

  it('getPid returns the correct PID', () => {
    const proc = new ContainerProcess(99);
    expect(proc.getPid()).toBe(99);
  });

  it('resize updates dimensions', () => {
    const proc = new ContainerProcess(1);
    expect(proc.getDimensions()).toEqual({ cols: 80, rows: 24 });
    proc.resize({ cols: 120, rows: 40 });
    expect(proc.getDimensions()).toEqual({ cols: 120, rows: 40 });
  });

  it('onResize callback fires on resize', () => {
    const proc = new ContainerProcess(1);
    let captured: { cols: number; rows: number } | null = null;
    proc.onResize = (dims) => { captured = dims; };
    proc.resize({ cols: 200, rows: 50 });
    expect(captured).toEqual({ cols: 200, rows: 50 });
  });

  it('input stream calls onInput callback', async () => {
    const proc = new ContainerProcess(1);
    let received = '';
    proc.onInput = (data) => { received += data; };

    const writer = proc.input.getWriter();
    await writer.write('hello');
    await writer.write(' world');
    writer.releaseLock();

    expect(received).toBe('hello world');
  });

  it('input stream ignores data after kill', async () => {
    const proc = new ContainerProcess(1);
    let received = '';
    proc.onInput = (data) => { received += data; };

    const writer = proc.input.getWriter();
    await writer.write('before');
    proc.kill();
    await writer.write('after');
    writer.releaseLock();

    expect(received).toBe('before');
  });

  it('resolveExit is idempotent (double call does not throw)', async () => {
    const proc = new ContainerProcess(1);
    proc.resolveExit(0);
    proc.resolveExit(1); // second call should be silently ignored
    const code = await proc.exit;
    expect(code).toBe(0); // first call wins
  });
});
