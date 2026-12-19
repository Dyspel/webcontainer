import { describe, it, expect } from 'vitest';
import { createReadlineModule } from '../worker/builtins/readline.js';
import { Readable } from '../worker/builtins/stream.js';

const readline = createReadlineModule();

/** Minimal writable sink that records everything written. */
function makeSink() {
  const chunks: string[] = [];
  return {
    write(data: string) { chunks.push(data); },
    get output() { return chunks.join(''); },
  };
}

describe('readline.createInterface', () => {
  it('emits a "line" event per newline', async () => {
    const input = new Readable({ read() {} });
    const rl = readline.createInterface({ input });

    const lines: string[] = [];
    rl.on('line', (line: unknown) => lines.push(line as string));

    input.push('first\nsecond\nthird\n');
    input.push(null);

    await new Promise<void>((resolve) => rl.on('close', () => resolve()));
    expect(lines).toEqual(['first', 'second', 'third']);
  });

  it('handles CRLF line endings', async () => {
    const input = new Readable({ read() {} });
    const rl = readline.createInterface({ input });

    const lines: string[] = [];
    rl.on('line', (line: unknown) => lines.push(line as string));

    input.push('one\r\ntwo\r\nthree\r\n');
    input.push(null);

    await new Promise<void>((resolve) => rl.on('close', () => resolve()));
    expect(lines).toEqual(['one', 'two', 'three']);
  });

  it('handles chunked input that splits a line', async () => {
    const input = new Readable({ read() {} });
    const rl = readline.createInterface({ input });

    const lines: string[] = [];
    rl.on('line', (line: unknown) => lines.push(line as string));

    input.push('part1');
    input.push('part2');
    input.push('\nline2\n');
    input.push(null);

    await new Promise<void>((resolve) => rl.on('close', () => resolve()));
    expect(lines).toEqual(['part1part2', 'line2']);
  });

  it('flushes a trailing line without newline at end', async () => {
    const input = new Readable({ read() {} });
    const rl = readline.createInterface({ input });

    const lines: string[] = [];
    rl.on('line', (line: unknown) => lines.push(line as string));

    input.push('complete\nno-newline');
    input.push(null);

    await new Promise<void>((resolve) => rl.on('close', () => resolve()));
    expect(lines).toEqual(['complete', 'no-newline']);
  });

  it('question() callback fires after input arrives', async () => {
    const input = new Readable({ read() {} });
    const output = makeSink();
    const rl = readline.createInterface({ input, output });

    let received: string | null = null;
    rl.question('Name? ', (name: string) => {
      received = name;
    });

    input.push('Bob\n');
    await new Promise((r) => setTimeout(r, 10));

    expect(output.output).toBe('Name? ');
    expect(received).toBe('Bob');
  });

  it('question() promise form', async () => {
    const input = new Readable({ read() {} });
    const output = makeSink();
    const rl = readline.createInterface({ input, output });

    const answerPromise = rl.question('Q? ') as Promise<string>;
    input.push('promise-answer\n');
    const answer = await answerPromise;
    expect(answer).toBe('promise-answer');
  });

  it('writes the prompt via prompt()', () => {
    const input = new Readable({ read() {} });
    const output = makeSink();
    const rl = readline.createInterface({ input, output, prompt: '$> ' });

    rl.prompt();
    expect(output.output).toBe('$> ');

    rl.setPrompt('#> ');
    rl.prompt();
    expect(output.output).toBe('$> #> ');
  });

  it('async iterator consumes lines', async () => {
    const input = new Readable({ read() {} });
    const rl = readline.createInterface({ input });

    const collected: string[] = [];
    const iteratorPromise = (async () => {
      for await (const line of rl) {
        collected.push(line);
        if (collected.length >= 3) break;
      }
    })();

    input.push('a\nb\nc\n');
    await iteratorPromise;
    expect(collected).toEqual(['a', 'b', 'c']);
  });

  it('close() prevents further line emission', async () => {
    const input = new Readable({ read() {} });
    const rl = readline.createInterface({ input });

    const lines: string[] = [];
    rl.on('line', (line: unknown) => lines.push(line as string));

    input.push('first\n');
    await new Promise((r) => setTimeout(r, 5));
    rl.close();
    input.push('second\n');
    await new Promise((r) => setTimeout(r, 5));

    expect(lines).toEqual(['first']);
  });

  it('exposes cursor helpers as no-ops', () => {
    expect(readline.clearLine({}, 0)).toBe(true);
    expect(readline.clearScreenDown({})).toBe(true);
    expect(readline.cursorTo({}, 0, 0)).toBe(true);
    expect(readline.moveCursor({}, 1, 1)).toBe(true);
  });
});
