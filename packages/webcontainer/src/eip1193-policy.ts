/**
 * EIP-1193 trust-policy helpers for the MetaMask bridge.
 *
 * The `ServiceWorkerBridge` is a transparent transport — it forwards
 * `eth-request` envelopes from the iframe shim to whatever handler
 * the host registers via `onEthRequest`. This module provides the
 * POLICY that wraps an upstream provider (typically `window.ethereum`)
 * with a method-class allowlist + per-call user-approval modal.
 *
 * Trust model:
 *   - Read-only methods (chainId, accounts, balance, call, etc.)
 *     relay transparently. Returning a fake address for
 *     eth_accounts / eth_requestAccounts by default keeps dapps
 *     functional in "preview mode" without exposing the real wallet.
 *   - Signing methods (eth_sendTransaction, personal_sign,
 *     eth_signTypedData_v4, wallet_*) require the host's approval
 *     callback to resolve to `true` before the call reaches the
 *     upstream provider. A rejected approval throws code 4001
 *     (user-rejected).
 *   - Unknown methods default-deny with code 4200 (unsupported).
 *
 * The host owns the approval UI and the wallet handle. The guest
 * can only ask, never grab.
 */

import type { EthRequest, EthHandler } from './boot.js';

/**
 * EIP-1193 methods that read on-chain state. Safe to relay without
 * per-call approval because they cannot move funds or authorize
 * delegations.
 */
export const SAFE_ETH_METHODS = new Set<string>([
  'eth_chainId',
  'eth_blockNumber',
  'eth_call',
  'eth_estimateGas',
  'eth_feeHistory',
  'eth_gasPrice',
  'eth_getBalance',
  'eth_getBlockByHash',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_getLogs',
  'eth_getStorageAt',
  'eth_getTransactionByHash',
  'eth_getTransactionCount',
  'eth_getTransactionReceipt',
  'eth_maxPriorityFeePerGas',
  'eth_protocolVersion',
  'eth_syncing',
  'eth_subscribe',
  'eth_unsubscribe',
  'net_version',
  'net_listening',
  'net_peerCount',
  'web3_clientVersion',
  'web3_sha3',
]);

/**
 * EIP-1193 methods that can move funds or authorize signed actions.
 * Each call MUST go through the host approval callback.
 */
export const SIGNING_ETH_METHODS = new Set<string>([
  'eth_sendTransaction',
  'eth_sendRawTransaction',
  'eth_signTransaction',
  'eth_sign',
  'personal_sign',
  'eth_signTypedData',
  'eth_signTypedData_v1',
  'eth_signTypedData_v3',
  'eth_signTypedData_v4',
  'wallet_addEthereumChain',
  'wallet_switchEthereumChain',
  'wallet_requestPermissions',
  'wallet_revokePermissions',
  'wallet_watchAsset',
  'wallet_registerOnboarding',
]);

/**
 * Methods that return account info. Treated specially because
 * dapps key on them for "is the user connected." By default the
 * policy returns a fixed preview address rather than the real
 * wallet — the host can opt-in to exposing the real account via
 * the `exposeRealAccount` flag.
 */
export const ACCOUNT_METHODS = new Set<string>([
  'eth_accounts',
  'eth_requestAccounts',
]);

/**
 * Minimal EIP-1193 provider shape. `window.ethereum` satisfies this
 * out of the box. Any other source (WalletConnect, headless test
 * provider) can be wrapped to fit.
 */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

/**
 * Approval prompt callback. Host displays a modal/toast and resolves
 * `true` to permit the call, `false` to reject with code 4001.
 *
 * The host should show the originating container's identifier, the
 * full method name, and the params (especially `to`, `value`, `data`
 * for transactions; `domain`+`types`+`message` for typed-data signs).
 */
export type ApprovalPrompt = (req: EthRequest) => Promise<boolean>;

export interface SafeEthHandlerOptions {
  /** Upstream provider (usually `window.ethereum`). */
  provider: Eip1193Provider;
  /**
   * Modal callback for SIGNING methods. The user must approve each
   * call. Default = always reject (code 4001) — fail-closed.
   */
  approve?: ApprovalPrompt;
  /**
   * If true, ACCOUNT_METHODS relay to the upstream provider — the
   * dapp sees the real wallet address.
   * If false (default), ACCOUNT_METHODS return the value of
   * `previewAccount` — preview mode, no real-address leak.
   */
  exposeRealAccount?: boolean;
  /**
   * Address used when `exposeRealAccount === false`. Defaults to
   * the all-zero address.
   */
  previewAccount?: string;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * Build an `EthHandler` that implements the trust policy. Pass the
 * return value directly to `bridge.onEthRequest(...)`.
 *
 * Example:
 *   container.connectEthereumProvider({
 *     provider: window.ethereum,
 *     approve: (req) => showSigningModal(req),
 *     exposeRealAccount: true,
 *   });
 */
export function createSafeEthHandler(opts: SafeEthHandlerOptions): EthHandler {
  const provider = opts.provider;
  const approve = opts.approve ?? (async () => false);
  const exposeReal = opts.exposeRealAccount === true;
  const previewAccount = opts.previewAccount ?? ZERO_ADDRESS;

  return async (req: EthRequest): Promise<unknown> => {
    const { method, params } = req;

    if (ACCOUNT_METHODS.has(method)) {
      if (exposeReal) return provider.request({ method, params });
      // Preview mode: dapps that check `accounts.length > 0` see a
      // connected state with a fake address.
      return [previewAccount];
    }

    if (SAFE_ETH_METHODS.has(method)) {
      return provider.request({ method, params });
    }

    if (SIGNING_ETH_METHODS.has(method)) {
      const ok = await approve(req).catch(() => false);
      if (!ok) {
        throw { code: 4001, message: 'User rejected the request' };
      }
      return provider.request({ method, params });
    }

    // Default-deny: unknown method.
    throw {
      code: 4200,
      message: 'Method not supported by WebContainer EIP-1193 bridge: ' + method,
    };
  };
}
