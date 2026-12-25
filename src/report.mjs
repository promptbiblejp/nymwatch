#!/usr/bin/env node
// Builds the routing report from measurements taken in this run. Nothing in the
// report is typed by hand: flows, destinations, refusals and timings all come
// from the guard's socket ledger and the mixnet ledger.
import './guard.mjs';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setPhase, setPolicy, getLedger, cutConnections } from './guard.mjs';
import { openTunnel, mixFetch, closeTunnel, getMixLedger, getRecoveries, getTunnelInfo, roleOfDirectHost, MAX_GENERATIONS } from './mix.mjs';
import { runProbes } from './probes.mjs';
import { makeClients, FLOWS } from './wallet.mjs';
import { NETWORKS } from './chains.mjs';
import { renderMarkdown } from './render.mjs';

try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
const RUNS = Number(process.env.NYMWATCH_RUNS ?? 5);
const ADDRESS = process.argv[2] ?? '0x8894E0a0c962CB723c1976a4421c95949bE2D4E3';
const ECHO = 'https://api.ipify.org?format=json';
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
const watchdog = setTimeout(() => { console.error('timed out after 1500 s'); process.exit(2); }, 1_500_000);
const memGuard = setInterval(() => {
  if (process.memoryUsage().rss > 1.5 * 1024 ** 3) { console.error('memory limit reached, stopping'); process.exit(3); }
}, 2000);

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? { median: s[Math.floor(s.length / 2)], min: s[0], max: s[s.length - 1], runs: s.length } : null;
};
const time = async (fn) => { const t = performance.now(); await fn(); return Math.round(performance.now() - t); };
const step = (m) => console.log(`[report] ${m}`);

// ---- A. Baseline without the mixnet (the only part of this tool that uses the clearnet).
setPolicy('observe');
setPhase('baseline-clearnet');
step('baseline without the mixnet');
const directIp = (await (await fetch(ECHO)).json()).ip;
// The baseline must never send a funded transaction from this machine's own IP.
const fundedKey = process.env.NYMWATCH_TESTNET_KEY; delete process.env.NYMWATCH_TESTNET_KEY;
const direct = makeClients(globalThis.fetch);
const directMs = {};
for (const f of FLOWS) {
  directMs[f.id] = [];
  for (let i = 0; i < RUNS; i++) directMs[f.id].push(await time(() => f.run(direct, ADDRESS)));
}

if (fundedKey) process.env.NYMWATCH_TESTNET_KEY = fundedKey;

// ---- B. Open the tunnel. From here on the process is locked.
step('opening the Nym tunnel');
const tunnel = await openTunnel();

// ---- C. The same flows through the mixnet.
step('flows through the mixnet');
const mixIp = (await (await mixFetch(ECHO)).json()).ip;
const mixed = makeClients(mixFetch);
const firstMs = {}; const mixMs = {}; const sample = {}; const failures = {};
for (const f of FLOWS) {
  try {
    const t = performance.now();
    sample[f.id] = await f.run(mixed, ADDRESS);
    firstMs[f.id] = Math.round(performance.now() - t);
  } catch (e) { failures[f.id] = String(e?.shortMessage ?? e?.message ?? e).slice(0, 160); }
}
for (const f of FLOWS) {
  mixMs[f.id] = [];
  if (failures[f.id]) continue;
  for (let i = 0; i < RUNS; i++) {
    try { mixMs[f.id].push(await time(() => f.run(mixed, ADDRESS))); } catch (e) { failures[f.id] = String(e?.shortMessage ?? e?.message ?? e).slice(0, 160); break; }
  }
}

// ---- D. Bypass probes: deliberate attempts to leave without the mixnet.
step('bypass probes');
setPhase('bypass-probe');
const rpc = NETWORKS.bsc.rpc;
const probes = await runProbes({ rpc, echo: ECHO, chain: NETWORKS.bsc.chain });

// ---- D2. Rehearse a lost tunnel: drop the connection to the entry gateway on purpose.
step('cutting the tunnel on purpose');
setPhase('tunnel-cut');
const ping = (opts) => mixFetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}', ...opts }).then((r) => r.json());
const cutAt = Date.now();
const socketsCut = cutConnections();
const during = [];
for (let i = 0; i < 2; i++) {
  const t = performance.now();
  try { await ping({ recover: false, timeoutMs: 8000 }); during.push({ answered: true, ms: Math.round(performance.now() - t) }); }
  catch (e) { during.push({ answered: false, ms: Math.round(performance.now() - t), error: String(e?.message ?? e).slice(0, 80) }); }
}
const cutEvents = getLedger().filter((r) => r.phase === 'tunnel-cut');
let healed = null;
const tHeal = performance.now();
try { const j = await ping({ timeoutMs: 10_000 }); healed = { ok: true, ms: Math.round(performance.now() - tHeal), block: Number(j.result) }; }
catch (e) { healed = { ok: false, ms: Math.round(performance.now() - tHeal), error: String(e?.message ?? e).slice(0, 80) }; }
const tunnelLoss = {
  socketsCut, requestsDuringOutage: during, socketEventsDuringOutage: cutEvents.length,
  healed, recoveries: getRecoveries().filter((r) => r.at >= cutAt), outageToFirstAnswerMs: Date.now() - cutAt,
};
setPhase('app');

// ---- E. Read the ledgers.
const ledger = getLedger();
const locked = ledger.filter((r) => r.phase !== 'baseline-clearnet' && r.phase !== 'boot');
const appHosts = new Set([...Object.values(NETWORKS).map((n) => new URL(n.rpc).hostname), new URL(ECHO).hostname]);
const leaks = locked.filter((r) => !r.blocked && appHosts.has(r.host));
const gatewayHosts = getTunnelInfo().entryGatewayHosts;
const exceptions = {};
for (const r of locked.filter((x) => !x.blocked)) {
  const role = roleOfDirectHost(r.host);
  const key = `${r.host}|${r.kind}`;
  exceptions[key] ??= { host: r.host, kind: r.kind, port: r.port, role, count: 0 };
  exceptions[key].count++;
}
const mixLedger = getMixLedger();
const flowsByDest = {};
for (const r of mixLedger) {
  flowsByDest[r.host] ??= { host: r.host, requests: 0, rpcMethods: new Set() };
  flowsByDest[r.host].requests++;
  r.rpc.forEach((m) => flowsByDest[r.host].rpcMethods.add(m));
}

const showIp = process.env.NYMWATCH_SHOW_IP === '1';
const report = {
  tool: 'nymwatch', generatedAt: new Date().toISOString(), node: process.version, platform: process.platform,
  address: ADDRESS, runsPerFlow: RUNS,
  tunnel: { ...tunnel, entryGatewayHosts: gatewayHosts },
  connectionsClosedAtLock: tunnel.connectionsClosedAtLock,
  sourceIp: { withoutMixnet: showIp ? directIp : 'redacted (the machine that ran this report)', withMixnet: mixIp, differs: directIp !== mixIp, echoService: new URL(ECHO).hostname },
  flows: FLOWS.map((f) => ({ id: f.id, title: f.title, network: NETWORKS[f.network].label, destination: new URL(NETWORKS[f.network].rpc).hostname, route: 'mixnet', failure: failures[f.id] ?? null, sample: sample[f.id] ?? null })),
  mixnetDestinations: Object.values(flowsByDest).map((d) => ({ ...d, rpcMethods: [...d.rpcMethods].sort() })),
  clearnetExceptions: Object.values(exceptions),
  leaks: leaks.map((r) => ({ kind: r.kind, host: r.host, phase: r.phase })),
  bypassProbes: probes,
  tunnelLoss,
  appHostLookups: locked.filter((r) => r.kind === 'dns' && !r.blocked && appHosts.has(r.host)).length,
  maxReopenings: MAX_GENERATIONS - 1,
  leaksDuringOutage: cutEvents.filter((r) => !r.blocked && appHosts.has(r.host)).length,
  latency: FLOWS.map((f) => ({ id: f.id, title: f.title, direct: stats(directMs[f.id]), mixnetFirstCallMs: firstMs[f.id] ?? null, mixnet: stats(mixMs[f.id]) })),
  totals: { mixnetRequests: mixLedger.length, socketEventsWhileLocked: locked.length, refusals: locked.filter((r) => r.blocked).length },
};
report.verdict = {
  noAppDestinationReachedDirectly: leaks.length === 0,
  noUnexpectedClearnetHost: report.clearnetExceptions.every((e) => e.role === 'nym-api' || e.role === 'entry-gateway'),
  allProbesRefused: probes.every((p) => p.outcome === 'refused' && p.refusalsRecorded > 0),
  failedClosedWhenTunnelWasCut: during.every((d) => !d.answered) && cutEvents.every((r) => r.blocked || !appHosts.has(r.host)),
  tunnelReopenedByItself: healed.ok,
  sourceIpDiffers: report.sourceIp.differs,
  allFlowsWorked: Object.keys(failures).length === 0,
};

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'routing-report.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(OUT, 'routing-report.md'), renderMarkdown(report));
step(`verdict: ${JSON.stringify(report.verdict)}`);
step(`written to ${OUT}`);
clearTimeout(watchdog); clearInterval(memGuard);
await closeTunnel();
process.exit(Object.values(report.verdict).every(Boolean) ? 0 : 1);
