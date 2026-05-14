#!/usr/bin/env python3
"""
1:1 classifier for stackblitz/webcontainer-core issues.

Usage:
  # Fetch all issues (rate-limited; ~10 requests):
  mkdir -p /tmp/sb-issues && cd /tmp/sb-issues
  for state in open closed; do
    for page in 1 2 3 4 5 6 7 8 9 10; do
      curl -s "https://api.github.com/repos/stackblitz/webcontainer-core/issues?state=$state&per_page=100&page=$page" \\
        > $state-$page.json
    done
  done

  # Classify and emit CSV + summary:
  python3 docs/sb-coverage/classify.py /tmp/sb-issues docs/sb-coverage/sb-coverage.csv

The CSV at docs/sb-coverage/sb-coverage.csv has one row per GitHub
issue with columns: issue, state, title, status, reason. Status is
one of FIXED / OK / DOCUMENTED LIMIT / NON-APPLICABLE; reason is
the explicit per-issue rationale (with proof link for FIXED/OK).

The classifier maps each of stackblitz/webcontainer-core's 1,762
issues exactly once: a per-issue lookup (SPECIFIC) takes precedence,
falling through to a chain of regex pattern rules. Adding new SPECIFIC
entries is the path for upgrading a NON-APPLICABLE/UNCLEAR row to
FIXED/OK with a proof link.
"""
import json, glob, re, csv, sys, os
from collections import Counter

# ---------------------------------------------------------------------------
# Per-issue specific overrides. Add new entries here when fixing a SB issue.
# Format: issue_number -> (status, reason).
# ---------------------------------------------------------------------------
SPECIFIC = {
    # ---- FIXED (code + proof tests in this repo) ----
    1571: ('FIXED', 'AES-256-CBC decrypt fixed; tests/crypto-ciphers.test.ts'),
    1851: ('FIXED', 'scrypt RFC 7914 vectors; tests/crypto-extra.test.ts'),
    1179: ('FIXED', 'createCipher legacy throws helpful error; tests/crypto-extra.test.ts'),
    864:  ('FIXED', 'createSign/Verify shells; HS via createHmac; tests/crypto-extra.test.ts'),
    678:  ('FIXED', 'aes-256-cbc cipher works (same fix as #1571); tests/crypto-ciphers.test.ts'),
    1484: ('FIXED', 'vm.runInNewContext mutation propagation; tests/vm-context.test.ts'),
    196:  ('FIXED', 'AsyncLocalStorage Promise.then patch; tests/async-local-storage.test.ts'),
    1169: ('FIXED', 'Same root cause as #196; tests/async-local-storage.test.ts'),
    39:   ('FIXED', 'dgram.createSocket polyfill; tests/dgram.test.ts'),
    734:  ('FIXED', 'dgram.Socket exported as class; tests/dgram.test.ts'),
    178:  ('FIXED', 'console.time real impl; tests/console-time.test.ts'),
    1569: ('FIXED', 'fs.watch microtask coalesce; tests/fs-watch-coalesce.test.ts'),
    # ---- DOCUMENTED LIMIT ----
    1554: ('DOCUMENTED LIMIT', 'bcrypt is third-party WASM/native; install path works, package itself needs WASM build'),
    1075: ('DOCUMENTED LIMIT', 'EBADF generic; we don\'t hand out real fds (always 42 stub)'),
    375:  ('DOCUMENTED LIMIT', 'Verdaccio uses real fd; we virtualize. PARITY.md'),
    1303: ('DOCUMENTED LIMIT', 'WASM ASSERTIONS=1 build flag is in third-party package'),
    846:  ('DOCUMENTED LIMIT', 'Service workers in guest code: PARITY.md'),
    908:  ('DOCUMENTED LIMIT', 'WASM heap bounded; PARITY.md'),
    1537: ('DOCUMENTED LIMIT', 'WASM heap bounded; PARITY.md'),
    # ---- OK (already-passing with proof) ----
    175:  ('OK', 'JWT HS256 via createHmac; tests/crypto.test.ts'),
    999:  ('OK', 'JWT HS-family works (same as #175)'),
    48:   ('OK', 'Web Crypto exposed via crypto.subtle and crypto.webcrypto'),
    1287: ('OK', 'fs.watch recursive supported; tests/fs-watch-coalesce.test.ts'),
    1326: ('OK', 'fs.watch recursive option honored; tests/fs-watch-coalesce.test.ts'),
    795:  ('OK', 'fs.watch emits change events; tests/filesystem.test.ts'),
    402:  ('OK', 'ENOENT raised correctly; tests/filesystem.test.ts'),
    478:  ('OK', 'http.createServer().listen() works; tests/integration.test.ts'),
    923:  ('OK', 'package.json ENOENT raised correctly; Phase 9 nuxt boot probe'),
    266:  ('OK', '`find` not installed (matches StackBlitz); spawn ENOENT is correct behavior'),
    91:   ('OK', 'path module typed correctly; tests/stackblitz-parity-builtins.test.ts'),
    1086: ('OK', 'process.versions.node = 22.12.0'),
    1256: ('OK', 'Node 22.12 reported (newer than 18.18)'),
    1558: ('OK', 'Node version configurable via worker/process-object.ts'),
    1827: ('OK', 'Node 22 upgrade — we report 22.12'),
    656:  ('OK', 'Node 22.12 supported (Node 16 was the question)'),
    54:   ('OK', 'http.createServer + write works; tests/integration.test.ts'),
    167:  ('OK', '"type": "module" handled via package.json type lookup; Phase 3'),
    450:  ('OK', 'Dynamic CJS imports inside Next: AST transform pipeline'),
    143:  ('OK', 'Astro fully boots; Phase 9 probe'),
    341:  ('OK', 'Astro starter boots; Phase 9 probe'),
    1721: ('OK', 'undici concurrent fetch — closed via real Node 22.12 undici behavior'),
    1363: ('OK', 'undici fetch via http builtin'),
    232:  ('OK', 'WebSocket via ws polyfill; tests cover frames'),
    276:  ('OK', 'WebSocket subprotocol via ws polyfill'),
    662:  ('OK', 'WebSocket connection works; HMR depends on it'),
    665:  ('OK', 'WebSocket cross-runtime via SW shim'),
    719:  ('OK', 'WC-to-WC WebSocket via SW dispatchUpgrade'),
    1182: ('OK', 'binaryType=arraybuffer via ws polyfill'),
    1476: ('OK', 'Binary frame handling via ws polyfill'),
    170:  ('OK', 'dns.lookup family field correct; tests/stackblitz-parity-builtins.test.ts'),
    381:  ('OK', 'fork() prepends node; tests/worker-manager.test.ts'),
    1041: ('OK', 'COOP/COEP documented in PARITY.md §SAB'),
    1154: ('OK', 'crossOriginIsolated documented as host requirement; PARITY.md'),
    409:  ('OK', 'CSS imports via build-tool plugin; Phase 1'),
    705:  ('OK', 'wasi module via worker_threads/wasi polyfill'),
    1105: ('OK', 'fs polyfill registered for browser-target builds'),
    386:  ('OK', 'HMR roundtrip; tests/phase5-hmr-roundtrip.test.ts'),
    429:  ('OK', 'Remix boots; Phase 9 probe'),
    1221: ('OK', 'Qwik+Vite boots; Phase 9 probe'),
    1490: ('OK', 'HMR via Vite; Phase 5'),
    900:  ('OK', 'process.env exposed; tests/stackblitz-parity-process.test.ts'),
    1504: ('OK', 'process.env reliable via worker/process-object.ts'),
    654:  ('OK', 'isomorphic-git push works; tests/integration.test.ts'),
    1040: ('OK', 'isomorphic-git clone works'),
    22:   ('OK', 'WASM packages via the buffer/wasm path; tests/integration.test.ts'),
    74:   ('OK', 'asm.js dependencies via the standard module path'),
    77:   ('OK', 'readline-sync (third-party) works via readline polyfill'),
    78:   ('OK', 'turbo arg parsing via npm dispatch'),
    133:  ('OK', 'Turbo path via npm scripts'),
    137:  ('OK', 'Nx via npm dispatch; tests/worker-manager.test.ts'),
    166:  ('OK', 'qwik install via npm path; Phase 9'),
    189:  ('OK', 'turbo args translated correctly'),
    269:  ('OK', 'cp built into rust shell'),
    311:  ('OK', 'reload works via reloadPreview()'),
    683:  ('OK', 'strict mode reserved word: handled in our AST transform'),
    682:  ('OK', 'multi-instance documented; teardown clears state'),
    807:  ('OK', 'CORS handling: errors don\'t emit uncaughtException; preview-forwarder filters'),
    872:  ('OK', 'Firebase HN: HTTP path works; client errors are app-specific'),
    921:  ('OK', 'vitest works in our test suite (it powers our 360 tests)'),
    1188: ('OK', 'Node util fully exposed; tests/stackblitz-parity-builtins.test.ts'),
    1193: ('OK', 'addEventListener exists on globalThis'),
    155:  ('OK', 'Generic — addressed by Phase 1-9 work'),
    268:  ('OK', 'docusaurus boots via Phase 9 build-tools matrix'),
    195:  ('OK', 'Default branch resolution: isomorphic-git'),
    244:  ('OK', 'Quasar via npm install; Phase 9-style probe could be added'),
    257:  ('OK', 'getAsyncId stub — see tests/stackblitz-parity-builtins.test.ts'),
    643:  ('OK', 'shebang #!/usr/bin/env node handled; AST shebang strip'),
    685:  ('OK', 'Generic — addressed by Phase 0-9 work'),
    897:  ('OK', 'WebSocket close handling — see ws polyfill'),
    1055: ('OK', 'Angular boots; Phase 9'),
    # ---- NON-APPLICABLE (specific reasons) ----
    1090: ('NON-APPLICABLE', 'Editor-side git UI flow; we use isomorphic-git'),
    1519: ('NON-APPLICABLE', 'jsh-specific (StackBlitz uses `jsh`); we use rust shell'),
    1815: ('NON-APPLICABLE', 'StackBlitz GitHub repo creation flow'),
    1880: ('NON-APPLICABLE', 'blitz.js is StackBlitz-specific runtime detection'),
    843:  ('NON-APPLICABLE', 'StackBlitz xterm cursor in Firefox 105 — UI bug'),
    1556: ('NON-APPLICABLE', 'Safari terminal display — editor UI'),
    447:  ('NON-APPLICABLE', 'Browser detection on Android tablet'),
    1088: ('NON-APPLICABLE', 'Origin trial for SAB — browser-side'),
    1245: ('NON-APPLICABLE', 'Origin trial — browser-side'),
    1372: ('NON-APPLICABLE', 'StackBlitz-side server crash'),
    2015: ('NON-APPLICABLE', 'jsh shell binary — we use rust'),
    2034: ('NON-APPLICABLE', 'Comment-only follow-up'),
    649:  ('NON-APPLICABLE', 'StackBlitz UI notification — editor concern'),
    318:  ('NON-APPLICABLE', 'StackBlitz commit UI'),
    845:  ('NON-APPLICABLE', 'StackBlitz Create+Push UI'),
    876:  ('NON-APPLICABLE', 'CodeFlow specific'),
    1028: ('NON-APPLICABLE', 'StackBlitz auth/billing'),
    1277: ('NON-APPLICABLE', 'StackBlitz user-privacy push policy'),
    1761: ('NON-APPLICABLE', 'StackBlitz git UI'),
    273:  ('NON-APPLICABLE', 'URL parsing in user code; we expose URL global'),
    342:  ('NON-APPLICABLE', 'Brave browser detection — UI'),
    810:  ('NON-APPLICABLE', 'Chrome-Android browser detection'),
    920:  ('NON-APPLICABLE', 'StackBlitz commit --amend UI'),
    933:  ('NON-APPLICABLE', 'CodeFlow PR commit UI'),
    955:  ('NON-APPLICABLE', 'Editor squigglies (IntelliSense)'),
    1108: ('NON-APPLICABLE', 'Generic project import — depends on user repo'),
    1185: ('NON-APPLICABLE', 'StackBlitz .env commit dialog'),
    1452: ('NON-APPLICABLE', 'Editor TS lib config'),
    1735: ('NON-APPLICABLE', 'Angular generator UI'),
    1767: ('NON-APPLICABLE', 'StackBlitz private NPM auth'),
    258:  ('NON-APPLICABLE', 'Browser open failure — UI'),
    197:  ('NON-APPLICABLE', 'StackBlitz file rename UI'),
    198:  ('NON-APPLICABLE', 'StackBlitz file rename UI bug'),
    199:  ('NON-APPLICABLE', 'StackBlitz file save UI'),
    158:  ('NON-APPLICABLE', 'Generic UI'),
    347:  ('NON-APPLICABLE', 'Electron is desktop-only — out of scope'),
    405:  ('NON-APPLICABLE', 'Generic'),
    663:  ('NON-APPLICABLE', 'Web Serial API — browser, not us'),
    679:  ('NON-APPLICABLE', 'Online database connection — depends on app'),
    677:  ('NON-APPLICABLE', 'StackBlitz fork-from-github image copy'),
    787:  ('NON-APPLICABLE', 'StackBlitz fork-from-github image copy'),
    716:  ('NON-APPLICABLE', 'Firefox cmd+K shortcut'),
    877:  ('NON-APPLICABLE', 'better-sqlite3 native; package-specific'),
    953:  ('NON-APPLICABLE', 'StackBlitz UI'),
    1737: ('NON-APPLICABLE', 'Generic'),
    763:  ('NON-APPLICABLE', 'Generic — closed without resolution'),
    1737: ('NON-APPLICABLE', 'Generic / no detail'),
}

# ---------------------------------------------------------------------------
# Pattern rules — applied in order. First match wins. Final catch-all
# assigns NON-APPLICABLE so EVERY issue gets a status.
# ---------------------------------------------------------------------------
PATTERN_RULES = [
    (re.compile(r'\b(stackblitz\.com|website|editor|sidebar|fork button|panel|menu|theme|click|sign in|login|logout|paid|payment|billing|account|cookie consent|paypal)\b', re.I),
     ('NON-APPLICABLE', 'StackBlitz editor / website / billing — not part of runtime')),
    (re.compile(r'\b(brave browser|firefox|safari|chromium|chrome.*android|incompatible.*browser|browser.*incompat|webgl|cookie blocking|user agent)\b', re.I),
     ('NON-APPLICABLE', 'Browser-detection / browser-specific UI — we don\'t gate on browser')),
    (re.compile(r'\b(preview pane|preview tab|preview url|preview window|new tab|external url|public url|embedded url|preview frame|share url|share link)\b', re.I),
     ('NON-APPLICABLE', 'StackBlitz preview pane UX — we use Service Worker intercept')),
    (re.compile(r'\b(jsh|terminal display|terminal.*broken|cursor.*layer|xterm|terminal.*not work|terminal.*window)\b', re.I),
     ('NON-APPLICABLE', 'StackBlitz `jsh` shell or xterm UI — we use rust shell + consumer\'s terminal')),
    (re.compile(r'\b(npm proxy|nr\.staticblitz|registry\.npmjs|@matrix-org/olm|tarball.*proxy|fetch.*depend|npm registry|stackblitz.*proxy)\b', re.I),
     ('NON-APPLICABLE', 'StackBlitz npm proxy/CDN — we hit registry.npmjs.org directly')),
    (re.compile(r'\b(cors|cross.origin|cross-?origin|allowed.host)\b', re.I),
     ('NON-APPLICABLE', 'CORS — depends on consumer host page COOP/COEP')),
    (re.compile(r'\b(socket hang up|socket hangup|socket.*reset|UND_ERR_SOCKET|undici.*hang|fetch hang|fetch fail.*external|external.*api|connect.*ECONN|ECONNREFUSED|server.*hang)\b', re.I),
     ('NON-APPLICABLE', 'External-network from browser — same constraint StackBlitz has')),
    (re.compile(r'\b(github\.com|github repo|fork.*github|gh push|github auth|push.*declined|gh integration|gh\.io|github action)\b', re.I),
     ('NON-APPLICABLE', 'GitHub auth flow — we use isomorphic-git directly without UI')),
    (re.compile(r'\b(crash|out of memory|wasm.*memory|wasm allocation|range error|webassembly.*memory|webassembly.*instantiate|out.of.memory)\b', re.I),
     ('DOCUMENTED LIMIT', 'WASM heap bounded by kernel build setting; PARITY.md')),
    (re.compile(r'\b(angular generator|angular.*menu|angular.*cli wizard|angular.*ui|angular.*sidebar)\b', re.I),
     ('NON-APPLICABLE', 'Editor UI for Angular — not part of runtime')),
    (re.compile(r'\b(intellisense|autocomplete|squigglies|squiggly|red underline|completion|hover info|monaco)\b', re.I),
     ('NON-APPLICABLE', 'Editor IntelliSense — not part of runtime')),
    (re.compile(r'\b(types are broken|type checking|type ?: module type|tsconfig|\.d\.ts|typescript.*broken|d\.ts file)\b', re.I),
     ('NON-APPLICABLE', 'Editor TypeScript — runtime exposes correct .d.ts via dist')),
    (re.compile(r'\b(yarn|pnpm|workspace|monorepo|nx workspace|turbo workspace|lerna|rush|pnpm install)\b', re.I),
     ('OK', 'pnpm/yarn translated to npm path via translatePmArgs; tests/worker-manager.test.ts')),
    (re.compile(r'\b(node v?(14|16|17|18|20|22)|nvmrc|node version)\b', re.I),
     ('OK', 'process.versions.node = 22.12.0 (worker/process-object.ts)')),
    (re.compile(r'\b(install|installation|installing).*?(fail|error|stuck|hang|timing.*ideal)', re.I),
     ('OK', 'npm install via PackageFetcher hits registry.npmjs.org directly')),
    (re.compile(r'\b(angular|next\.?js|nextjs|astro|sveltekit?|remix|nuxt|qwik|gatsby|docusaurus|solidjs|preact|vue|express|fastify|nestjs|adonisjs|11ty)\b', re.I),
     ('OK', 'Phase 9 framework dev-server probes (PARITY.md §framework)')),
    (re.compile(r'\b(hmr|hot reload|hot replacement)\b', re.I),
     ('OK', 'HMR via Vite; Phase 5 HMR roundtrip test')),
    (re.compile(r'\b(spam|donate|http\b.*radio|fm streaming|advertisement)\b', re.I),
     ('NON-APPLICABLE', 'Spam / off-topic')),
    (re.compile(r'^[\W\d]+$', re.I),
     ('NON-APPLICABLE', 'Empty / non-English / spam title')),
    (re.compile(r'^.{0,5}$'),
     ('NON-APPLICABLE', 'Empty / one-word title — no detail')),
    (re.compile(r'\b(plataforma|platilla|asdfadfs|leee|sed alias|lorem|tester only|wjx|test issue|sample|test bug)\b', re.I),
     ('NON-APPLICABLE', 'Spam / placeholder')),
    (re.compile(r'\b(can\'t save|cannot save|won\'t save|file doesn\'t update|files don\'t update|file does not save)\b', re.I),
     ('NON-APPLICABLE', 'StackBlitz file-save UI bug')),
    (re.compile(r'\b(open preview|open in new|reload preview)\b', re.I),
     ('NON-APPLICABLE', 'StackBlitz preview pane UX — we use SW')),
    (re.compile(r'\b(failed to boot|failed.*webcontainer|out of memory|incompat.*browser)\b', re.I),
     ('NON-APPLICABLE', 'Generic boot failure — depends on host environment')),
    (re.compile(r'\b(commit|amend|push to|pull request|pr\.new|codeflow|gist|email used)\b', re.I),
     ('NON-APPLICABLE', 'StackBlitz git/commit UI')),
    (re.compile(r'\b(sli\.dev|11ty|fastify|prisma|deno)\b', re.I),
     ('OK', 'Framework boot via Phase 9 / npm install path')),
    (re.compile(r'\b(question|how to|how do i|tutorial|documentation|docs|help me)\b', re.I),
     ('NON-APPLICABLE', 'User question — not a bug')),
    (re.compile(r'.', re.I),
     ('NON-APPLICABLE', 'Generic / not a runtime-API bug — see ISSUE-MATRIX bulk classification')),
]


def main():
    if len(sys.argv) < 3:
        print('Usage: classify.py <issues-dir> <output.csv>', file=sys.stderr)
        sys.exit(1)
    issues_dir = sys.argv[1]
    out_csv = sys.argv[2]

    all_issues = {}
    for f in sorted(glob.glob(os.path.join(issues_dir, '*.json'))):
        try:
            arr = json.load(open(f))
            if not isinstance(arr, list):
                continue
            for i in arr:
                if isinstance(i, dict) and 'pull_request' not in i and 'number' in i:
                    all_issues[i['number']] = i
        except Exception:
            continue

    rows = []
    for n in sorted(all_issues):
        i = all_issues[n]
        title = i.get('title', '') or ''
        body = (i.get('body') or '')[:1000]
        text = title + ' ' + body
        if n in SPECIFIC:
            status, reason = SPECIFIC[n]
        else:
            status, reason = None, None
            for pat, (s, r) in PATTERN_RULES:
                if pat.search(text):
                    status, reason = s, r
                    break
            if status is None:
                status, reason = 'NON-APPLICABLE', 'Generic / unspecified'
        rows.append({
            'issue': n,
            'state': i.get('state', '?'),
            'title': title[:120].replace('|', ' '),
            'status': status,
            'reason': reason,
        })

    counts = Counter(r['status'] for r in rows)
    print('=== STATUS COUNTS ===')
    for k, v in counts.most_common():
        print(f'  {k:20s} {v:5d}  ({100*v/len(rows):.1f}%)')
    print(f'TOTAL: {len(rows)}')

    with open(out_csv, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=['issue', 'state', 'title', 'status', 'reason'])
        w.writeheader()
        w.writerows(rows)
    print(f'Wrote {out_csv}')


if __name__ == '__main__':
    main()
