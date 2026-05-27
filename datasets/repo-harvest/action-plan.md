# Gap Analysis Action Plan — 2026-05-27

Total repos analyzed: 72274

## Per-framework breakdown

| Framework | Total | Analyzed | Failed | Skipped | Native deps | Avg deps |
|-----------|-------|----------|--------|---------|-------------|----------|
| react | 38336 | 32787 | 0 | 5549 | 2585 | 23 |
| nextjs | 18627 | 17018 | 0 | 1609 | 2723 | 23 |
| vue | 10246 | 8492 | 0 | 1754 | 386 | 18 |
| nuxt | 4933 | 4333 | 0 | 600 | 355 | 15 |
| svelte | 66 | 56 | 0 | 10 | 3 | 16 |
| sveltekit | 27 | 26 | 0 | 1 | 0 | 21 |
| vite | 20 | 18 | 0 | 2 | 4 | 21 |
| astro | 11 | 10 | 0 | 1 | 4 | 16 |
| qwik | 6 | 2 | 0 | 4 | 0 | 5 |
| remix | 2 | 2 | 0 | 0 | 0 | 27 |

## Skip reasons

- **fetch-404**: 9500
- **fetch-error: fetch failed**: 3
- **fetch-error: Expected property name or '}' in JSON at position 2 (line 2 column 1)**: 2
- **fetch-error: Unexpected end of JSON input**: 2
- **fetch-error: Expected double-quoted property name in JSON at position 379 (line 16 column 1)**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 900 (line 29 column 5)**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 95 (line 5 column 3)**: 1
- **fetch-error: Unexpected token '/', "/*{
  "nam"... is not valid JSON**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 1627 (line 52 column 5)**: 1
- **fetch-error: Unexpected token 'v', "version ht"... is not valid JSON**: 1
- **fetch-error: Expected double-quoted property name in JSON at position 2008 (line 74 column 3)**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 500 (line 25 column 1)**: 1
- **fetch-error: Expected double-quoted property name in JSON at position 353 (line 12 column 1)**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 1970 (line 66 column 3)**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 647 (line 27 column 1)**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 180 (line 7 column 3)**: 1
- **fetch-error: Expected double-quoted property name in JSON at position 851 (line 37 column 3)**: 1
- **fetch-error: Expected double-quoted property name in JSON at position 267 (line 12 column 35)**: 1
- **fetch-error: Expected double-quoted property name in JSON at position 324 (line 14 column 3)**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 1226 (line 46 column 5)**: 1
- **fetch-error: Expected double-quoted property name in JSON at position 1676 (line 55 column 3)**: 1
- **fetch-error: Unexpected token '*', "*/جدید*/
{"... is not valid JSON**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 296 (line 15 column 5)**: 1
- **fetch-error: Unexpected non-whitespace character after JSON at position 284 (line 15 column 1)**: 1
- **fetch-error: Expected ':' after property name in JSON at position 376 (line 14 column 19)**: 1
- **fetch-error: Expected ',' or '}' after property value in JSON at position 443 (line 21 column 27)**: 1
- **fetch-error: Unexpected token '/', "/**
 * ═══"... is not valid JSON**: 1

## Repos with native dependencies

6060 repos use native deps (sharp, canvas, etc.) that require WASM alternatives.

## Iterative gap-closing process

1. Run `test-install.mjs` to test all repos
2. Run `analyze-gaps.mjs` to categorize failures
3. Fix the highest-impact failure category in the kernel
4. Re-run `test-install.mjs --retry-failed` to verify the fix
5. Repeat until pass rate target is met
