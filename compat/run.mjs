// Real libraries, unchanged, under Nymwatch. Each case makes real requests to BNB
// Chain (or follows a real redirect) the way the library's own documentation shows,
// and the result is read from Nymwatch's ledger, not from what the case believes:
// how many requests went through the mixnet, how many attempts were refused, and
// whether anything at all was reached directly.
//
//   cd compat && npm install && npm run compat          (all cases, about two minutes)
//   npm run compat -- axios                             (cases whose name matches)
//
// Writes out/compat.json and out/compat.md (or to COMPAT_OUT).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nym = globalThis.nymwatch;
if (!nym) { console.error('Run this under Nymwatch: node --import ../src/register.mjs run.mjs'); process.exit(2); }
const RPC = 'https://bsc-dataseed.bnbchain.org';
const WHO = '0x8894E0a0c962CB723c1976a4421c95949bE2D4E3';
const ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E'; // PancakeSwap V2 router
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const REDIRECT = 'https://bnbchain.org/robots.txt'; // answers 301 to www.bnbchain.org
const NOT_FOUND = `${RPC}/no-such-page`;
const rpc = (method, params = []) => ({ jsonrpc: '2.0', id: 1, method, params });
const isHead = (n) => Number(n) > 100_000_000;
const isRobots = (t) => /user-agent|sitemap|disallow|allow/i.test(String(t));
const sane = (price) => price > 50 && price < 5000;
const ROUTER_ABI = [{ type: 'function', name: 'getAmountsOut', stateMutability: 'view', inputs: [{ name: 'amountIn', type: 'uint256' }, { name: 'path', type: 'address[]' }], outputs: [{ name: 'amounts', type: 'uint256[]' }] }];

// expect: 'mixnet' (must work, through the mixnet) or 'refused' (cannot be carried; must be refused, not leak)
const CASES = [
  ['ethers v6', 'block number, balance, PancakeSwap quote', 'mixnet', async () => {
    const { ethers } = await import('ethers6');
    const p = new ethers.JsonRpcProvider(RPC, 56, { staticNetwork: true });
    const n = await p.getBlockNumber(); const bal = await p.getBalance(WHO);
    const out = await new ethers.Contract(ROUTER, ['function getAmountsOut(uint256,address[]) view returns (uint256[])'], p).getAmountsOut(ethers.parseEther('1'), [WBNB, USDT]);
    return isHead(n) && bal >= 0n && sane(Number(ethers.formatUnits(out[1], 18)));
  }],
  ['ethers v6', 'six calls at once (sent as one batch)', 'mixnet', async () => {
    const { ethers } = await import('ethers6');
    const p = new ethers.JsonRpcProvider(RPC, 56, { staticNetwork: true });
    const r = await Promise.all([p.getBlockNumber(), p.getBalance(WHO), p.getTransactionCount(WHO), p.getCode(ROUTER), p.getFeeData(), p.getBlock('latest')]);
    return isHead(r[0]) && r[3].length > 100 && r[5]?.hash?.length === 66;
  }],
  ['ethers v6', 'a full block with its transactions (a large answer)', 'mixnet', async () => {
    const { ethers } = await import('ethers6');
    const b = await new ethers.JsonRpcProvider(RPC, 56, { staticNetwork: true }).getBlock('latest', true);
    return b.hash.length === 66 && Array.isArray(b.prefetchedTransactions);
  }],
  ['ethers v6', "the node's error for an unknown method reaches the caller", 'mixnet', async () => {
    const { ethers } = await import('ethers6');
    try { await new ethers.JsonRpcProvider(RPC, 56, { staticNetwork: true }).send('eth_noSuchMethod', []); return false; }
    catch (e) { return /not (exist|available|found|supported)|unsupported/i.test(JSON.stringify(e.error ?? e.message)); }
  }],
  ['ethers v5', 'block number and balance', 'mixnet', async () => {
    const { ethers } = await import('ethers5');
    const p = new ethers.providers.StaticJsonRpcProvider(RPC, 56);
    return isHead(await p.getBlockNumber()) && (await p.getBalance(WHO)).gte(0);
  }],
  ['ethers v5', 'four calls at once', 'mixnet', async () => {
    const { ethers } = await import('ethers5');
    const p = new ethers.providers.StaticJsonRpcProvider(RPC, 56);
    const r = await Promise.all([p.getBlockNumber(), p.getBalance(WHO), p.getGasPrice(), p.getCode(ROUTER)]);
    return isHead(r[0]) && r[2].gt(0) && r[3].length > 100;
  }],
  ['web3.js v4', 'block number, balance, chain id', 'mixnet', async () => {
    const { Web3 } = await import('web3');
    const w = new Web3(RPC);
    return isHead(await w.eth.getBlockNumber()) && (await w.eth.getBalance(WHO)) >= 0n && (await w.eth.getChainId()) === 56n;
  }],
  ['web3.js v4', 'contract read: PancakeSwap quote', 'mixnet', async () => {
    const { Web3 } = await import('web3');
    const out = await new (new Web3(RPC)).eth.Contract(ROUTER_ABI, ROUTER).methods.getAmountsOut('1000000000000000000', [WBNB, USDT]).call();
    return sane(Number(out[1]) / 1e18);
  }],
  ['web3.js v4', 'BatchRequest', 'mixnet', async () => {
    const { Web3 } = await import('web3');
    const batch = new (new Web3(RPC)).BatchRequest();
    const a = batch.add({ jsonrpc: '2.0', id: 11, method: 'eth_blockNumber', params: [] });
    const b = batch.add({ jsonrpc: '2.0', id: 12, method: 'eth_chainId', params: [] });
    await batch.execute();
    return isHead(parseInt(await a, 16)) && (await b) === '0x38';
  }],
  ['axios', 'POST a JSON-RPC call', 'mixnet', async () => {
    const axios = (await import('axios')).default;
    const r = await axios.post(RPC, rpc('eth_chainId'));
    return r.status === 200 && r.data.result === '0x38';
  }],
  ['axios', 'five requests at once, each gets its own answer', 'mixnet', async () => {
    const axios = (await import('axios')).default;
    const r = await Promise.all([1, 2, 3, 4, 5].map((id) => axios.post(RPC, { ...rpc('eth_chainId'), id })));
    return r.every((x, i) => x.data.result === '0x38' && x.data.id === i + 1);
  }],
  ['axios', 'follows a redirect', 'mixnet', async () => {
    const axios = (await import('axios')).default;
    const r = await axios.get(REDIRECT);
    return r.status === 200 && isRobots(r.data);
  }],
  ['axios', 'a 404 is an error with a readable status', 'mixnet', async () => {
    const axios = (await import('axios')).default;
    try { await axios.get(NOT_FOUND); return false; } catch (e) { return e.response?.status === 404; }
  }],
  ['axios', 'a 50 ms timeout is reported as a timeout', 'mixnet', async () => {
    const axios = (await import('axios')).default;
    try { await axios.post(RPC, rpc('eth_chainId'), { timeout: 50 }); return false; } catch (e) { return e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT'; }
  }],
  ['axios', 'AbortController cancels the request', 'mixnet', async () => {
    const axios = (await import('axios')).default;
    const ac = new AbortController(); setTimeout(() => ac.abort(), 30);
    try { await axios.post(RPC, rpc('eth_chainId'), { signal: ac.signal }); return false; } catch (e) { return e.code === 'ERR_CANCELED'; }
  }],
  ['axios', 'responseType: stream', 'mixnet', async () => {
    const axios = (await import('axios')).default;
    const r = await axios.post(RPC, rpc('eth_chainId'), { responseType: 'stream' });
    let text = ''; for await (const chunk of r.data) text += chunk;
    return JSON.parse(text).result === '0x38';
  }],
  ['node-fetch v3', 'POST a JSON-RPC call', 'mixnet', async () => {
    const fetch = (await import('node-fetch')).default;
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rpc('eth_blockNumber')) });
    return r.status === 200 && isHead(parseInt((await r.json()).result, 16));
  }],
  ['node-fetch v3', 'follows a redirect', 'mixnet', async () => {
    const fetch = (await import('node-fetch')).default;
    const r = await fetch(REDIRECT);
    return r.status === 200 && r.redirected === true && isRobots(await r.text());
  }],
  ['node-fetch v3', 'AbortController cancels the request', 'mixnet', async () => {
    const fetch = (await import('node-fetch')).default;
    const ac = new AbortController(); setTimeout(() => ac.abort(), 30);
    try { await fetch(RPC, { method: 'POST', body: JSON.stringify(rpc('eth_chainId')), signal: ac.signal }); return false; } catch (e) { return e.name === 'AbortError'; }
  }],
  ['cross-fetch', 'POST a JSON-RPC call', 'mixnet', async () => {
    const fetch = (await import('cross-fetch')).default;
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rpc('eth_chainId')) });
    return r.status === 200 && (await r.json()).result === '0x38';
  }],
  ['got', 'POST a JSON-RPC call', 'mixnet', async () => {
    const got = (await import('got')).default;
    return (await got.post(RPC, { json: rpc('eth_chainId'), retry: { limit: 0 } }).json()).result === '0x38';
  }],
  ['got', 'follows a redirect, with a request timeout set', 'mixnet', async () => {
    const got = (await import('got')).default;
    const r = await got(REDIRECT, { timeout: { request: 120_000 }, retry: { limit: 0 } });
    return r.statusCode === 200 && isRobots(r.body) && r.redirectUrls.length === 1;
  }],
  ['got', 'a 404 is an error with a readable status', 'mixnet', async () => {
    const got = (await import('got')).default;
    try { await got(NOT_FOUND, { retry: { limit: 0 } }); return false; } catch (e) { return e.response?.statusCode === 404; }
  }],
  ['ky', 'POST a JSON-RPC call (ky uses fetch)', 'mixnet', async () => {
    const ky = (await import('ky')).default;
    return (await ky.post(RPC, { json: rpc('eth_chainId'), timeout: 120_000, retry: 0 }).json()).result === '0x38';
  }],
  ['superagent', 'POST a JSON-RPC call', 'mixnet', async () => {
    const superagent = (await import('superagent')).default;
    const r = await superagent.post(RPC).send(rpc('eth_chainId'));
    return r.status === 200 && r.body.result === '0x38';
  }],
  ['superagent', 'follows a redirect, with a query string', 'mixnet', async () => {
    const superagent = (await import('superagent')).default;
    const r = await superagent.get(REDIRECT).query({ from: 'nymwatch' });
    return r.status === 200 && isRobots(r.text) && r.redirects.length === 1;
  }],
  ['superagent', 'a 404 is an error with a readable status', 'mixnet', async () => {
    const superagent = (await import('superagent')).default;
    try { await superagent.get(NOT_FOUND); return false; } catch (e) { return e.status === 404; }
  }],
  ...[['undici 7', 'undici'], ['undici 6', 'undici6'], ['undici 5', 'undici5']].flatMap(([label, pkg]) => {
    const lib = async () => { const m = await import(pkg); return m.request ? m : m.default; };
    const post = (method, params) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rpc(method, params)) });
    return [
      [label, 'request(): the chain id', 'mixnet', async () => {
        const { request } = await lib();
        const r = await request(RPC, post('eth_chainId'));
        return r.statusCode === 200 && (await r.body.json()).result === '0x38';
      }],
      [label, 'request(): six calls at once', 'mixnet', async () => {
        const { request } = await lib();
        const call = async (method, params) => (await (await request(RPC, post(method, params))).body.json()).result;
        const [head, gas, balance, nonce, chain, code] = await Promise.all([call('eth_blockNumber'), call('eth_gasPrice'), call('eth_getBalance', [WHO, 'latest']),
          call('eth_getTransactionCount', [WHO, 'latest']), call('eth_chainId'), call('eth_getCode', [ROUTER, 'latest'])]);
        return isHead(head) && BigInt(gas) > 0n && BigInt(balance) >= 0n && Number(nonce) >= 0 && chain === '0x38' && code.length > 100;
      }],
      [label, 'its own fetch(): the latest block', 'mixnet', async () => {
        const { fetch } = await lib();
        const r = await fetch(RPC, post('eth_getBlockByNumber', ['latest', false]));
        const block = (await r.json()).result;
        return r.ok && isHead(block.number) && block.transactions.length >= 0;
      }],
      [label, 'stream(): an answer written to a stream', 'mixnet', async () => {
        const { stream } = await lib();
        const { Writable } = await import('node:stream');
        const parts = [];
        await stream(RPC, post('eth_blockNumber'), () => new Writable({ write(chunk, enc, done) { parts.push(chunk); done(); } }));
        return isHead(JSON.parse(Buffer.concat(parts).toString()).result);
      }],
      // Each undici has its own way to follow a redirect: 5 has the maxRedirections option, 7 has the interceptor, 6 has both.
      ...(pkg === 'undici5' ? [] : [[label, 'follows a redirect with its redirect interceptor', 'mixnet', async () => {
        const { request, getGlobalDispatcher, interceptors } = await lib();
        const r = await request(REDIRECT, { dispatcher: getGlobalDispatcher().compose(interceptors.redirect({ maxRedirections: 3 })) });
        return r.statusCode === 200 && isRobots(await r.body.text());
      }]]),
      ...(pkg === 'undici' ? [] : [[label, 'follows a redirect with its maxRedirections option', 'mixnet', async () => {
        const { request } = await lib();
        const r = await request(REDIRECT, { maxRedirections: 3 });
        return r.statusCode === 200 && isRobots(await r.body.text());
      }]]),
      [label, 'a 404 is an answer with a readable status', 'mixnet', async () => {
        const { request } = await lib();
        const r = await request(NOT_FOUND);
        await r.body.dump();
        return r.statusCode === 404;
      }],
      [label, 'an Agent of its own: opens its own TLS socket', 'refused', async () => {
        const { request, Agent } = await lib();
        const r = await request(RPC, { ...post('eth_chainId'), dispatcher: new Agent() });
        return (await r.body.json()).result === '0x38';
      }],
    ];
  }),
  ['ws', 'a WebSocket to a BNB Chain node', 'refused', async () => {
    const WebSocket = (await import('ws')).default;
    return await new Promise((resolve, reject) => {
      const ws = new WebSocket('wss://bsc-rpc.publicnode.com');
      ws.on('open', () => { ws.close(); resolve(true); });
      ws.on('error', reject);
    });
  }],
];

const snapshot = () => {
  const s = nym.summarize();
  return {
    through: s.throughMixnet.reduce((n, d) => n + d.requests, 0),
    via: Object.fromEntries(['fetch', 'node:http', 'node:https', 'undici'].map((v) => [v, s.throughMixnet.reduce((n, d) => n + (d.requestsByVia?.[v] ?? 0), 0)])),
    refused: s.verdict.refusedAttempts,
    unexpected: s.directConnections.filter((d) => d.role !== 'nym-api' && d.role !== 'entry-gateway').map((d) => `${d.kind} ${d.host}`),
    reopenings: s.recoveries.length,
  };
};
const only = new RegExp(process.argv[2] ?? '.', 'i');
const rows = [];
for (const [library, what, expect, run] of CASES) {
  if (!only.test(`${library} ${what}`)) continue;
  const before = snapshot(); const t0 = Date.now();
  let worked = false; let error = null; let timer;
  try { worked = (await Promise.race([run(), new Promise((_, rej) => { timer = setTimeout(rej, 150_000, new Error('no result in 150 s')); })])) === true; }
  catch (e) { error = `${e.code ?? e.cause?.code ?? e.name ?? ''} ${String(e.shortMessage ?? e.message).slice(0, 120)}`.trim(); }
  clearTimeout(timer);
  const after = snapshot();
  const through = after.through - before.through; const refused = after.refused - before.refused;
  const direct = after.unexpected.filter((x) => !before.unexpected.includes(x));
  const via = Object.keys(after.via).filter((v) => after.via[v] > before.via[v]);
  let outcome;
  if (direct.length) outcome = 'LEAK';
  else if (expect === 'mixnet') outcome = worked && through > 0 ? 'through the mixnet' : 'FAILED';
  else outcome = !worked && refused > 0 && through === 0 ? 'refused, nothing left directly' : 'FAILED';
  rows.push({ library, what, expect, outcome, requestsThroughMixnet: through, via, refusedAttempts: refused, directToAnythingButNym: direct, tunnelReopened: after.reopenings - before.reopenings, ms: Date.now() - t0, error: outcome === 'FAILED' || outcome === 'LEAK' ? error ?? 'the check did not hold' : null });
  console.log(`${outcome.padEnd(30)} ${library}: ${what} (${through} through, ${refused} refused, ${Date.now() - t0} ms)${rows.at(-1).error ? ` - ${rows.at(-1).error}` : ''}`);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const versions = {};
for (const name of ['ethers6', 'ethers5', 'web3', 'axios', 'node-fetch', 'cross-fetch', 'got', 'ky', 'superagent', 'undici', 'undici6', 'undici5', 'ws']) {
  try { versions[name] = JSON.parse(fs.readFileSync(path.join(here, 'node_modules', name, 'package.json'), 'utf8')).version; } catch { versions[name] = null; }
}
const carried = rows.filter((r) => r.expect === 'mixnet'); const cannot = rows.filter((r) => r.expect === 'refused');
const result = {
  tool: 'nymwatch/compat', generatedAt: new Date().toISOString(), node: process.version, bridge: process.env.NYMWATCH_BRIDGE !== '0', versions,
  totals: { cases: rows.length, throughMixnet: carried.filter((r) => r.outcome === 'through the mixnet').length, ofCarriable: carried.length,
    refusedAsExpected: cannot.filter((r) => r.outcome.startsWith('refused')).length, ofNotCarriable: cannot.length,
    failed: rows.filter((r) => r.outcome === 'FAILED').length, leaks: rows.filter((r) => r.outcome === 'LEAK').length },
  rows,
};
const md = [
  '# Real libraries under Nymwatch', '',
  `Generated by \`npm run compat\` in \`compat/\` on ${result.generatedAt} (Node ${result.node}). Each library is used the way its own documentation shows, with no Nymwatch code in the case, against BNB Smart Chain mainnet. The columns are read from Nymwatch's ledger after each case.`, '',
  `**${result.totals.throughMixnet} of ${result.totals.ofCarriable}** cases that use HTTP worked through the mixnet. **${result.totals.refusedAsExpected} of ${result.totals.ofNotCarriable}** cases that open their own socket were refused. Connections to anything but Nym: **${result.totals.leaks}**.`, '',
  `Versions: ${Object.entries(versions).map(([k, v]) => `${k.replace('ethers6', 'ethers').replace('ethers5', 'ethers').replace(/^undici[65]$/, 'undici')} ${v}`).join(', ')}.`, '',
  '| Library | What it did | Outcome | Requests through the mixnet | Came in as | Refused | Time |', '| --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.library} | ${r.what} | ${r.outcome === 'FAILED' || r.outcome === 'LEAK' ? `**${r.outcome}**: ${r.error}` : r.outcome} | ${r.requestsThroughMixnet} | ${r.via.map((v) => `\`${v}\``).join(', ') || '-'} | ${r.refusedAttempts} | ${r.ms} ms |`), '',
  'A timeout or an abort still counts one request through the mixnet: the request had already been handed to the tunnel when the caller gave up, and the answer was discarded.', '',
];
const out = process.env.COMPAT_OUT ?? path.join(here, '..', 'out');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'compat.json'), JSON.stringify(result, null, 2));
fs.writeFileSync(path.join(out, 'compat.md'), md.join('\n'));
console.log(`\n${result.totals.throughMixnet}/${result.totals.ofCarriable} through the mixnet, ${result.totals.refusedAsExpected}/${result.totals.ofNotCarriable} refused as expected, ${result.totals.failed} failed, ${result.totals.leaks} leak(s). Written to ${out}`);
process.exitCode = result.totals.failed || result.totals.leaks ? 1 : 0;
setTimeout(() => process.exit(), 500);
