// Puts a whole Node.js program behind the mixnet without changing its code:
//
//   node --import nymwatch/register your-agent.mjs
//
// Before the program's first line runs, the guard is installed, the tunnel is open,
// and the global fetch() is the mixnet one. Code that uses fetch (viem's default
// transport, most SDKs, most agents) now goes through the mixnet. Everything else
// that tries to open a connection is refused. On exit a routing report for that
// program is written to the folder it was started in (or to NYMWATCH_REPORT).
import './guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { getLedger, getCounts, clearnetFetch } from './guard.mjs';
import { openTunnel, mixFetch, getMixLedger, getRecoveries, getTunnelInfo, inSdkContext, roleOfDirectHost } from './mix.mjs';
import { installHttpBridge } from './bridge.mjs';
import { installUndiciBridge } from './dispatcher.mjs';

const quiet = process.env.NYMWATCH_QUIET === '1';
const reportPath = path.resolve(process.env.NYMWATCH_REPORT ?? 'nymwatch-report.json');
const say = (m) => { if (!quiet) process.stderr.write(`[nymwatch] ${m}\n`); };

const bridged = process.env.NYMWATCH_BRIDGE !== '0';

say('opening the Nym tunnel...');
const info = await openTunnel();
say(`tunnel ready in ${info.setupMs} ms; fetch() now goes through the mixnet, ${bridged ? 'http.request(), https.request() and undici too, ' : ''}everything else is refused`);
// The Nym SDK itself uses the global fetch to read the network topology, also when it
// reopens the tunnel. Its calls keep the guarded direct fetch (only the Nym API is
// allowed there); everyone else gets the mixnet. data: and blob: never leave the process.
const local = (input) => /^(data|blob):/i.test(typeof input === 'string' ? input : input?.url ?? String(input));
globalThis.fetch = (input, init) => (inSdkContext() || local(input) ? clearnetFetch(input, init) : mixFetch(input, init));
// Libraries that call http.request() or https.request() instead of fetch (ethers, axios,
// node-fetch and what is built on them) are carried through the same tunnel. The SDK's
// own calls are left alone. NYMWATCH_BRIDGE=0 turns this off: those calls are then refused.
if (bridged) installHttpBridge({ carry: mixFetch, passthrough: inSdkContext });
// The undici package (request(), stream(), its own fetch()) asks one shared dispatcher
// where to send a request. That dispatcher now answers from the tunnel as well.
if (bridged) installUndiciBridge({ carry: mixFetch, passthrough: inSdkContext });
process.env.NYMWATCH_ACTIVE = '1';

export function summarize() {
  const sockets = getLedger().filter((r) => r.phase !== 'boot');
  const tunnel = getTunnelInfo();
  const mix = getMixLedger();
  const byDest = {};
  for (const r of mix) {
    byDest[r.host] ??= { host: r.host, requests: 0, failed: 0, rpcMethods: new Set(), via: new Set(), requestsByVia: {} };
    byDest[r.host].requests++;
    if (r.error) byDest[r.host].failed++;
    r.rpc.forEach((m) => byDest[r.host].rpcMethods.add(m));
    byDest[r.host].via.add(r.via ?? 'fetch');
    byDest[r.host].requestsByVia[r.via ?? 'fetch'] = (byDest[r.host].requestsByVia[r.via ?? 'fetch'] ?? 0) + 1;
  }
  const direct = {};
  for (const r of sockets.filter((x) => !x.blocked)) {
    const role = roleOfDirectHost(r.host);
    const key = `${r.host}|${r.kind}`;
    direct[key] ??= { host: r.host, kind: r.kind, role, count: 0 };
    direct[key].count++;
  }
  const refused = {};
  for (const r of sockets.filter((x) => x.blocked)) {
    const key = `${r.kind}|${r.host ?? r.command}`;
    refused[key] ??= { kind: r.kind, target: r.host ? `${r.host}${r.port ? `:${r.port}` : ''}` : r.command, count: 0 };
    refused[key].count++;
  }
  const directList = Object.values(direct);
  return {
    tool: 'nymwatch/register', generatedAt: new Date().toISOString(), program: path.basename(process.argv[1] ?? ''), // the name only: arguments may hold secrets
    tunnel: { setupMs: tunnel.setupMs, entryGatewayHosts: tunnel.entryGatewayHosts, generation: tunnel.generation },
    throughMixnet: Object.values(byDest).map((d) => ({ ...d, rpcMethods: [...d.rpcMethods].sort(), via: [...d.via].sort() })),
    httpBridge: bridged,
    directConnections: directList,
    refused: Object.values(refused),
    recoveries: getRecoveries(),
    counts: getCounts(),
    verdict: { everyDirectConnectionIsNym: directList.every((d) => d.role === 'nym-api' || d.role === 'entry-gateway'), refusedAttempts: getCounts().refused },
  };
}

// Lets the program itself, or a test, ask what has happened so far.
globalThis.nymwatch = Object.freeze({ summarize });

process.on('exit', () => {
  try {
    const s = summarize();
    fs.writeFileSync(reportPath, JSON.stringify(s, null, 2));
    const n = s.throughMixnet.reduce((a, d) => a + d.requests, 0);
    say(`${n} request(s) through the mixnet to ${s.throughMixnet.length} host(s); ${s.verdict.refusedAttempts} direct attempt(s) refused; direct connections only to Nym: ${s.verdict.everyDirectConnectionIsNym ? 'yes' : 'NO'}`);
    say(`report: ${reportPath}`);
  } catch (e) { say(`could not write the report: ${e.message}`); }
});
