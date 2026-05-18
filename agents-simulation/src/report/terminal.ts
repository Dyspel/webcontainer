/**
 * Terminal reporter — colored, live-updating per-persona summary.
 *
 * Uses HOST_PROCESS / HOST_CONSOLE captured at module-load (env.ts) so the
 * runtime's per-spawn hijack of `globalThis.process` / `globalThis.console`
 * doesn't reroute our output into a guest's pipe.
 */
import type { Outcome, RunConfig } from '../types.ts';
import type { RunSlot } from '../selectors.ts';
import { HOST_PROCESS, HOST_CONSOLE } from '../env.ts';

const isTTY = HOST_PROCESS.stdout.isTTY;
const c = (n: string) => (s: unknown): string => (isTTY ? `\x1b[${n}m${s}\x1b[0m` : String(s));
export const dim    = c('2');
export const bold   = c('1');
export const green  = c('32');
export const red    = c('31');
export const yellow = c('33');
export const cyan   = c('36');
export const gray   = c('90');

function bar(pct: number, width = 20): string {
  const filled = Math.round((pct / 100) * width);
  return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

export interface LiveStats {
  total: number;
  done: number;
  byPersona: Map<string, { total: number; done: number; pass: number; fail: number; skip: number }>;
}

export function newStats(slots: RunSlot[]): LiveStats {
  const byPersona = new Map<string, { total: number; done: number; pass: number; fail: number; skip: number }>();
  for (const slot of slots) {
    const k = slot.persona.id;
    const cur = byPersona.get(k) ?? { total: 0, done: 0, pass: 0, fail: 0, skip: 0 };
    cur.total++;
    byPersona.set(k, cur);
  }
  return { total: slots.length, done: 0, byPersona };
}

export function ingestOutcome(stats: LiveStats, o: Outcome): void {
  const cur = stats.byPersona.get(o.persona);
  if (!cur) return;
  cur.done++;
  if (o.status === 'pass') cur.pass++;
  else if (o.status === 'fail') cur.fail++;
  else cur.skip++;
  stats.done++;
}

export function bootBanner(config: RunConfig, slots: RunSlot[]): void {
  HOST_CONSOLE.log(dim('[agents-sim] ') +
    bold(`${slots.length} scenarios`) +
    dim(` across ${config.personas.length} personas (concurrency=${config.concurrency}, seed=${config.seed})`));
}

export function liveLine(stats: LiveStats, slot?: RunSlot, outcome?: Outcome): void {
  if (!isTTY) {
    if (outcome) {
      const tag = outcome.status === 'pass' ? '+' : outcome.status === 'fail' ? '!' : '-';
      HOST_CONSOLE.log(`${tag} ${outcome.persona.padEnd(14)} ${outcome.scenario.padEnd(18)} ${outcome.pkg}${outcome.reason ? ' — ' + outcome.reason.slice(0, 80) : ''}`);
    }
    return;
  }
  const pct = stats.total ? Math.round((stats.done / stats.total) * 100) : 0;
  const label = slot
    ? gray(`${slot.persona.id}/${slot.scenario.id}/${slot.pkg}`).slice(0, 80)
    : '';
  HOST_PROCESS.stdout.write(`\r${dim('[agents-sim] ')}${bar(pct)} ${pct.toString().padStart(3)}% ${stats.done}/${stats.total} ${label.padEnd(80)}\x1b[K`);
}

export function finalReport(stats: LiveStats, outcomes: Outcome[]): void {
  if (isTTY) HOST_PROCESS.stdout.write('\r\x1b[K');
  HOST_CONSOLE.log('');

  let totalPass = 0, totalFail = 0, totalSkip = 0;
  const personas = Array.from(stats.byPersona.keys()).sort();
  const longest = Math.max(...personas.map((p) => p.length), 14);

  for (const p of personas) {
    const s = stats.byPersona.get(p)!;
    totalPass += s.pass; totalFail += s.fail; totalSkip += s.skip;
    const pct = s.total ? Math.round((s.pass / Math.max(1, s.total - s.skip)) * 100) : 0;
    const passClr = s.fail === 0 ? green : (s.pass > s.fail ? yellow : red);
    HOST_CONSOLE.log(
      `  ${bold(p.padEnd(longest))}  ${bar(s.done / Math.max(1, s.total) * 100, 12)}  ` +
      `${String(s.done).padStart(4)}/${String(s.total).padEnd(4)}  ` +
      `${passClr(String(s.pass).padStart(4) + ' pass')}  ${red(String(s.fail).padStart(3) + ' fail')}  ${yellow(String(s.skip).padStart(3) + ' skip')}  ${dim('(' + pct + '% green of runs)')}`,
    );
  }
  HOST_CONSOLE.log('');
  const grand = totalPass + totalFail + totalSkip;
  const grandPct = grand ? Math.round((totalPass / Math.max(1, grand - totalSkip)) * 100) : 0;
  HOST_CONSOLE.log(bold(
    `  TOTAL: ${green(totalPass + ' pass')} · ${red(totalFail + ' fail')} · ${yellow(totalSkip + ' skip')}  / ${grand}  (${grandPct}% green)`,
  ));

  const fails = outcomes.filter((o) => o.status === 'fail').slice(0, 12);
  if (fails.length > 0) {
    HOST_CONSOLE.log('');
    HOST_CONSOLE.log(bold('  Top failures:'));
    for (const o of fails) {
      HOST_CONSOLE.log(`    ${red('✗')} ${o.persona}/${o.scenario}/${cyan(o.pkg)} — ${(o.reason ?? '?').slice(0, 110)}`);
    }
  }
}
