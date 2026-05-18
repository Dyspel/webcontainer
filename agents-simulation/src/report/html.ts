/**
 * HTML reporter — single self-contained file (no external assets) so it
 * can be checked in or attached to a CI run without breaking.
 *
 * Layout: summary card + per-persona table + per-scenario table + a long
 * outcomes grid with filtering by status.
 */
import { writeFileSync } from 'node:fs';

import type { JsonReport } from './json.ts';

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch] as string));
}

function pct(n: number, d: number): string {
  if (!d) return '–';
  return Math.round((n / d) * 100) + '%';
}

function statBar(label: string, s: { total: number; pass: number; fail: number; skip: number }): string {
  const greenPct = (s.pass / Math.max(1, s.total)) * 100;
  const redPct   = (s.fail / Math.max(1, s.total)) * 100;
  const skipPct  = (s.skip / Math.max(1, s.total)) * 100;
  return `<tr>
    <td><b>${esc(label)}</b></td>
    <td class="num">${s.total}</td>
    <td class="num pass">${s.pass}</td>
    <td class="num fail">${s.fail}</td>
    <td class="num skip">${s.skip}</td>
    <td class="num">${pct(s.pass, s.total - s.skip)}</td>
    <td class="bar">
      <div class="bar-track">
        <div class="bar-pass" style="width:${greenPct.toFixed(1)}%"></div>
        <div class="bar-fail" style="width:${redPct.toFixed(1)}%"></div>
        <div class="bar-skip" style="width:${skipPct.toFixed(1)}%"></div>
      </div>
    </td>
  </tr>`;
}

export function buildHtml(report: JsonReport): string {
  const { summary, outcomes, generatedAt, config } = report;

  const personaRows = Object.entries(summary.byPersona).sort()
    .map(([k, v]) => statBar(k, v)).join('');
  const scenarioRows = Object.entries(summary.byScenario).sort()
    .map(([k, v]) => statBar(k, v)).join('');

  const outcomeRows = outcomes.map((o) => `
    <tr data-status="${o.status}">
      <td class="status-cell ${o.status}">${o.status}</td>
      <td>${esc(o.persona)}</td>
      <td>${esc(o.scenario)}</td>
      <td><code>${esc(o.pkg)}</code></td>
      <td class="num">${o.durationMs}ms</td>
      <td class="reason">${esc(o.reason ?? '')}</td>
    </tr>`).join('');

  const grandPct = pct(summary.pass, summary.total - summary.skip);

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<title>agents-sim · ${grandPct} green</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.45 ui-sans-serif, system-ui, -apple-system; max-width: 1180px; margin: 24px auto; padding: 0 16px; }
  h1, h2 { margin: 16px 0 8px; }
  .meta { color: #666; font-size: 13px; }
  table { border-collapse: collapse; width: 100%; margin: 8px 0 24px; }
  th, td { padding: 6px 8px; border-bottom: 1px solid #2a2a2a22; text-align: left; vertical-align: top; }
  th { background: #00000008; font-weight: 600; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .pass { color: #1c8a3c; }
  .fail { color: #b8231b; }
  .skip { color: #b88a00; }
  .bar { width: 220px; }
  .bar-track { display: flex; height: 8px; background: #0001; border-radius: 4px; overflow: hidden; }
  .bar-pass { background: #1c8a3c; }
  .bar-fail { background: #b8231b; }
  .bar-skip { background: #b88a00; }
  .summary-card { display: flex; gap: 18px; padding: 14px 18px; border: 1px solid #0002; border-radius: 8px; align-items: baseline; }
  .summary-card .big { font-size: 32px; font-weight: 700; }
  .status-cell { font-weight: 600; text-transform: uppercase; font-size: 11px; padding-top: 8px; }
  .status-cell.pass { color: #1c8a3c; }
  .status-cell.fail { color: #b8231b; }
  .status-cell.skip { color: #b88a00; }
  .reason { color: #b8231b; max-width: 480px; overflow-wrap: anywhere; }
  .filters { display: flex; gap: 12px; margin-bottom: 10px; }
  .filters label { display: flex; align-items: center; gap: 4px; font-size: 13px; }
  code { font: 12px/1.4 ui-monospace, Menlo, monospace; background: #00000010; padding: 1px 4px; border-radius: 3px; }
</style>
</head><body>
<h1>agents-sim report</h1>
<div class="meta">generated ${esc(generatedAt)} · seed=${esc(config.seed)} · concurrency=${esc(config.concurrency)} · personas=[${esc(config.personas.join(', '))}]</div>

<div class="summary-card">
  <div><div class="big pass">${summary.pass}</div><div class="meta">pass</div></div>
  <div><div class="big fail">${summary.fail}</div><div class="meta">fail</div></div>
  <div><div class="big skip">${summary.skip}</div><div class="meta">skip</div></div>
  <div><div class="big">${summary.total}</div><div class="meta">total</div></div>
  <div style="margin-left:auto;"><div class="big">${grandPct}</div><div class="meta">green of runs</div></div>
</div>

<h2>Per persona</h2>
<table><thead><tr><th>persona</th><th class="num">total</th><th class="num">pass</th><th class="num">fail</th><th class="num">skip</th><th class="num">% green</th><th>distribution</th></tr></thead>
<tbody>${personaRows}</tbody></table>

<h2>Per scenario</h2>
<table><thead><tr><th>scenario</th><th class="num">total</th><th class="num">pass</th><th class="num">fail</th><th class="num">skip</th><th class="num">% green</th><th>distribution</th></tr></thead>
<tbody>${scenarioRows}</tbody></table>

<h2>Outcomes</h2>
<div class="filters">
  <label><input type="checkbox" data-filter="pass" checked> pass</label>
  <label><input type="checkbox" data-filter="fail" checked> fail</label>
  <label><input type="checkbox" data-filter="skip" checked> skip</label>
</div>
<table><thead><tr><th>status</th><th>persona</th><th>scenario</th><th>pkg</th><th class="num">duration</th><th>reason</th></tr></thead>
<tbody id="outcomes">${outcomeRows}</tbody></table>

<script>
  const cbs = document.querySelectorAll('input[data-filter]');
  function apply() {
    const want = new Set(Array.from(cbs).filter(cb => cb.checked).map(cb => cb.dataset.filter));
    for (const row of document.querySelectorAll('#outcomes tr')) {
      row.style.display = want.has(row.dataset.status) ? '' : 'none';
    }
  }
  cbs.forEach(cb => cb.addEventListener('change', apply));
</script>
</body></html>`;
}

export function writeHtmlReport(path: string, report: JsonReport): void {
  writeFileSync(path, buildHtml(report));
}
