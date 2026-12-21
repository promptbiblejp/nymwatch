// The only door to the network. Opens the Nym tunnel, then locks the process so
// that nothing but the mixnet entry can be reached.
import { setPhase, setPolicy, getLedger } from './guard.mjs';
import { setupMixTunnel, mixFetch as rawMixFetch, disconnectMixTunnel } from '@nymproject/mix-fetch';

// The Nym API host the SDK reads the network topology from.
export const NYM_BOOTSTRAP_HOSTS = new Set(['validator.nymtech.net']);
const learnedEntryHosts = new Set();
const mixLedger = [];
let info = null;

// Strict policy:
//  - the Nym API host is always allowed (topology refresh);
//  - while the tunnel is being set up, the SDK may open its entry gateway, and
//    that host is remembered. The app sends nothing during this phase;
//  - afterwards only those remembered hosts may be reached. Everything else is refused.
const allow = (rec) => {
  if (!rec.host) return false;
  if (NYM_BOOTSTRAP_HOSTS.has(rec.host)) return true;
  if (rec.phase === 'tunnel-setup') { learnedEntryHosts.add(rec.host); return true; }
  return learnedEntryHosts.has(rec.host);
};

export async function openTunnel(opts = {}) {
  if (info) return info;
  const sdkLog = [];
  const saved = { log: console.log, info: console.info, warn: console.warn, debug: console.debug };
  const capture = (...a) => { sdkLog.push(a.map(String).join(' ')); };
  setPolicy('strict', allow);
  setPhase('tunnel-setup');
  const t0 = performance.now();
  console.log = capture; console.info = capture; console.warn = capture; console.debug = capture;
  try {
    await setupMixTunnel(opts);
  } finally {
    Object.assign(console, saved);
  }
  const setupMs = Math.round(performance.now() - t0);
  setPhase('app');
  const text = sdkLog.join('\n');
  info = {
    setupMs,
    entryGatewayId: text.match(/registration with gateway (\S+)/)?.[1] ?? null,
    entryGatewayHosts: [...learnedEntryHosts],
    iprCandidates: Number(text.match(/auto-discovered (\d+) IPR/)?.[1] ?? 0) || null,
    exitIpr: text.match(/IPR connected: (\S+)/)?.[1] ?? null,
  };
  return info;
}

const rpcMethods = (body) => {
  try {
    const j = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));
    return (Array.isArray(j) ? j : [j]).map((x) => x.method).filter(Boolean);
  } catch { return []; }
};

// fetch() over the mixnet, with a ledger of what was sent where.
export async function mixFetch(input, init = {}) {
  if (!info) throw new Error('nymwatch: tunnel is not open');
  const url = new URL(typeof input === 'string' ? input : input.url);
  const rec = { at: Date.now(), host: url.hostname, path: url.pathname, method: init.method ?? 'GET', rpc: init.body ? rpcMethods(init.body) : [], ok: false, ms: null };
  mixLedger.push(rec);
  const t0 = performance.now();
  const res = await rawMixFetch(input, { signal: AbortSignal.timeout(90_000), ...init });
  rec.ms = Math.round(performance.now() - t0);
  rec.ok = res.ok;
  rec.status = res.status;
  return res;
}

export const getMixLedger = () => mixLedger.map((r) => ({ ...r }));
export const getSocketLedger = getLedger;
export async function closeTunnel() {
  try { await Promise.race([disconnectMixTunnel(), new Promise((r) => setTimeout(r, 5000))]); } catch {}
}
