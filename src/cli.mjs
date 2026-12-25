#!/usr/bin/env node
// nymwatch <address>  - a watch-only BNB Chain wallet. Nothing leaves this process
// except through the Nym mixnet; the guard refuses everything else.
import './guard.mjs';
import os from 'node:os';
import { isAddress } from 'viem';
import { openTunnel, mixFetch, closeTunnel, getSocketLedger, getMixLedger } from './mix.mjs';
import { makeClients, FLOWS } from './wallet.mjs';

try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
const address = process.argv[2];
if (!address || !isAddress(address)) {
  console.error('usage: node src/cli.mjs <0x address>');
  process.exit(1);
}
const watchdog = setTimeout(() => { console.error('timed out after 180 s'); process.exit(2); }, 180_000);

console.log('opening the Nym tunnel...');
const info = await openTunnel();
console.log(`tunnel ready in ${info.setupMs} ms, entry gateway ${info.entryGatewayHosts.join(', ')}`);
const clients = makeClients(mixFetch);
for (const flow of FLOWS) {
  const t0 = performance.now();
  try {
    const out = await flow.run(clients, address);
    console.log(`\n${flow.title}  [${Math.round(performance.now() - t0)} ms, mixnet]`);
    console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    console.log(`\n${flow.title}: failed - ${String(e?.shortMessage ?? e?.message ?? e).slice(0, 160)}`);
  }
}
const sockets = getSocketLedger().filter((r) => r.kind === 'tcp' && !r.blocked);
const hosts = [...new Set(sockets.map((r) => `${r.host}:${r.port}`))];
console.log(`\nrequests sent through the mixnet: ${getMixLedger().length}`);
console.log(`direct connections opened by this process: ${hosts.join(', ')}`);
clearTimeout(watchdog);
await closeTunnel();
process.exit(0);
