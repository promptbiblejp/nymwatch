// The only door to the network. Opens the Nym tunnel, locks the process so that
// nothing but the mixnet entry can be reached, and reopens the tunnel when it dies.
import util from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setPhase, setPolicy, getLedger, getPhase, setSocketHook, cutConnections } from './guard.mjs';
import { toMixRequest, toResponse } from '@nymproject/mix-fetch/dist/request.js';

// The Nym API host the SDK reads the network topology from.
export const NYM_BOOTSTRAP_HOSTS = new Set(['validator.nymtech.net']);
const TUNNEL_MODULE = import.meta.resolve('@nymproject/mix-tunnel');
const envMs = Number(process.env.NYMWATCH_TIMEOUT_MS);
const REQUEST_TIMEOUT_MS = Number.isFinite(envMs) && envMs >= 1000 ? envMs : 30_000;
// Each reopening loads a fresh copy of the SDK (about 20 MB that is never given back),
// so the number of reopenings in one process is capped.
export const MAX_GENERATIONS = 24;
// A large answer is slow through a mixnet (measured: 444 kB in 92 s), and the SDK gives
// no progress while it arrives. So silence past the timeout is not taken as a dead
// tunnel straight away: a tiny request is sent first. If that one is answered, the
// tunnel is alive and the original request keeps waiting, up to this cap.
const envMax = Number(process.env.NYMWATCH_MAX_WAIT_MS);
const MAX_WAIT_MS = Number.isFinite(envMax) && envMax >= 1000 ? envMax : 300_000;
const envProbe = Number(process.env.NYMWATCH_PROBE_MS);
const PROBE_MS = Number.isFinite(envProbe) && envProbe >= 1000 ? envProbe : 12_000;

const learnedHosts = new Set(); // hosts the SDK itself connected to
const announcedGateways = new Set(); // hosts the SDK said it opened a gateway WebSocket to
const mixLedger = [];
const recoveries = [];
const sdkContext = new AsyncLocalStorage(); // true inside the SDK's setup call and the work that follows from it
export const inSdkContext = () => sdkContext.getStore() === true;
let sdk = null;
let generation = 0;
let info = null;
let opening = null;
let reopening = null;

// Strict policy:
//  - the Nym API host is always allowed (topology refresh);
//  - the entry gateway is not known in advance, so it is whatever host the SDK itself
//    connects to: a connection made from the SDK's setup call, or from work that
//    follows from it. The app's own code runs outside that context and cannot add a
//    host, not even while the tunnel is reopening;
//  - everything else is refused.
const allow = (rec) => {
  if (rec.kind !== 'tcp' && rec.kind !== 'dns' && rec.kind !== 'fetch') return false;
  if (!rec.host) return false;
  if (NYM_BOOTSTRAP_HOSTS.has(rec.host)) return true;
  if (inSdkContext()) { learnedHosts.add(rec.host); return true; }
  return learnedHosts.has(rec.host);
};

// The SDK logs through console. Its lines are read (gateway, exit) and not printed;
// anything the app prints at the same moment passes through untouched.
const sdkLog = [];
const readSdkLine = (line) => {
  const ws = line.match(/Websocket to "wss?:\/\/([^:/"]+)/i)?.[1];
  if (ws) announcedGateways.add(ws);
  sdkLog.push(line);
  if (sdkLog.length > 400) sdkLog.shift();
};
for (const level of ['log', 'info', 'warn', 'debug']) {
  const orig = console[level];
  console[level] = (...a) => (inSdkContext() ? readSdkLine(a.map(String).join(' ')) : orig.apply(console, a));
}

// The tunnel must not keep a finished program alive. Its own timers and sockets are
// unreferenced, and a counted hold keeps the process up only while a request or a
// (re)opening is actually in progress.
const realSetInterval = globalThis.setInterval;
for (const name of ['setTimeout', 'setInterval']) {
  const orig = globalThis[name];
  const wrapped = function (...a) { const t = orig.apply(this, a); if (inSdkContext()) t?.unref?.(); return t; };
  // util.promisify(setTimeout) relies on this symbol; keep it working.
  if (orig[util.promisify.custom]) Object.defineProperty(wrapped, util.promisify.custom, { value: orig[util.promisify.custom] });
  globalThis[name] = wrapped;
}
setSocketHook((socket) => { if (inSdkContext()) socket.unref(); });
let holds = 0; let holdTimer = null;
const hold = () => {
  if (holds++ === 0) holdTimer = realSetInterval(() => {}, 2 ** 30); // the real one: never unreferenced
  let released = false;
  return () => { if (released) return; released = true; if (--holds === 0) { clearInterval(holdTimer); holdTimer = null; } };
};
const pause = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

async function setup(opts) {
  generation++;
  const logFrom = sdkLog.length;
  const t0 = performance.now();
  // The SDK allows one tunnel per loaded copy, so each reopening loads a new copy.
  await sdkContext.run(true, async () => {
    sdk = await import(`${TUNNEL_MODULE}?generation=${generation}`);
    await sdk.setupMixTunnel(opts);
  });
  const text = sdkLog.slice(Math.min(logFrom, sdkLog.length)).join('\n') || sdkLog.join('\n');
  info = {
    setupMs: Math.round(performance.now() - t0),
    generation,
    entryGatewayId: text.match(/registration with gateway (\S+)/)?.[1] ?? info?.entryGatewayId ?? null,
    entryGatewayHosts: [...announcedGateways],
    iprCandidates: Number(text.match(/auto-discovered (\d+) IPR/)?.[1] ?? 0) || info?.iprCandidates || null,
    exitIpr: text.match(/IPR connected: (\S+)/)?.[1] ?? null,
  };
  return info;
}

let setupOpts = {};
export function openTunnel(opts = {}) {
  opening ??= (async () => {
    setupOpts = opts;
    setPolicy('strict', allow);
    // Connections opened before the lock would stay usable after it (a keep-alive
    // socket, a WebSocket). They are closed here, so the lock starts from nothing.
    const closedAtLock = cutConnections();
    const before = getPhase();
    setPhase('tunnel-setup');
    const release = hold();
    try { return { ...(await setup(opts)), connectionsClosedAtLock: closedAtLock }; }
    finally { release(); setPhase(before === 'boot' || before === 'tunnel-setup' ? 'app' : before); }
  })();
  return opening;
}

// Reopens a dead tunnel. One reopening at a time; every waiting request shares it.
// The lock stays on throughout: a request that arrives now waits or fails, it never
// goes out directly.
export function reopenTunnel(reason = 'requested') {
  reopening ??= (async () => {
    const started = Date.now();
    const release = hold();
    try {
      if (generation >= MAX_GENERATIONS) throw Object.assign(new Error(`nymwatch: the tunnel was reopened ${MAX_GENERATIONS - 1} times in this process; restart it to continue`), { code: 'ENYMWATCH_RESTART_NEEDED' });
      try { await Promise.race([sdk?.disconnectMixTunnel?.(), pause(3000)]); } catch {}
      const next = await setup(setupOpts);
      recoveries.push({ at: started, reason, ok: true, reopenMs: Date.now() - started, generation: next.generation });
      return next;
    } catch (e) {
      recoveries.push({ at: started, reason, ok: false, reopenMs: Date.now() - started, error: String(e?.message ?? e).slice(0, 120) });
      throw e;
    } finally { release(); reopening = null; }
  })();
  return reopening;
}

const rpcMethods = (body) => {
  try {
    const j = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));
    return (Array.isArray(j) ? j : [j]).map((x) => x.method).filter(Boolean);
  } catch { return []; }
};
// The JSON-RPC method names of a request, wherever its body is: in init.body, or
// inside a Request object (`fetch(new Request(url, { method: 'POST', body }))`, which
// is how some libraries call fetch). A Request is read from a copy, so the original
// can still be sent. Anything that is not JSON-RPC gives an empty list.
export async function rpcOf(input, body) {
  if (body != null) return rpcMethods(body);
  if (typeof input !== 'object' || input === null || typeof input.clone !== 'function') return [];
  if (input.bodyUsed || !input.body) return [];
  try { return rpcMethods(await input.clone().text()); } catch { return []; }
}
const TUNNEL_TIMEOUT = 'ENYMWATCH_TUNNEL_TIMEOUT';
export const HOST_UNREACHABLE = 'ENYMWATCH_HOST_UNREACHABLE';
// Only silence or an error from the tunnel itself means the tunnel is dead. An error
// in how the request was built, or an abort by the caller, does not. Neither does a
// server that cannot be reached while the tunnel carries other traffic.
export const looksLikeDeadTunnel = (e) =>
  e?.code !== HOST_UNREACHABLE
  && (e?.code === TUNNEL_TIMEOUT || /tunnel|timed out|not ready|shut ?down|disconnected/i.test(String(e?.message ?? e)));

// Silence from one server is not proof that the tunnel is dead: the server may be down
// (measured: one request to a port that never answers made Nymwatch throw away two
// working tunnels and took 224 s). So before a tunnel is reopened, a tiny request goes
// to a server that has already answered through the mixnet. If that one answers, the
// tunnel is alive and the fault is the server's: the request fails at once and the
// tunnel is kept. No new destination is contacted: only servers the program itself
// has already used, and only through the mixnet.
const answeredOrigins = []; // newest last
const noteAnswered = (origin) => {
  const i = answeredOrigins.indexOf(origin);
  if (i !== -1) answeredOrigins.splice(i, 1);
  answeredOrigins.push(origin);
  if (answeredOrigins.length > 8) answeredOrigins.shift();
};
// True as soon as one of the two most recent other servers answers `head`. Both are
// asked at the same time.
export function answersElsewhere(origin, known, head) {
  const others = known.filter((o) => o !== origin).slice(-2);
  if (others.length === 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let left = others.length;
    const no = () => { if (--left === 0) resolve(false); };
    for (const other of others) Promise.resolve().then(() => head(other)).then((ok) => (ok ? resolve(true) : no()), no);
  });
}
// An answer through the mixnet often takes longer than PROBE_MS on a connection that
// has not been used for that server lately (measured: 4 to 23 s for a small page). So
// the other server is asked early, once the request has been silent for 15 s, and is
// given 27 s. Its answer is then ready when the request's own timeout and probe have
// passed (30 s + 12 s), and a tunnel that really is dead is noticed no later than before.
const ELSEWHERE_AFTER_MS = 15_000;
const ELSEWHERE_MS = 27_000;
const headOnCurrentTunnel = async (origin) => {
  const tunnel = await sdk.getMixTunnel();
  let timer;
  try { await Promise.race([tunnel.mixFetch(`${origin}/`, { method: 'HEAD', headers: {} }), new Promise((_, rej) => { timer = setTimeout(rej, ELSEWHERE_MS, new Error('probe unanswered')); })]); return true; }
  catch { return false; }
  finally { clearTimeout(timer); }
};
// Starts asking after `afterMs`, or at once when the result is wanted sooner.
export function watchElsewhere(origin, afterMs, ask = () => answersElsewhere(origin, [...answeredOrigins], headOnCurrentTunnel)) {
  let started = null;
  const start = () => (started ??= Promise.resolve().then(ask).catch(() => false));
  const timer = setTimeout(start, afterMs);
  timer.unref?.();
  return { result: () => { clearTimeout(timer); return start(); }, cancel: () => clearTimeout(timer) };
}
// Silence, or a connection inside the mixnet that timed out, can be the server's fault.
// An error that names the tunnel itself cannot.
export const mayBeTheServer = (e) => e?.code === TUNNEL_TIMEOUT || (/timed out/i.test(String(e?.message ?? e)) && !/tunnel|shut ?down|not ready|disconnected/i.test(String(e?.message ?? e)));

const TIMED_OUT = Symbol('timed out');
export const SLOW_ANSWER = 'ENYMWATCH_ANSWER_TOO_SLOW';
// Waits for `work`. Each time timeoutMs passes without an answer, probe() is asked
// whether the tunnel still works. Alive: keep waiting (the answer is slow, not lost).
// Not alive, or no probe given: fail with the timeout error, which makes the caller
// reopen the tunnel. Past maxWaitMs it fails with a different error, which does not.
export async function awaitAnswer(work, { timeoutMs, maxWaitMs = MAX_WAIT_MS, probe = null, onSlow = null }) {
  const started = Date.now();
  const done = work.then((value) => ({ value }), (error) => ({ error }));
  for (;;) {
    let timer;
    const first = await Promise.race([done, new Promise((r) => { timer = setTimeout(r, timeoutMs, TIMED_OUT); })]);
    clearTimeout(timer);
    if (first !== TIMED_OUT) { if ('error' in first) throw first.error; return first.value; }
    const waited = Date.now() - started;
    const silent = () => Object.assign(new Error(`nymwatch: no answer through the mixnet in ${waited} ms`), { code: TUNNEL_TIMEOUT });
    if (!probe) throw silent();
    const alive = await Promise.race([done.then(() => 'answered'), Promise.resolve().then(probe).catch(() => false)]);
    if (alive === 'answered') continue;
    if (!alive) throw silent();
    onSlow?.(waited);
    if (Date.now() - started >= maxWaitMs) throw Object.assign(new Error(`nymwatch: the mixnet is working, but this answer has not arrived after ${Math.round((Date.now() - started) / 1000)} s. It is probably large: ask for less, or raise NYMWATCH_MAX_WAIT_MS`), { code: SLOW_ANSWER });
  }
}

const sendOnce = async (input, init, timeoutMs, { probe: mayProbe = false, rec = null } = {}) => {
  // A Request body can be read once; a copy keeps the original for a second attempt.
  const request = await toMixRequest(typeof input === 'object' && typeof input.clone === 'function' ? input.clone() : input, init);
  if (reopening && !inSdkContext()) { try { await reopening; } catch {} }
  const sentOn = generation;
  const tunnel = await sdk.getMixTunnel();
  // The probe: any HTTP answer at all from the same server, within PROBE_MS.
  const origin = new URL(request.url).origin;
  const probe = !mayProbe ? null : async () => {
    if (rec) rec.probes = (rec.probes ?? 0) + 1;
    let timer;
    try { await Promise.race([tunnel.mixFetch(`${origin}/`, { method: 'HEAD', headers: {} }), new Promise((_, rej) => { timer = setTimeout(rej, PROBE_MS, new Error('probe unanswered')); })]); return true; }
    catch { return false; }
    finally { clearTimeout(timer); }
  };
  try { return toResponse(await awaitAnswer(tunnel.mixFetch(request.url, request.init), { timeoutMs, probe, onSlow: () => { if (rec) rec.slow = true; } })); }
  catch (e) { try { e.sentOnGeneration = sentOn; } catch {} throw e; }
};

// fetch() over the mixnet, with a ledger of what was sent where.
//
// If the tunnel does not answer, it is reopened (twice at most for one request). The
// request is then sent again only when that is safe: a GET or HEAD, or a JSON-RPC
// call. Any other request fails with an error after the tunnel is back, because
// Nymwatch cannot know whether sending it twice does harm.
// `recover: false` turns reopening off (used to measure the failure itself).
export async function mixFetch(input, init = {}) {
  if (!info) throw new Error('nymwatch: tunnel is not open');
  const { recover = true, timeoutMs = REQUEST_TIMEOUT_MS, via = 'fetch', ...rest } = init ?? {};
  if (input instanceof URL) input = input.href;
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = String(rest.method ?? (typeof input === 'object' ? input.method : null) ?? 'GET').toUpperCase();
  const rec = { at: Date.now(), host: url.hostname, path: url.pathname, method, rpc: await rpcOf(input, rest.body), ok: false, ms: null, attempts: 1, via };
  mixLedger.push(rec);
  if (mixLedger.length > 20_000) mixLedger.shift();
  const safeToResend = method === 'GET' || method === 'HEAD' || rec.rpc.length > 0;
  const t0 = performance.now();
  const release = hold();
  const fail = (e) => { rec.ms = Math.round(performance.now() - t0); rec.error = String(e?.message ?? e).slice(0, 120); return e; };
  let elsewhere = recover ? watchElsewhere(url.origin, Math.min(ELSEWHERE_AFTER_MS, timeoutMs / 2)) : null;
  try {
    let res; let last;
    try { res = await sendOnce(input, rest, timeoutMs, { probe: recover, rec }); } catch (e) { last = e; }
    if (!res) {
      if (rest.signal?.aborted || !recover || !looksLikeDeadTunnel(last)) throw fail(last);
      // Reopen and send again, twice per tunnel: the first request on a new tunnel sets
      // up name resolution and TLS inside it and sometimes times out. If the new tunnel
      // does not answer either (a poor exit), reopen once more to get a different one.
      for (let round = 0; round < 2 && !res; round++) {
        // Another request may already have replaced the tunnel this one was sent on.
        // Then the new tunnel is healthy as far as anyone knows: do not tear it down.
        if (last?.sentOnGeneration === undefined || last.sentOnGeneration === generation) {
          if (mayBeTheServer(last) && await elsewhere.result()) {
            rec.hostOnly = true;
            throw fail(Object.assign(new Error(`nymwatch: ${url.host} did not answer through the mixnet, while another server did over the same connection. The mixnet is working; this server is down, slow or refusing the connection (${String(last?.message ?? last).slice(0, 80)})`), { code: HOST_UNREACHABLE }));
          }
          try { await reopenTunnel(round === 0 ? String(last?.code ?? last?.message ?? last).slice(0, 80) : 'the reopened tunnel did not answer'); }
          catch (e2) { last = e2; if (e2?.code === 'ENYMWATCH_RESTART_NEEDED') break; continue; }
        }
        elsewhere = watchElsewhere(url.origin, ELSEWHERE_AFTER_MS);
        if (!safeToResend) throw fail(Object.assign(new Error(`nymwatch: the tunnel was lost while this ${method} request was in flight. It is back, but the request was not sent again because that may not be safe; send it again yourself`), { code: 'ENYMWATCH_NOT_RESENT' }));
        for (let i = 0; i < 2 && !res; i++) {
          rec.attempts++;
          try { res = await sendOnce(input, rest, Math.max(timeoutMs, 30_000), { probe: true, rec }); }
          catch (e3) { last = e3; if (rest.signal?.aborted || !looksLikeDeadTunnel(e3)) throw fail(e3); }
        }
      }
      if (!res) throw fail(last?.code === 'ENYMWATCH_RESTART_NEEDED' ? last : Object.assign(new Error(`nymwatch: the tunnel was reopened but the request still failed (${String(last?.message ?? last).slice(0, 80)})`), { code: 'ENYMWATCH_TUNNEL_DOWN' }));
    }
    rec.ms = Math.round(performance.now() - t0);
    rec.ok = res.ok;
    rec.status = res.status;
    noteAnswered(url.origin);
    return res;
  } finally { elsewhere?.cancel(); release(); }
}

export const getTunnelInfo = () => (info ? { ...info, entryGatewayHosts: [...announcedGateways], hostsOpenedBySdk: [...learnedHosts] } : null);
export const getRecoveries = () => recoveries.map((r) => ({ ...r }));
export const getMixLedger = () => mixLedger.map((r) => ({ ...r }));
export const getSocketLedger = getLedger;
export async function closeTunnel() {
  try { await Promise.race([sdk?.disconnectMixTunnel?.(), pause(5000)]); } catch {}
}

// Says what a host that was contacted directly is, from two independent sources: the
// guard saw the SDK connect to it, and the SDK itself announced a gateway WebSocket to it.
export function roleOfDirectHost(host) {
  if (NYM_BOOTSTRAP_HOSTS.has(host)) return 'nym-api';
  if (announcedGateways.has(host)) return 'entry-gateway';
  if (learnedHosts.has(host)) return 'sdk-other';
  return 'UNEXPECTED';
}
