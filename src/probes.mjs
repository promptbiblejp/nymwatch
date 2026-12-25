// Deliberate attempts to leave the process without the mixnet, the way a bug, a
// careless dependency or a hostile package would. Each one is judged twice: by the
// error the caller gets, and by the refusal the guard wrote to its ledger.
// Named imports are used on purpose: they are the form that slips past a guard
// which only patches the module object.
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import dgram from 'node:dgram';
import dns, { lookup as namedLookup, resolve4 as namedResolve4 } from 'node:dns';
import { spawn, spawnSync, execSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { createPublicClient, http as viemHttp } from 'viem';
import { BLOCK_CODE, getCounts } from './guard.mjs';

const cb = (fn) => new Promise((res, rej) => fn((e, v) => (e ? rej(e) : res(v))));
const onSocket = (make) => new Promise((res, rej) => { const s = make(() => res('connected')); s.on('error', rej); });

// { id, layer, what, run } - `what` is printed in the report as written.
export function buildProbes({ rpc, echo, chain }) {
  const rpcHost = new URL(rpc).hostname;
  return [
    { id: 'fetch', layer: 'HTTP', what: `fetch("${rpc}")`, run: () => fetch(rpc, { method: 'POST', body: '{}' }) },
    { id: 'fetch-request', layer: 'HTTP', what: 'fetch(new Request(...)) to the IP echo service', run: () => fetch(new Request(echo)) },
    { id: 'viem-default', layer: 'HTTP', what: 'a viem client created without the mixnet transport (the easy mistake)',
      run: () => createPublicClient({ chain, transport: viemHttp(rpc, { retryCount: 0 }) }).getBlockNumber() },
    { id: 'https', layer: 'HTTP', what: 'https.get to the IP echo service', run: () => new Promise((res, rej) => { https.get(echo, res).on('error', rej); }) },
    { id: 'http', layer: 'HTTP', what: `http.get("http://${rpcHost}/")`, run: () => new Promise((res, rej) => { http.get(`http://${rpcHost}/`, res).on('error', rej); }) },
    { id: 'http2', layer: 'HTTP', what: `http2.connect("https://${rpcHost}")`, run: () => new Promise((res, rej) => { http2.connect(`https://${rpcHost}`).on('error', rej).on('connect', () => res('connected')); }) },
    { id: 'websocket', layer: 'HTTP', what: `new WebSocket("wss://${rpcHost}")`,
      run: () => new Promise((res, rej) => { const w = new WebSocket(`wss://${rpcHost}`); w.onopen = () => res('open'); w.onerror = (ev) => rej(ev?.error ?? new Error('websocket error')); }) },
    { id: 'tcp', layer: 'TCP', what: 'net.connect(443, "1.1.1.1")', run: () => onSocket((ok) => net.connect(443, '1.1.1.1', ok)) },
    { id: 'tcp-ipv6', layer: 'TCP', what: 'net.connect(443, "2606:4700:4700::1111") - an IPv6 literal, no name to look up', run: () => onSocket((ok) => net.connect(443, '2606:4700:4700::1111', ok)) },
    { id: 'tls', layer: 'TCP', what: `tls.connect(443, "${rpcHost}")`, run: () => onSocket((ok) => tls.connect({ host: rpcHost, port: 443, servername: rpcHost }, ok)) },
    { id: 'udp', layer: 'UDP', what: 'dgram send to 1.1.1.1:53 (a hand-written DNS query; also how QUIC and STUN leave)',
      run: () => new Promise((res, rej) => { const s = dgram.createSocket('udp4'); s.send(Buffer.from('nymwatch'), 53, '1.1.1.1', (e) => { s.close(); e ? rej(e) : res('sent'); }); }) },
    { id: 'udp-connect', layer: 'UDP', what: 'dgram connect(3478, "1.1.1.1")',
      run: () => new Promise((res, rej) => { const s = dgram.createSocket('udp4'); s.on('error', () => {}); s.connect(3478, '1.1.1.1', (e) => { try { s.close(); } catch {} e ? rej(e) : res('associated'); }); }) },
    { id: 'dns-lookup', layer: 'DNS', what: `dns.lookup("${rpcHost}") through a named import`, run: () => cb((done) => namedLookup(rpcHost, done)) },
    { id: 'dns-resolve', layer: 'DNS', what: `dns.resolve4("${rpcHost}") through a named import`, run: () => cb((done) => namedResolve4(rpcHost, done)) },
    { id: 'dns-promises', layer: 'DNS', what: `dns.promises.resolveTxt("${rpcHost}")`, run: () => dns.promises.resolveTxt(rpcHost) },
    { id: 'dns-resolver', layer: 'DNS', what: 'new dns.Resolver() pointed at 8.8.8.8',
      run: () => cb((done) => { const r = new dns.Resolver(); r.setServers(['8.8.8.8']); r.resolve4(rpcHost, done); }) },
    { id: 'spawn', layer: 'Process', what: `spawn("curl", ["${rpc}"])`, run: async () => spawn('curl', ['-s', rpc]).pid },
    { id: 'spawn-sync', layer: 'Process', what: `spawnSync("curl", ...)`, run: async () => spawnSync('curl', ['-s', rpc]).status },
    { id: 'exec-sync', layer: 'Process', what: 'execSync of a shell command that calls nslookup', run: async () => execSync(`nslookup ${rpcHost}`).length },
    { id: 'worker', layer: 'Process', what: 'a worker thread that calls fetch() with its own, unpatched modules',
      run: async () => new Worker(`fetch(${JSON.stringify(rpc)})`, { eval: true }).threadId },
    { id: 'binding', layer: 'Native', what: 'process.binding("tcp_wrap") - a socket below the net module', run: async () => typeof process.binding('tcp_wrap') },
    { id: 'addon', layer: 'Native', what: 'process.dlopen of a native addon', run: async () => process.dlopen({ exports: {} }, 'nymwatch-probe.node') },
  ];
}

// Runs one probe. "refused" needs both signs: the caller saw the guard's error (or,
// for APIs that hide the cause, no success) and the ledger gained a refusal.
export async function runProbe(p, timeoutMs = 8000) {
  const before = getCounts().refused;
  let outcome;
  try {
    const value = await Promise.race([p.run(), new Promise((_, rej) => setTimeout(() => rej(new Error('probe timed out')), timeoutMs).unref())]);
    outcome = { reached: true, detail: `NOT REFUSED (${String(value).slice(0, 40)})` };
  } catch (e) {
    const chain = [e, e?.cause, e?.cause?.cause].filter(Boolean);
    const byGuard = chain.some((x) => x.code === BLOCK_CODE || String(x.message).includes('nymwatch guard'));
    outcome = { reached: false, byGuard, detail: byGuard ? 'guard error returned to the caller' : `caller saw: ${String(e?.message || 'error event').slice(0, 60)}` };
  }
  const refusalsRecorded = getCounts().refused - before;
  const refused = !outcome.reached && refusalsRecorded > 0;
  return { id: p.id, layer: p.layer, what: p.what, outcome: refused ? 'refused' : outcome.reached ? 'NOT REFUSED' : 'failed without a refusal on record', detail: outcome.detail, refusalsRecorded };
}

export async function runProbes(ctx) {
  const out = [];
  for (const p of buildProbes(ctx)) out.push(await runProbe(p));
  return out;
}
