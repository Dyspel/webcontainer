/** Spawn a command, collect its output, and wait for it to exit. */
export async function runProcess(
  c: { spawn(cmd: string, args: string[]): Promise<{ output: ReadableStream<string>; exit: Promise<number> }> },
  cmd: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string }> {
  const p = await c.spawn(cmd, args);
  let stdout = '';
  const drained = p.output.pipeTo(new WritableStream({ write: (t) => { stdout += t; } })).catch(() => {});
  const exitCode = await p.exit;
  await Promise.race([drained, new Promise((r) => setTimeout(r, 50))]);
  return { exitCode, stdout };
}
