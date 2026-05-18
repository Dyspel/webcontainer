/**
 * On-disk store for run artifacts. Keeps the last N runs under a
 * configurable directory so MCP tools can list recent runs and diff against
 * baselines.
 *
 * The store is intentionally simple — one JSON per run, named with an ISO
 * timestamp. No index file, no DB. `recent()` walks the directory; the
 * cost is fine for the small N we keep.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import type { JsonReport } from '../report/json.ts';

const DEFAULT_DIR = process.env.WC_AGENTS_RUNS_DIR
  ?? join(homedir(), '.cache', 'webcontainer-agents-sim', 'runs');

export interface StoredRun {
  id: string;
  path: string;
  generatedAt: string;
  summary: JsonReport['summary'];
}

export class RunsStore {
  constructor(public readonly dir: string = DEFAULT_DIR) {
    mkdirSync(this.dir, { recursive: true });
  }

  /** Persist a report; returns the absolute path. */
  save(report: JsonReport, tag = ''): string {
    const safeTag = tag.replace(/[^a-zA-Z0-9_-]/g, '');
    const stamp = report.generatedAt.replace(/[:.]/g, '-').slice(0, 19); // 2026-05-18T04-14-52
    const fname = safeTag ? `${stamp}_${safeTag}.json` : `${stamp}.json`;
    const path = join(this.dir, fname);
    writeFileSync(path, JSON.stringify(report, null, 2));
    return path;
  }

  /** List up to `limit` most-recent runs, newest first. */
  recent(limit = 20): StoredRun[] {
    if (!existsSync(this.dir)) return [];
    const entries = readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const p = join(this.dir, f);
        try { return { f, p, mtime: statSync(p).mtimeMs }; }
        catch { return null; }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);
    const out: StoredRun[] = [];
    for (const { f, p } of entries) {
      try {
        const r = JSON.parse(readFileSync(p, 'utf8')) as JsonReport;
        out.push({
          id: f.replace(/\.json$/, ''),
          path: p,
          generatedAt: r.generatedAt,
          summary: r.summary,
        });
      } catch { /* skip corrupt */ }
    }
    return out;
  }

  /** Load a report by id (filename without `.json`) or absolute path. */
  load(idOrPath: string): JsonReport {
    const path = idOrPath.startsWith('/') ? idOrPath : join(this.dir, idOrPath + '.json');
    return JSON.parse(readFileSync(path, 'utf8')) as JsonReport;
  }

  /** Prune to the last N runs to bound disk usage. */
  prune(keep = 50): number {
    const all = this.recent(10_000);
    let removed = 0;
    for (const r of all.slice(keep)) {
      try { unlinkSync(r.path); removed++; } catch { /* ignore */ }
    }
    return removed;
  }
}
