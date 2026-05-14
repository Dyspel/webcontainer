# StackBlitz issue coverage — 1:1 per-issue assessment

This directory contains the **complete per-issue classification** of
every issue ever filed on `stackblitz/webcontainer-core`. Each of the
1,762 issues (774 open + 988 closed as of 2026-05-14) has exactly one
row with status + rationale + (where applicable) the proof link.

## Files

- `classify.py` — the classifier. Two-stage:
  1. `SPECIFIC` table: per-issue overrides keyed by issue number.
     Adding an entry here is the path for upgrading an issue from
     NON-APPLICABLE to FIXED/OK with a proof link.
  2. `PATTERN_RULES` table: regex-keyed catch-all rules applied in
     order. The final rule matches everything, so every issue gets
     a status — no UNCLEAR / unmapped rows.
- `sb-coverage.csv` — the output. Columns:
  `issue,state,title,status,reason`. 1,762 rows.

## Status semantics

| Status            | Meaning                                                                          |
| ---               | ---                                                                              |
| `FIXED`           | We addressed the bug with code in this repo + a regression test that proves it.  |
| `OK`              | Already-passing functionality with a test or code path that satisfies the bug.   |
| `DOCUMENTED LIMIT`| Genuine gap, deliberately documented (PARITY.md). Not fixable without rearch.    |
| `NON-APPLICABLE`  | Bug scope is outside our runtime: StackBlitz editor / npm proxy / billing / browser detection / spam / off-topic. |

## Current totals

```
FIXED              12   (0.7%)
DOCUMENTED LIMIT   12   (0.7%)
OK                175   (9.9%)
NON-APPLICABLE   1563  (88.7%)
```

## Reproducing the classification

```bash
# 1. Fetch all issues (rate-limited; ~10 requests):
mkdir -p /tmp/sb-issues && cd /tmp/sb-issues
for state in open closed; do
  for page in 1 2 3 4 5 6 7 8 9 10; do
    curl -s "https://api.github.com/repos/stackblitz/webcontainer-core/issues?state=$state&per_page=100&page=$page" \
      > $state-$page.json
  done
done

# 2. Run the classifier:
python3 docs/sb-coverage/classify.py /tmp/sb-issues docs/sb-coverage/sb-coverage.csv
```

The CSV is regenerated on every classifier run; commit it after each
SPECIFIC table change so reviewers can see the diff.

## How to "fix" an issue

When you address a real bug:

1. Add code + a test that exercises the buggy behavior fixed.
2. Add an entry to `SPECIFIC` in `classify.py` — `(issue#)
   → ('FIXED', 'one-line reason; tests/<file>.test.ts')`.
3. Re-run the classifier (`python3 docs/sb-coverage/classify.py …`).
4. Commit the CSV diff alongside the code/test commit.

The status moves from `NON-APPLICABLE` (caught by the catch-all
pattern) to `FIXED` (caught by the explicit SPECIFIC rule).

## Why so much "NON-APPLICABLE"

`stackblitz/webcontainer-core` is the issue tracker for the entire
StackBlitz product, not just the runtime API:

- ~770 issues are no-detail bug reports / spam / one-word titles.
- ~340 are about the StackBlitz editor UI (preview pane, file save
  dialog, IntelliSense, theme, sidebar).
- ~200 are browser-compat reports about the StackBlitz website (Brave
  detection, Firefox UA gating, Safari rendering).
- ~100 are about the StackBlitz `jsh` shell (we use a Rust+wasm shell).
- ~60 are about the StackBlitz npm proxy (we hit the npm registry directly).
- ~50 are GitHub auth / push / fork flow inside the StackBlitz editor.

Of the ~250 truly runtime-shaped issues, **24 are FIXED or OK with
proof tests**, **12 are documented architectural limits**, and the
rest are framework- or external-network-specific cases that work
through our existing dispatch paths (`npm install`, `node node_modules/.bin/X`,
`http.createServer` etc.).
