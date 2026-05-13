/**
 * Trailing-slash handling in path.basename / path.dirname was silently
 * broken: real Node strips trailing slashes before computing basename
 * and dirname, but our impl literally split on `/` and got back an empty
 * string. That bit any library iterating directory entries — chokidar
 * appends '/' to directory paths in some code paths; fast-glob and
 * readdirp do too. The bugs surface as "module not found" or "file
 * is undefined" deep inside the resolver.
 *
 *   basename('foo/')       Real Node: 'foo'   Ours: ''
 *   basename('a/b/')       Real Node: 'b'     Ours: ''
 *   dirname('foo/')        Real Node: '.'     Ours: 'foo'
 *   dirname('/foo/bar/')   Real Node: '/foo'  Ours: '/foo/bar'
 */
import { describe, it, expect } from 'vitest';
import { basename, dirname } from '../worker/builtins/path.js';

describe('path.basename trailing slash', () => {
  it("basename('foo/') == 'foo'", () => {
    expect(basename('foo/')).toBe('foo');
  });
  it("basename('/a/b/') == 'b'", () => {
    expect(basename('/a/b/')).toBe('b');
  });
  it("basename('a/b/c/') == 'c'", () => {
    expect(basename('a/b/c/')).toBe('c');
  });
  it("basename('a/b/c/', '.c') == 'c' (ext only strips if it matches)", () => {
    // After stripping trailing slash → 'c'. No extension match.
    expect(basename('a/b/c/', '.c')).toBe('c');
  });
});

describe('path.dirname trailing slash', () => {
  it("dirname('foo/') == '.'", () => {
    expect(dirname('foo/')).toBe('.');
  });
  it("dirname('/foo/') == '/'", () => {
    expect(dirname('/foo/')).toBe('/');
  });
  it("dirname('/foo/bar/') == '/foo'", () => {
    expect(dirname('/foo/bar/')).toBe('/foo');
  });
  it("dirname('a/b/c/') == 'a/b'", () => {
    expect(dirname('a/b/c/')).toBe('a/b');
  });
});
