/**
 * `auth` module — mirrors the `AuthAPI` shape exported by
 * `@webcontainer/api`.
 *
 * StackBlitz's auth is OAuth 2.0 + PKCE against their editor origin
 * (default `https://stackblitz.com`). Self-hosted runtimes don't
 * have a peer to authenticate against, so this implementation is a
 * deliberate stub: every method is callable with the documented
 * signature, but `init()` reports "no auth configured" rather than
 * pretending to authorize, and `loggedIn()` resolves immediately so
 * downstream `await auth.loggedIn()` calls don't deadlock.
 *
 * Consumers that genuinely need OAuth (private npm packages from a
 * paid account, etc.) should keep using the real @webcontainer/api;
 * everyone else gets a typed surface that compiles.
 */

import type { AuthAPI, AuthInitOptions, AuthFailedError, Unsubscribe } from './types.js';

const loggedOutListeners = new Set<() => void>();
const authFailedListeners = new Set<(reason: { error: string; description: string }) => void>();

// Single overloaded `on` matching upstream AuthAPI.on. The
// implementation signature is permissive so the typed overloads
// drive the public surface.
type AuthOn = AuthAPI['on'];
const authOn: AuthOn = ((event: string, listener: (arg?: unknown) => void): Unsubscribe => {
  if (event === 'logged-out') {
    const wrapped = listener as () => void;
    loggedOutListeners.add(wrapped);
    return () => loggedOutListeners.delete(wrapped);
  }
  const wrapped = listener as (reason: { error: string; description: string }) => void;
  authFailedListeners.add(wrapped);
  return () => authFailedListeners.delete(wrapped);
}) as AuthOn;

export const auth: AuthAPI = {
  init(_options: AuthInitOptions): { status: 'need-auth' | 'authorized' } | AuthFailedError {
    // Self-hosted: no editor to redirect to. Report "need-auth" so
    // callers' `if (status === 'authorized')` branches don't proceed
    // assuming credentials are set.
    return { status: 'need-auth' };
  },

  startAuthFlow(_options?: { popup?: boolean }): void {
    // No-op in self-hosted mode. Callers that depend on this should
    // route to their own OAuth flow.
  },

  loggedIn(): Promise<void> {
    // Upstream contract: this promise NEVER rejects — it resolves once
    // the user is authorized. Self-hosted mode has no remote editor and
    // no OAuth peer, so there is nothing to authenticate against and
    // nothing to wait for: resolve immediately (as this module's header
    // documents) so callers that `await auth.loggedIn()` proceed instead
    // of deadlocking forever. Consumers that genuinely need OAuth (e.g.
    // private-registry credentials) must use the upstream
    // @webcontainer/api against a real StackBlitz origin.
    return Promise.resolve();
  },

  async logout(_options?: { ignoreRevokeError?: boolean }): Promise<void> {
    for (const fn of loggedOutListeners) {
      try { fn(); } catch { /* listener errors don't abort logout */ }
    }
  },

  on: authOn,
};

/**
 * No-op stub that matches @webcontainer/api's `configureAPIKey`. The
 * upstream API key is a StackBlitz-issued credential for tracking
 * usage; self-hosted deployments don't need it but consumers may
 * call this on boot regardless.
 */
export function configureAPIKey(_key: string): void {
  // intentional no-op
}
