// Socket-level guard. Every outbound TCP connection, DNS lookup and fetch() made
// by this process is recorded here, whoever opens it (our code, viem, or the Nym
// SDK). In strict mode anything that is not allowed is refused before a packet
// leaves the machine. Import this module before anything that touches the network.
import net from 'node:net';
import dns from 'node:dns';

const ledger = [];
let mode = 'observe'; // 'observe' | 'strict'
let allow = () => true;
let phase = 'boot';

export const BLOCK_CODE = 'ENYMWATCH_CLEARNET_BLOCKED';
export const setPhase = (p) => { phase = p; };
export const getPhase = () => phase;
export const getMode = () => mode;
export const getLedger = () => ledger.map((r) => ({ ...r }));
export const setPolicy = (m, allowFn) => { mode = m; if (allowFn) allow = allowFn; };

const refuse = (what) => {
  const err = new Error(`nymwatch guard: clearnet ${what} refused (only the Nym mixnet entry is allowed)`);
  err.code = BLOCK_CODE;
  return err;
};
const decide = (rec) => {
  if (mode === 'strict' && !allow(rec)) rec.blocked = true;
  ledger.push(rec);
  return !rec.blocked;
};

const readTarget = (args) => {
  let a = args;
  if (Array.isArray(a[0])) a = a[0]; // net's internal normalized form
  const first = a[0];
  if (first && typeof first === 'object') {
    return { host: first.host ?? first.servername ?? 'localhost', port: first.port ?? null, path: first.path ?? null };
  }
  if (typeof first === 'number' || /^\d+$/.test(String(first))) {
    return { host: typeof a[1] === 'string' ? a[1] : 'localhost', port: Number(first), path: null };
  }
  return { host: null, port: null, path: String(first) };
};

// 1) TCP: every socket, including the ones opened by tls, http, https, undici and WebSocket.
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const t = readTarget(args);
  const rec = { kind: 'tcp', at: Date.now(), phase, host: t.host, port: t.port, blocked: false };
  if (!decide(rec)) {
    const err = refuse(`connection to ${t.host}:${t.port}`);
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return origConnect.apply(this, args);
};

// 2) DNS: a lookup of a destination name is itself a leak, so it is guarded too.
const origLookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, ...rest) {
  const rec = { kind: 'dns', at: Date.now(), phase, host: hostname, port: null, blocked: false };
  if (!decide(rec)) {
    const cb = rest[rest.length - 1];
    const err = refuse(`DNS lookup of ${hostname}`);
    if (typeof cb === 'function') process.nextTick(() => cb(err));
    return {};
  }
  return origLookup.call(this, hostname, ...rest);
};
const origPLookup = dns.promises.lookup;
dns.promises.lookup = function guardedPLookup(hostname, ...rest) {
  const rec = { kind: 'dns', at: Date.now(), phase, host: hostname, port: null, blocked: false };
  if (!decide(rec)) return Promise.reject(refuse(`DNS lookup of ${hostname}`));
  return origPLookup.call(this, hostname, ...rest);
};

// 3) fetch(): refused early with a clear error, and recorded with its path.
const origFetch = globalThis.fetch;
globalThis.fetch = function guardedFetch(input, init) {
  let url;
  try { url = new URL(typeof input === 'string' ? input : input?.url ?? String(input)); } catch { return origFetch.call(this, input, init); }
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const rec = { kind: 'fetch', at: Date.now(), phase, host: url.hostname, port, path: url.pathname, blocked: false };
  if (!decide(rec)) return Promise.reject(refuse(`fetch to ${url.hostname}`));
  return origFetch.call(this, input, init);
};

export const guardInstalled = true;
