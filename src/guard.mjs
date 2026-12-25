// Process-level guard. The calls a Node.js program uses to open an outbound
// connection, or to hand the job to something that can, are wrapped here, whoever
// makes them (our code, viem, the Nym SDK, a dependency). Each call is recorded. In
// strict mode a call that is not allowed is refused before a packet leaves the
// machine. Import this module before anything that touches the network.
//
// Covered: TCP (net, tls, http, https, http2, fetch, WebSocket), UDP (dgram), every
// DNS call (lookup, resolve*, reverse, Resolver objects), child processes, worker
// threads, native addons and the raw socket bindings.
// Not covered: listening for inbound connections, and connections that were already
// open before strict mode began (mix.mjs closes those when it locks).
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import cp from 'node:child_process';
import wt from 'node:worker_threads';
import util from 'node:util';
import { syncBuiltinESMExports } from 'node:module';

const MAX_LEDGER = 20_000; // a long-running program must not grow this without bound
const ledger = [];
const counts = { events: 0, refused: 0, dropped: 0 };
let mode = 'observe'; // 'observe' | 'strict'
let allow = () => true;
let phase = 'boot';

export const BLOCK_CODE = 'ENYMWATCH_CLEARNET_BLOCKED';
export const setPhase = (p) => { phase = p; };
export const getPhase = () => phase;
export const getMode = () => mode;
export const getLedger = () => ledger.map((r) => ({ ...r }));
export const getCounts = () => ({ ...counts });
export const setPolicy = (m, allowFn) => { mode = m; if (allowFn) allow = allowFn; };

const refuse = (what) => {
  const err = new Error(`nymwatch guard: clearnet ${what} refused (only the Nym mixnet entry is allowed)`);
  err.code = BLOCK_CODE;
  return err;
};
const decide = (rec) => {
  if (mode === 'strict' && !allow(rec)) rec.blocked = true;
  counts.events++;
  if (rec.blocked) counts.refused++;
  ledger.push(rec);
  if (ledger.length > MAX_LEDGER) {
    // Refusals are the evidence, so the oldest allowed event goes first (never the one
    // just added). If the ledger holds nothing but refusals, the oldest refusal goes.
    const i = ledger.findIndex((r, k) => !r.blocked && k < ledger.length - 1);
    ledger.splice(i === -1 ? 0 : i, 1);
    counts.dropped++;
  }
  return !rec.blocked;
};
const event = (kind, host, port, extra) => ({ kind, at: Date.now(), phase, host, port, ...extra, blocked: false });

const readTarget = (args) => {
  let a = args;
  if (Array.isArray(a[0])) a = a[0]; // net's internal normalized form
  const first = a[0];
  if (first && typeof first === 'object') {
    return { host: first.host ?? first.servername ?? (first.path ? null : 'localhost'), port: first.port ?? null, path: first.path ?? null };
  }
  if (typeof first === 'number' || /^\d+$/.test(String(first))) {
    return { host: typeof a[1] === 'string' ? a[1] : 'localhost', port: Number(first), path: null };
  }
  return { host: null, port: null, path: String(first) };
};

// 1) TCP: every socket, including the ones opened by tls, http, https, http2, undici and WebSocket.
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const t = readTarget(args);
  const rec = event('tcp', t.host, t.port, t.path ? { path: t.path } : {});
  if (!decide(rec)) {
    const err = refuse(t.path ? `pipe connection to ${t.path}` : `connection to ${t.host}:${t.port}`);
    process.nextTick(() => this.destroy(err));
    return this;
  }
  live.add(new WeakRef(this));
  this.__nymwatchHost = t.host;
  const out = origConnect.apply(this, args);
  try { onAllowedSocket?.(this); } catch {}
  return out;
};
// Lets the tunnel module mark its own sockets (it unrefs them so they do not keep a finished program alive).
let onAllowedSocket = null;
export const setSocketHook = (fn) => { onAllowedSocket = fn; };
// Drops every open TCP connection this process holds (all of them, or those to one
// host). Used to rehearse a lost network: the report cuts the tunnel on purpose.
const live = new Set();
export function cutConnections(host) {
  let n = 0;
  for (const ref of live) {
    const s = ref.deref();
    if (!s || s.destroyed) { live.delete(ref); continue; }
    if (host && s.__nymwatchHost !== host) continue;
    s.destroy(); live.delete(ref); n++;
  }
  return n;
}

// 2) UDP: a datagram needs no connection, so sending is guarded as well as connecting.
//    This is also what QUIC, STUN and hand-written DNS clients use.
const origUdpSend = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function guardedSend(msg, ...rest) {
  const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null;
  const a = cb ? rest.slice(0, -1) : rest;
  // send(msg, offset, length, port, address) or send(msg, port, address) or send(msg) when connected
  const [port, address] = a.length >= 3 && typeof a[1] === 'number' && typeof a[2] === 'number' ? [a[2], a[3]] : [a[0], a[1]];
  let host = address ?? null;
  let p = typeof port === 'number' ? port : null;
  if (p === null) { try { const r = this.remoteAddress(); host = r.address; p = r.port; } catch {} }
  const rec = event('udp', host ?? 'localhost', p);
  if (!decide(rec)) {
    const err = refuse(`UDP datagram to ${rec.host}:${rec.port}`);
    if (cb) process.nextTick(() => cb(err)); else process.nextTick(() => this.emit('error', err));
    return;
  }
  return origUdpSend.call(this, msg, ...rest);
};
const origUdpConnect = dgram.Socket.prototype.connect;
dgram.Socket.prototype.connect = function guardedUdpConnect(port, address, cb) {
  const callback = typeof address === 'function' ? address : cb;
  const rec = event('udp', typeof address === 'string' ? address : 'localhost', port);
  if (!decide(rec)) {
    const err = refuse(`UDP association with ${rec.host}:${rec.port}`);
    if (typeof callback === 'function') process.nextTick(() => callback(err)); else process.nextTick(() => this.emit('error', err));
    return;
  }
  return origUdpConnect.call(this, port, address, cb);
};

// 3) DNS: asking a resolver for a destination name is itself a leak. lookup() uses the
//    system resolver; resolve*() and Resolver objects speak to DNS servers directly.
const DNS_CALLS = ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx',
  'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse'];
const guardDns = (owner, style) => {
  for (const name of DNS_CALLS) {
    const orig = owner?.[name];
    if (typeof orig !== 'function') continue;
    owner[name] = function guardedDns(hostname, ...rest) {
      const rec = event('dns', String(hostname), null, { call: name });
      if (decide(rec)) return orig.call(this, hostname, ...rest);
      const err = refuse(`DNS ${name} of ${hostname}`);
      if (style === 'promise') return Promise.reject(err);
      const cb = rest[rest.length - 1];
      if (typeof cb === 'function') process.nextTick(() => cb(err));
      return {};
    };
    // util.promisify(dns.lookup) answers with named fields ({ address, family }), which
    // Node attaches to the original function. Give the wrapper the same shape, through
    // the guarded call.
    const fields = { lookup: ['address', 'family'], lookupService: ['hostname', 'service'] }[name];
    if (fields && style === 'callback') {
      const guarded = owner[name];
      Object.defineProperty(guarded, util.promisify.custom, { value: (...args) => new Promise((res, rej) => {
        guarded.call(owner, ...args, (err, a, b) => (err ? rej(err) : res({ [fields[0]]: a, [fields[1]]: b })));
      }) });
    }
  }
};
guardDns(dns, 'callback');
guardDns(dns.Resolver?.prototype, 'callback');
guardDns(dns.promises, 'promise');
guardDns(dns.promises?.Resolver?.prototype, 'promise');

// 4) fetch(): refused early with a clear error, and recorded with its path.
const origFetch = globalThis.fetch;
globalThis.fetch = function guardedFetch(input, init) {
  let url;
  try { url = new URL(typeof input === 'string' ? input : input?.url ?? String(input)); } catch { return origFetch.call(this, input, init); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return origFetch.call(this, input, init); // data:, blob: never leave
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const rec = event('fetch', url.hostname, port, { path: url.pathname });
  if (!decide(rec)) return Promise.reject(refuse(`fetch to ${url.hostname}`));
  return origFetch.call(this, input, init);
};
export const clearnetFetch = globalThis.fetch; // guarded, but not rerouted: for baselines only

// 5) Child processes: curl, a shell or another node would have their own unguarded sockets.
const describe = (file, args) => [file, ...(Array.isArray(args) ? args : [])].join(' ').slice(0, 120);
const origSpawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function guardedSpawn(options) {
  const rec = event('process', null, null, { command: describe(options?.file, options?.args?.slice?.(1)) });
  if (!decide(rec)) throw refuse(`child process "${rec.command}"`);
  return origSpawn.call(this, options);
};
for (const name of ['spawnSync', 'execSync', 'execFileSync']) {
  const orig = cp[name];
  cp[name] = function guardedSync(file, ...rest) {
    const rec = event('process', null, null, { command: describe(file, rest[0]) });
    if (!decide(rec)) throw refuse(`child process "${rec.command}"`);
    return orig.call(this, file, ...rest);
  };
}

// 6) Worker threads: a worker gets a fresh copy of every built-in module, without these patches.
const OrigWorker = wt.Worker;
wt.Worker = class GuardedWorker extends OrigWorker {
  constructor(filename, options) {
    const rec = event('worker', null, null, { command: String(filename).slice(0, 120) });
    if (!decide(rec)) throw refuse('worker thread');
    super(filename, options);
  }
};

// 7) Native code: an addon or a raw binding can open sockets below everything above.
const origDlopen = process.dlopen;
process.dlopen = function guardedDlopen(module, filename, ...rest) {
  const rec = event('native', null, null, { command: String(filename).slice(0, 120) });
  if (!decide(rec)) throw refuse(`native addon ${filename}`);
  return origDlopen.call(this, module, filename, ...rest);
};
const RAW_BINDINGS = new Set(['tcp_wrap', 'udp_wrap', 'pipe_wrap', 'cares_wrap', 'tls_wrap', 'stream_wrap', 'process_wrap', 'spawn_sync', 'js_stream']);
const origBinding = process.binding;
process.binding = function guardedBinding(name) {
  if (RAW_BINDINGS.has(name)) {
    const rec = event('native', null, null, { command: `process.binding("${name}")` });
    if (!decide(rec)) throw refuse(`raw binding ${name}`);
  }
  return origBinding.call(this, name);
};

// `import { lookup } from 'node:dns'` reads a snapshot of the module, not the object
// patched above. This refreshes the snapshots so named imports are guarded too.
syncBuiltinESMExports();

export const guardInstalled = true;
