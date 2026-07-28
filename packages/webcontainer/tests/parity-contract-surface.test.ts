/**
 * Parity contract — public surface + utils/connect helpers (P0).
 * Closes the "presence/values unverified" rows of docs/PARITY-CONTRACT.md for
 * the utils + connect subpaths and the PreviewMessageType enum. Default suite.
 */
import { describe, it, expect } from 'vitest';
import { WebContainer, auth, configureAPIKey } from '../src/index.js';
import { reloadPreview, isPreviewMessage, PreviewMessageType } from '../src/utils.js';
import { setupConnect } from '../src/connect.js';

describe('parity contract: public surface presence', () => {
  it('exports the core @webcontainer/api symbols', () => {
    expect(typeof WebContainer).toBe('function');
    expect(typeof WebContainer.boot).toBe('function');
    expect(typeof auth).toBe('object');
    expect(typeof auth.init).toBe('function');
    expect(typeof auth.loggedIn).toBe('function');
    expect(typeof configureAPIKey).toBe('function');
  });

  it('exports the utils + connect subpath helpers as functions', () => {
    expect(typeof reloadPreview).toBe('function');   // takes an iframe (DOM) — presence only here
    expect(typeof isPreviewMessage).toBe('function');
    expect(typeof setupConnect).toBe('function');
  });
});

describe('parity contract: PreviewMessageType values match upstream', () => {
  it('enum members equal the upstream string literals', () => {
    expect(PreviewMessageType.UncaughtException).toBe('PREVIEW_UNCAUGHT_EXCEPTION');
    expect(PreviewMessageType.UnhandledRejection).toBe('PREVIEW_UNHANDLED_REJECTION');
    expect(PreviewMessageType.ConsoleError).toBe('PREVIEW_CONSOLE_ERROR');
  });
});

describe('parity contract: isPreviewMessage type guard', () => {
  it('accepts a well-formed preview message and rejects non-messages', () => {
    const msg = {
      type: PreviewMessageType.ConsoleError,
      previewId: 'p', port: 3000, pathname: '/', search: '', hash: '',
      args: ['boom'], stack: '',
    };
    expect(isPreviewMessage(msg)).toBe(true);
    expect(isPreviewMessage(null)).toBe(false);
    expect(isPreviewMessage({})).toBe(false);
    expect(isPreviewMessage({ type: 'SOMETHING_ELSE' })).toBe(false);
    expect(isPreviewMessage('str')).toBe(false);
  });
});
