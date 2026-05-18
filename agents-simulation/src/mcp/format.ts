/**
 * Output formatting helpers for MCP tool responses.
 *
 * MCP tool results carry `content` blocks that the client renders. We
 * default to a single `text` block per response — small, scannable,
 * markdown-friendly so Claude can quote pieces back to the user.
 */
import type { Outcome } from '../types.ts';

type TextBlock = { type: 'text'; text: string };

export function text(s: string): { content: TextBlock[] } {
  return { content: [{ type: 'text', text: s }] };
}

export function error(s: string): { content: TextBlock[]; isError: true } {
  return { content: [{ type: 'text', text: s }], isError: true };
}

/** Pad+truncate so columns line up in tool output. */
export function col(s: string | number | undefined, w: number): string {
  const str = String(s ?? '');
  return str.length > w ? str.slice(0, w - 1) + '…' : str.padEnd(w);
}

export function summarizeOutcomes(outcomes: Outcome[]): string {
  const pass = outcomes.filter((o) => o.status === 'pass').length;
  const fail = outcomes.filter((o) => o.status === 'fail').length;
  const skip = outcomes.filter((o) => o.status === 'skip').length;
  const pct = outcomes.length ? Math.round((pass / Math.max(1, outcomes.length - skip)) * 100) : 0;
  return `${pass} pass · ${fail} fail · ${skip} skip / ${outcomes.length} (${pct}% green)`;
}

export function tableOutcomes(outcomes: Outcome[], maxRows = 40): string {
  if (outcomes.length === 0) return '(no outcomes)';
  const rows = outcomes.slice(0, maxRows).map((o) => {
    const status = o.status === 'pass' ? '✓' : o.status === 'fail' ? '✗' : '·';
    return `${status} ${col(o.persona, 14)} ${col(o.scenario, 16)} ${col(o.pkg, 28)} ${col(o.durationMs + 'ms', 7)} ${o.reason ? '— ' + o.reason.slice(0, 60) : ''}`;
  }).join('\n');
  const overflow = outcomes.length > maxRows ? `\n… (${outcomes.length - maxRows} more)` : '';
  return rows + overflow;
}

/** Group outcomes by failure reason — useful when triaging a batch. */
export function failureClusters(outcomes: Outcome[]): string {
  const buckets = new Map<string, Outcome[]>();
  for (const o of outcomes) {
    if (o.status !== 'fail') continue;
    const sig = (o.reason ?? '?').replace(/[a-zA-Z0-9_\-./]{20,}/g, '<path>').slice(0, 100);
    const list = buckets.get(sig) ?? [];
    list.push(o);
    buckets.set(sig, list);
  }
  if (buckets.size === 0) return '(no failures)';
  return Array.from(buckets.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 12)
    .map(([sig, list]) =>
      `× ${list.length}×  ${sig}\n    ${list.slice(0, 5).map((o) => o.pkg).join(', ')}${list.length > 5 ? ', …' : ''}`,
    ).join('\n');
}
