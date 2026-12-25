// A viem transport that only speaks through the mixnet. Use it where you would use http():
//
//   import { openTunnel, nymHttp } from 'nymwatch/viem';
//   await openTunnel();
//   const client = createPublicClient({ chain: bsc, transport: nymHttp('https://bsc-dataseed.bnbchain.org') });
//
// Importing this module installs the guard in observe mode; openTunnel() locks it.
// From then on a client built with plain http() by mistake is refused instead of
// leaking. Call openTunnel() before the program makes its first request.
import './guard.mjs';
import { http } from 'viem';
import { openTunnel, mixFetch, closeTunnel, reopenTunnel, getTunnelInfo } from './mix.mjs';

export const nymHttp = (url, config = {}) =>
  http(url, { timeout: 90_000, retryCount: 0, batch: { wait: 0 }, ...config, fetchFn: mixFetch });
export { openTunnel, mixFetch, closeTunnel, reopenTunnel, getTunnelInfo };
