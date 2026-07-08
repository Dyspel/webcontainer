/**
 * Regression lock for the `auth` self-hosted stub contract.
 *
 * `auth.loggedIn()` previously returned a never-settling promise while
 * its own module docstring claimed it "resolves immediately so
 * downstream `await auth.loggedIn()` calls don't deadlock". That
 * contradiction meant any consumer that awaited it hung forever. The
 * self-hosted contract is now: there is no OAuth peer, nothing to wait
 * for, so it resolves promptly. This test fails if it ever regresses to
 * hanging.
 */
import { describe, it, expect } from 'vitest';
import { auth, configureAPIKey } from '../src/auth.js';

describe('auth self-hosted stub contract', () => {
  it('loggedIn() resolves promptly (does not hang forever)', async () => {
    const outcome = await Promise.race([
      auth.loggedIn().then(() => 'resolved' as const),
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 1000)),
    ]);
    expect(outcome).toBe('resolved');
  });

  it('init() reports need-auth (does not falsely claim authorized)', () => {
    expect(auth.init({ clientId: 'wc-test', scope: 'public' })).toEqual({ status: 'need-auth' });
  });

  it('logout() resolves and fires logged-out listeners', async () => {
    let fired = false;
    const off = auth.on('logged-out', () => { fired = true; });
    await auth.logout();
    expect(fired).toBe(true);
    off();
  });

  it('configureAPIKey() is a callable no-op', () => {
    expect(() => configureAPIKey('sk-test')).not.toThrow();
  });
});
