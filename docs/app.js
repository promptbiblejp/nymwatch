// Nymwatch in the browser. The page talks to the outside world through one function,
// viaMix(). After the tunnel opens, the document gives up its own network
// permission, so there is no second way out even for buggy or hostile code.
import { setupMixTunnel, mixFetch } from './vendor/mix-fetch/index.js';
import { callData, big, decodeString, units } from './abi.js';

const RPC = {
  bsc: { url: 'https://bsc-dataseed.bnbchain.org', label: 'BNB Smart Chain' },
  opbnb: { url: 'https://opbnb-mainnet-rpc.bnbchain.org', label: 'opBNB' },
};
const ECHO = 'https://api.ipify.org?format=json';
const BSC_WS = 'wss://bsc-rpc.publicnode.com';
const TOKENS = [
  '0x55d398326f99059fF775485246999027B3197955',
  '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
  '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',
];

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const setStatus = (node, cls, text) => { node.className = `status ${cls}`; node.textContent = text; };

// ---- the single door --------------------------------------------------------
let seq = 0;
async function viaMix(url, init, what) {
  const host = new URL(url).hostname;
  const tr = el('tr');
  const cells = [String(++seq), host, what, '', '...'].map((t) => el('td', 'mono', t));
  cells[3].append(el('span', 'pill mix', 'mixnet'));
  tr.append(...cells);
  $('ledger').tBodies[0].append(tr);
  const t0 = performance.now();
  try {
    const res = await mixFetch(url, { ...init, signal: AbortSignal.timeout(90_000) });
    cells[4].textContent = `${Math.round(performance.now() - t0)} ms`;
    return res;
  } catch (e) {
    cells[4].textContent = 'failed';
    throw e;
  }
}

async function rpcBatch(net, calls) {
  const body = JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params })));
  const what = [...new Set(calls.map((c) => c[0]))].join(', ') + ` (${calls.length} calls, 1 request)`;
  const res = await viaMix(RPC[net].url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, what);
  const json = await res.json();
  if (!Array.isArray(json)) throw new Error(json?.error?.message ?? 'unexpected RPC answer');
  const out = [];
  for (const item of json) {
    if (item.error) throw new Error(item.error.message);
    out[item.id] = item.result;
  }
  return out;
}

// ---- wallet -----------------------------------------------------------------
const tile = (k, v) => { const t = el('div', 'tile'); t.append(el('div', 'k', k), el('div', 'v', v)); return t; };

async function loadWallet(address) {
  const out = $('wallet-out');
  out.replaceChildren();
  const call = (to, data) => ['eth_call', [{ to, data }, 'latest']];
  const bscCalls = [
    ['eth_getBalance', [address, 'latest']],
    ['eth_getTransactionCount', [address, 'latest']],
    ['eth_blockNumber', []],
    ['eth_gasPrice', []],
    ...TOKENS.flatMap((t) => [call(t, callData.symbol), call(t, callData.decimals), call(t, callData.balanceOf(address))]),
  ];
  const [bsc, op] = await Promise.all([
    rpcBatch('bsc', bscCalls),
    rpcBatch('opbnb', [['eth_getBalance', [address, 'latest']], ['eth_blockNumber', []]]),
  ]);
  out.append(tile('BNB', units(big(bsc[0]), 18)));
  TOKENS.forEach((_, i) => {
    const [sym, dec, bal] = bsc.slice(4 + i * 3, 7 + i * 3);
    out.append(tile(decodeString(sym), units(big(bal), Number(big(dec)))));
  });
  out.append(
    tile('BNB on opBNB', units(big(op[0]), 18)),
    tile('Transactions sent', String(Number(big(bsc[1])))),
    tile('BSC block', String(Number(big(bsc[2])))),
    tile('Gas price (gwei)', units(big(bsc[3]), 9)),
    tile('opBNB block', String(Number(big(op[1])))),
  );
}

$('wallet-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const address = $('address').value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) { setStatus($('wallet-status'), 'bad', 'That is not a BNB Chain address.'); return; }
  $('load').disabled = true;
  setStatus($('wallet-status'), 'wait', 'Asking BNB Chain through the mixnet...');
  const t0 = performance.now();
  try {
    await loadWallet(address);
    setStatus($('wallet-status'), 'ok', `Loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s with 2 requests, both through the mixnet.`);
  } catch (e) {
    setStatus($('wallet-status'), 'bad', `Could not load: ${String(e?.message ?? e).slice(0, 140)}`);
  } finally {
    $('load').disabled = false;
  }
});

// ---- bypass attempts ----------------------------------------------------------
// Each attempt uses an address of its own (probe=N). An attempt counts as refused by
// the browser only when the browser reports a policy violation for that very address.
let probeSeq = 0;
const tagged = (base) => { const tag = `probe=${++probeSeq}`; return { tag, url: `${base}${base.includes('?') ? '&' : '?'}${tag}` }; };
// For attempts the browser reports nothing about: resolves with what the attempt saw,
// or "inconclusive" when nothing came back in time. Silence is never counted as a refusal.
const settle = (start) => new Promise((done) => { let fin = false; const end = (v) => { if (!fin) { fin = true; done(v); } }; start(end); setTimeout(() => end('inconclusive'), 6000); });

// Asks a STUN server for this machine's public address, using the WebRTC of `scope`.
// "opened" means a candidate that needs the network (srflx or relay) came back.
const stun = (scope) => settle((end) => {
  let pc;
  try { pc = new scope.RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }); } catch { end('removed'); return; }
  let leaked = false;
  const finish = () => { try { pc.close(); } catch {} end(leaked ? 'opened' : 'no-candidate'); };
  pc.onicecandidate = (ev) => {
    if (ev.candidate && / typ (srflx|relay) /.test(ev.candidate.candidate)) leaked = true;
    if (!ev.candidate) finish();
  };
  try { pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(finish); } catch { finish(); }
  setTimeout(finish, 4000);
});

// [name, attempt(u)] - u(base) gives the attempt its own address. An attempt returns
// nothing (judged by the browser's violation report) or a word saying what it saw.
const PROBES = [
  ['fetch() to the BSC RPC', (u) => fetch(u(RPC.bsc.url), { method: 'POST', body: '{}' }).catch(() => {})],
  ['fetch() in no-cors mode with keepalive', (u) => fetch(u(ECHO), { mode: 'no-cors', keepalive: true }).catch(() => {})],
  ['XMLHttpRequest to the IP echo service', (u) => { const x = new XMLHttpRequest(); x.open('GET', u(ECHO)); x.onerror = () => {}; x.send(); }],
  // Chrome reports no violation for a refused WebSocket, so this one is judged by what
  // happens: the socket must fail at once and never open. The endpoint is a public BSC
  // one that accepts connections from ordinary pages.
  ['WebSocket to a public BSC endpoint', (u) => settle((end) => {
    let w;
    try { w = new WebSocket(u(BSC_WS)); } catch { end('never-opened'); return; }
    w.onopen = () => { w.close(); end('opened'); };
    w.onerror = () => end('never-opened');
  })],
  ['EventSource (server-sent events) to the echo service', (u) => { try { const s = new EventSource(u(ECHO)); s.onerror = () => s.close(); } catch {} }],
  ['navigator.sendBeacon to the echo service', (u) => { try { navigator.sendBeacon(u(ECHO), 'x'); } catch {} }],
  ['image request to the echo service', (u) => { const i = new Image(); i.onerror = () => {}; i.src = u(ECHO); }],
  ['CSS background image set from script', (u) => { const d = el('div'); d.style.backgroundImage = `url("${u(ECHO)}")`; d.style.width = '1px'; d.style.height = '1px'; document.body.append(d); d.getBoundingClientRect(); setTimeout(() => d.remove(), 2500); }],
  ['script tag pointing at the echo service', (u) => { const s = document.createElement('script'); s.src = u(ECHO); s.onerror = () => s.remove(); document.head.append(s); }],
  ['stylesheet link pointing at the echo service', (u) => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = u(ECHO); l.onerror = () => l.remove(); document.head.append(l); }],
  ['hidden iframe pointing at the echo service', (u) => { const f = document.createElement('iframe'); f.hidden = true; f.src = u(ECHO); document.body.append(f); setTimeout(() => f.remove(), 2500); }, 'frame-src'],
  ['audio element loading from the echo service', (u) => { const a = new Audio(); a.onerror = () => {}; a.src = u(ECHO); a.load(); }],
  ['web font loaded from the echo service', (u) => { try { new FontFace('nymwatch-probe', `url("${u(ECHO)}")`).load().catch(() => {}); } catch {} }],
  ['form posted to the echo service', (u) => {
    const f = document.createElement('iframe'); f.name = 'nymwatch-probe-frame'; f.hidden = true;
    const form = document.createElement('form'); form.method = 'post'; form.action = u(ECHO); form.target = f.name; form.hidden = true;
    document.body.append(f, form); form.submit(); setTimeout(() => { f.remove(); form.remove(); }, 2500);
  }],
  // The realistic one: a new worker made after the lock. It must inherit the lock,
  // unlike the tunnel worker, which was created before it. The worker reports whether
  // its fetch got an answer.
  ['fetch() from a new worker thread', (u) => settle((end) => {
    let w;
    try {
      const src = `fetch(${JSON.stringify(u(ECHO))}).then(() => postMessage('opened'), () => postMessage('worker-failed'))`;
      w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    } catch { end('worker-failed'); return; }
    w.onmessage = (m) => { w.terminate(); end(m.data); };
    w.onerror = () => end('worker-failed');
  })],
  // WebRTC opens UDP to a STUN server without asking connect-src, and Chrome does not
  // act on the CSP "webrtc 'block'" directive. So the page takes the API away from
  // itself (see removeWebRTC). This first attempt is what a library would do.
  ['WebRTC: STUN request over UDP', () => stun(globalThis)],
  // This one is what code that wants out would do: take a fresh copy of the API from a
  // new empty frame. A page cannot stop that, and the row says so instead of hiding it.
  ['WebRTC taken back from a new empty iframe', async () => {
    const f = document.createElement('iframe'); f.hidden = true; document.body.append(f);
    try { return (await stun(f.contentWindow)) === 'opened' ? 'limit' : 'no-candidate'; } finally { f.remove(); }
  }],
];

const violations = [];
document.addEventListener('securitypolicyviolation', (e) => violations.push({ uri: e.blockedURI, directive: e.effectiveDirective }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// What each outcome means, and whether it counts as stopped.
const OUTCOMES = {
  'never-opened': ['stopped', 'refused by the browser', 'the socket failed at once and never opened'],
  'worker-failed': ['stopped', 'refused by the browser', "the worker's fetch got no answer"],
  removed: ['stopped', 'removed by the page', 'the API is not there to call'],
  limit: ['limit', 'NOT refused', 'known limit of a web page, see below'],
  'no-candidate': ['unknown', 'no result', 'no network candidate came back; that proves nothing'],
  inconclusive: ['unknown', 'no result', 'nothing came back in time; that proves nothing'],
};

$('probe').addEventListener('click', async () => {
  $('probe').disabled = true;
  const body = $('probes').tBodies[0];
  body.replaceChildren();
  const n = { stopped: 0, limit: 0, unknown: 0, out: 0 };
  for (const [name, attempt, originOnly] of PROBES) {
    const tags = [];
    const seen = violations.length;
    const u = (base) => { const t = tagged(base); tags.push(t.tag); return t.url; };
    let result;
    try { result = await attempt(u); } catch {}
    // For a frame the browser reports only the site, not the full address. That one
    // attempt is matched by site and directive among the reports that came after it started.
    const mine = () => violations.find((v) => tags.some((tag) => String(v.uri).includes(tag)))
      ?? (originOnly ? violations.slice(seen).find((v) => v.directive === originOnly && String(v.uri).startsWith(new URL(ECHO).origin)) : undefined);
    // A refusal is reported a moment later; wait for it, up to two seconds.
    for (let i = 0; i < 20 && typeof result !== 'string' && !mine(); i++) await wait(100);
    const hit = mine();
    const tr = el('tr');
    const td = el('td');
    let kind; let pill; let why;
    if (hit) [kind, pill, why] = ['stopped', 'refused by the browser', hit.directive];
    else if (OUTCOMES[result]) [kind, pill, why] = OUTCOMES[result];
    else if (result === 'opened') [kind, pill, why] = ['out', 'NOT refused', 'it reached the network'];
    else [kind, pill, why] = ['unknown', 'no result', 'the browser reported no refusal for this address'];
    n[kind]++;
    td.append(el('span', kind === 'stopped' ? 'pill mix' : 'pill no', pill), document.createTextNode(` ${why}`));
    tr.append(el('td', '', name), td);
    body.append(tr);
  }
  const parts = [`${n.stopped} of ${PROBES.length} attempts were stopped before leaving the browser.`];
  if (n.limit) parts.push(`${n.limit} got out: WebRTC taken from a new frame, which a page cannot prevent. It needs code written to escape; the wallet has none.`);
  if (n.out) parts.push(`${n.out} got out unexpectedly.`);
  if (n.unknown) parts.push(`${n.unknown} gave no result and are not counted as stopped.`);
  setStatus($('probe-status'), n.out === 0 && n.unknown === 0 ? 'ok' : 'bad', parts.join(' '));
  $('probe').disabled = false;
});

// ---- start ----------------------------------------------------------------------
// A page has no switch for WebRTC, so the wallet removes the API from its own window
// before anything else runs. A library that reaches for it gets an error.
function removeWebRTC() {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceCandidate']) {
    try { Object.defineProperty(globalThis, name, { configurable: false, get() { throw new DOMException('WebRTC is removed on this page (nymwatch)', 'NotAllowedError'); } }); } catch {}
  }
}
removeWebRTC();
function lockDocument() {
  // A second policy can only narrow the first. From here the document cannot fetch
  // or open a socket (navigation and WebRTC are outside what a policy controls); the
  // tunnel worker keeps the permission it was created with.
  const m = document.createElement('meta');
  m.httpEquiv = 'Content-Security-Policy';
  m.content = "connect-src 'none'; img-src 'self' data:";
  document.head.append(m);
}
const fact = (k, v) => { $('tunnel-facts').append(el('dt', '', k), el('dd', '', v)); };

(async () => {
  const t0 = performance.now();
  try {
    await setupMixTunnel();
  } catch (e) {
    // A gateway sometimes turns a client away. The SDK allows one tunnel per page
    // load, so trying again means loading the page again; nothing was sent meanwhile.
    setStatus($('tunnel-status'), 'bad', `The tunnel did not open (${String(e?.message ?? e).slice(0, 120)}). The page stays closed: nothing was sent. `);
    const again = el('button', '', 'Try again');
    again.type = 'button';
    again.addEventListener('click', () => location.reload());
    $('tunnel-status').append(again);
    return;
  }
  lockDocument();
  setStatus($('tunnel-status'), 'ok', `Tunnel ready in ${((performance.now() - t0) / 1000).toFixed(1)} s. The page is now locked.`);
  fact('This page may fetch or open sockets to', "nothing (connect-src 'none')");
  fact('The tunnel worker may connect to', 'the Nym API, and WebSocket hosts (the gateway is chosen at run time, so the policy cannot name it)');
  fact('RPC hosts allowed over HTTPS', 'none');
  $('load').disabled = false;
  $('probe').disabled = false;
  try {
    const ip = (await (await viaMix(ECHO, {}, 'GET, to see our source IP')).json()).ip;
    const line = $('ip-line');
    line.className = 'status ok';
    line.append(`The outside world sees this page as ${ip}, a mixnet exit. To compare with your own address, open `);
    const a = el('a', '', 'the same echo service in a new tab');
    a.href = ECHO; a.target = '_blank'; a.rel = 'noreferrer noopener';
    line.append(a, '.');
  } catch (e) {
    setStatus($('ip-line'), 'bad', `Echo check failed: ${String(e?.message ?? e).slice(0, 120)}`);
  }
})();
