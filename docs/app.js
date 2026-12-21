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
const violations = [];
document.addEventListener('securitypolicyviolation', (e) => violations.push({ uri: e.blockedURI, directive: e.effectiveDirective }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const PROBES = [
  ['fetch() to the BSC RPC', () => fetch(RPC.bsc.url, { method: 'POST', body: '{}' }).catch(() => {})],
  ['XMLHttpRequest to the IP echo service', () => { const x = new XMLHttpRequest(); x.open('GET', ECHO); x.onerror = () => {}; x.send(); }],
  // Chrome raises no securitypolicyviolation event for a refused WebSocket, so this
  // one is judged by the result: a public BSC WebSocket endpoint that accepts
  // connections from any ordinary page must never reach "open" from here.
  ['WebSocket to a public BSC endpoint', () => new Promise((done) => {
    let w;
    try { w = new WebSocket(BSC_WS); } catch { done('refused'); return; }
    w.onopen = () => { w.close(); done('opened'); };
    w.onerror = () => done('refused');
    setTimeout(() => done('refused'), 5000);
  })],
  ['navigator.sendBeacon to the echo service', () => { try { navigator.sendBeacon(ECHO, 'x'); } catch {} }],
  ['image request to the echo service', () => { const i = new Image(); i.onerror = () => {}; i.src = ECHO; }],
];

$('probe').addEventListener('click', async () => {
  $('probe').disabled = true;
  const body = $('probes').tBodies[0];
  body.replaceChildren();
  let refused = 0;
  for (const [name, attempt] of PROBES) {
    const before = violations.length;
    let result;
    try { result = await attempt(); } catch {}
    await wait(400);
    const hit = violations.slice(before);
    const tr = el('tr');
    const td = el('td');
    if (hit.length) { refused++; td.append(el('span', 'pill mix', 'refused by the browser'), document.createTextNode(` ${hit[0].directive}`)); }
    else if (result === 'refused') { refused++; td.append(el('span', 'pill mix', 'refused by the browser'), document.createTextNode(' the connection never opened')); }
    else td.append(el('span', 'pill no', 'NOT refused'));
    tr.append(el('td', '', name), td);
    body.append(tr);
  }
  setStatus($('probe-status'), refused === PROBES.length ? 'ok' : 'bad', `${refused} of ${PROBES.length} attempts were refused before leaving the browser.`);
  $('probe').disabled = false;
});

// ---- start ----------------------------------------------------------------------
function lockDocument() {
  // A second policy can only narrow the first. From here the document cannot open
  // any connection; the tunnel worker keeps the permission it was created with.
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
    setStatus($('tunnel-status'), 'bad', `The tunnel did not open: ${String(e?.message ?? e).slice(0, 160)}`);
    return;
  }
  lockDocument();
  setStatus($('tunnel-status'), 'ok', `Tunnel ready in ${((performance.now() - t0) / 1000).toFixed(1)} s. The page is now locked.`);
  fact('This page may connect to', "nothing (connect-src 'none')");
  fact('The tunnel worker may connect to', 'the Nym API and Nym WebSocket gateways');
  fact('RPC hosts allowed directly', 'none');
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
