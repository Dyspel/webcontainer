/**
 * One WebContainer per page, whichever way it was booted.
 *
 * The same-realm boot always refused a second instance on a browser page;
 * the sandboxed boot quietly started another iframe. Both now claim this one
 * slot, synchronously, before their first await, so two concurrent boot()
 * calls cannot both get through. Node hosts never claim it: N containers in
 * one process is supported there.
 */
export const ONE_PER_PAGE_MESSAGE =
  'Only one WebContainer instance can be booted per page. ' +
  'Call teardown() on the existing instance first.';

let owner: object | null = null;

/** Throws when another instance (or a boot in progress) holds the page. */
export function claimPageSlot(token: object): void {
  if (owner !== null) throw new Error(ONE_PER_PAGE_MESSAGE);
  owner = token;
}

/** Hand the slot from the boot in progress to the instance it produced. */
export function transferPageSlot(from: object, to: object): void {
  if (owner === from) owner = to;
}

/** Free the slot if `token` holds it (teardown, or a boot that failed). */
export function releasePageSlot(token: object): void {
  if (owner === token) owner = null;
}
