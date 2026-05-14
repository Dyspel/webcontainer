import { describe, it, expect } from 'vitest';
import { splitCompoundCommand, tokenizeCommand, needsShellParsing } from '../src/shell-parser.js';

describe('splitCompoundCommand', () => {
  it('splits on && outside quotes', () => {
    expect(splitCompoundCommand('a && b && c')).toEqual(['a', 'b', 'c']);
  });

  it('splits on ; outside quotes', () => {
    expect(splitCompoundCommand('a; b; c')).toEqual(['a', 'b', 'c']);
  });

  it('preserves && / ; inside single quotes', () => {
    expect(splitCompoundCommand("echo 'a && b' && echo c")).toEqual(["echo 'a && b'", 'echo c']);
  });

  it('preserves && / ; inside double quotes', () => {
    expect(splitCompoundCommand('echo "a; b" ; echo c')).toEqual(['echo "a; b"', 'echo c']);
  });

  it('drops empty parts', () => {
    expect(splitCompoundCommand('a && && b')).toEqual(['a', 'b']);
  });
});

describe('tokenizeCommand', () => {
  it('splits on whitespace', () => {
    expect(tokenizeCommand('a b c')).toEqual(['a', 'b', 'c']);
  });

  it('treats single-quoted text as one token', () => {
    expect(tokenizeCommand("echo 'hello world'")).toEqual(['echo', 'hello world']);
  });

  it('treats double-quoted text as one token', () => {
    expect(tokenizeCommand('echo "hi there"')).toEqual(['echo', 'hi there']);
  });

  it('honors backslash escapes outside single quotes', () => {
    expect(tokenizeCommand('echo a\\ b')).toEqual(['echo', 'a b']);
  });

  it('does not interpret backslash inside single quotes', () => {
    expect(tokenizeCommand("echo 'a\\ b'")).toEqual(['echo', 'a\\ b']);
  });

  it('handles tabs as whitespace', () => {
    expect(tokenizeCommand('a\tb\tc')).toEqual(['a', 'b', 'c']);
  });
});

describe('needsShellParsing', () => {
  it('returns false for plain commands', () => {
    expect(needsShellParsing('npm run dev')).toBe(false);
    expect(needsShellParsing('node script.js arg')).toBe(false);
  });

  it('returns true for pipes / redirects / compounds', () => {
    expect(needsShellParsing('a | b')).toBe(true);
    expect(needsShellParsing('a > b')).toBe(true);
    expect(needsShellParsing('a < b')).toBe(true);
    expect(needsShellParsing('a; b')).toBe(true);
    expect(needsShellParsing('a && b')).toBe(true);
    expect(needsShellParsing('a `b`')).toBe(true);
    expect(needsShellParsing('a (b)')).toBe(true);
  });

  it('returns true for command substitution $(...) and ${...}', () => {
    expect(needsShellParsing('echo $(date)')).toBe(true);
    expect(needsShellParsing('echo ${HOME}')).toBe(true);
  });

  it('ignores metacharacters inside quotes', () => {
    expect(needsShellParsing("echo 'a | b'")).toBe(false);
    expect(needsShellParsing('echo "a > b"')).toBe(false);
    expect(needsShellParsing("echo 'a; b'")).toBe(false);
  });
});
