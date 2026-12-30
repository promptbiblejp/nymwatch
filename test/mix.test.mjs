// The parts of the tunnel module that can be checked without a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import util from 'node:util';
import dns from 'node:dns';
import http from 'node:http';
import { BLOCK_CODE, setPolicy, setPhase, getLedger, getCounts, cutConnections } from '../src/guard.mjs';
import { mixFetch, looksLikeDeadTunnel, roleOfDirectHost, inSdkContext, getTunnelInfo, MAX_GENERATIONS, awaitAnswer, SLOW_ANSWER, rpcOf, answersElsewhere, watchElsewhere, mayBeTheServer, HOST_UNREACHABLE } from '../src/mix.mjs';

setPhase('test');

test('mixFetch refuses to work before the tunnel is open, for a string, a URL and a Request', async () => {
  for (const input of ['https://example.com', new URL('https://example.com'), new Request('https://example.com')]) {
    await assert.rejects(mixFetch(input), /tunnel is not open/);
  }
  assert.equal(getTunnelInfo(), null);
});
test('silence and tunnel errors count as a dead tunnel', () => {
  assert.ok(looksLikeDeadTunnel(Object.assign(new Error('x'), { code: 'ENYMWATCH_TUNNEL_TIMEOUT' })));
  for (const m of ['operation timed out', 'tunnel error: tunnel not ready: Shutdown', 'tunnel shut down']) assert.ok(looksLikeDeadTunnel(new Error(m)), m);
});
test('a badly built request or an answer from the server does not count as a dead tunnel', () => {
  for (const m of ['Request with GET/HEAD method cannot have body', 'Invalid URL', 'unexpected token in JSON']) assert.ok(!looksLikeDeadTunnel(new Error(m)), m);
});
test('ordinary code is not in the SDK context', () => { assert.equal(inSdkContext(), false); });
test('a host nobody vouched for is UNEXPECTED; the Nym API is the Nym API', () => {
  assert.equal(roleOfDirectHost('validator.nymtech.net'), 'nym-api');
  assert.equal(roleOfDirectHost('bsc-dataseed.bnbchain.org'), 'UNEXPECTED');
});
test('the cap on reopenings is a small number', () => { assert.ok(MAX_GENERATIONS >= 10 && MAX_GENERATIONS <= 50); });
test('util.promisify(setTimeout) still works after the timers are wrapped', async () => {
  assert.equal(await util.promisify(setTimeout)(5, 'done'), 'done');
});
test('timers made by ordinary code still keep their reference', () => {
  const t = setTimeout(() => {}, 10_000);
  assert.equal(t.hasRef(), true);
  clearTimeout(t);
});
test('util.promisify(dns.lookup) keeps its shape when allowed', async () => {
  setPolicy('strict', (rec) => rec.host === 'localhost');
  const out = await util.promisify(dns.lookup)('localhost');
  assert.equal(typeof out.address, 'string');
  assert.equal(typeof out.family, 'number');
});
test('util.promisify(dns.lookup) is refused when not allowed (the side door is guarded)', async () => {
  setPolicy('strict', () => false);
  const n = getCounts().refused;
  await assert.rejects(util.promisify(dns.lookup)('bsc-dataseed.bnbchain.org'), (e) => e.code === BLOCK_CODE);
  assert.equal(getCounts().refused, n + 1);
});
test('a keep-alive connection opened before the lock is closed by cutConnections and cannot be reused', async () => {
  setPolicy('observe');
  const server = http.createServer((req, res) => res.end('ok')).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const agent = new http.Agent({ keepAlive: true });
  const get = () => new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: server.address().port, agent }, (r) => { r.resume(); r.on('end', () => res('answered')); }).on('error', rej); });
  assert.equal(await get(), 'answered');
  setPolicy('strict', () => false);
  assert.ok(cutConnections() >= 1);
  await assert.rejects(get(), (e) => e.code === BLOCK_CODE);
  agent.destroy(); server.close();
});
test('when the ledger holds only refusals, the newest allowed event is still kept', async () => {
  setPolicy('strict', () => false);
  for (let i = 0; i < 20_010; i++) await fetch('https://bsc-dataseed.bnbchain.org').catch(() => {});
  setPolicy('strict', (rec) => rec.host === 'localhost');
  await dns.promises.lookup('localhost');
  const tail = getLedger().at(-1);
  assert.deepEqual([tail.kind, tail.host, tail.blocked], ['dns', 'localhost', false]);
  assert.ok(getLedger().length <= 20_000);
  assert.ok(getCounts().dropped > 0);
  setPolicy('strict', () => false);
});

// A slow answer is not a dead tunnel.
const after = (ms, value) => new Promise((r) => setTimeout(r, ms, value));
test('an answer inside the timeout is returned, and an error from the tunnel is passed on, without a probe', async () => {
  let probes = 0; const probe = async () => { probes++; return true; };
  assert.equal(await awaitAnswer(after(5, 'ok'), { timeoutMs: 200, probe }), 'ok');
  await assert.rejects(awaitAnswer(Promise.reject(new Error('tunnel error: boom')), { timeoutMs: 200, probe }), /boom/);
  assert.equal(probes, 0);
});
test('silence with no probe, a probe that says dead, or a probe that throws is a dead tunnel', async () => {
  for (const probe of [null, async () => false, async () => { throw new Error('x'); }]) {
    const err = await awaitAnswer(new Promise(() => {}), { timeoutMs: 15, probe }).catch((e) => e);
    assert.equal(err.code, 'ENYMWATCH_TUNNEL_TIMEOUT');
    assert.ok(looksLikeDeadTunnel(err));
  }
});
test('a slow answer is waited for when the probe says the tunnel is alive', async () => {
  let probes = 0; const slow = [];
  const value = await awaitAnswer(after(90, 'large answer'), { timeoutMs: 20, probe: async () => { probes++; return true; }, onSlow: (ms) => slow.push(ms) });
  assert.equal(value, 'large answer');
  assert.ok(probes >= 2 && probes <= 5, String(probes));
  assert.equal(slow.length, probes);
});
test('an answer that arrives while the probe is out is returned', async () => {
  assert.equal(await awaitAnswer(after(30, 'just in time'), { timeoutMs: 20, probe: () => after(500, false) }), 'just in time');
});
test('past the cap, a working tunnel gives a slow-answer error that does not cause a reopening', async () => {
  const err = await awaitAnswer(new Promise(() => {}), { timeoutMs: 10, maxWaitMs: 35, probe: async () => true }).catch((e) => e);
  assert.equal(err.code, SLOW_ANSWER);
  assert.equal(looksLikeDeadTunnel(err), false);
  assert.match(err.message, /NYMWATCH_MAX_WAIT_MS/);
});

// ---- which requests are JSON-RPC (and so may be sent again after the tunnel is reopened) ----

const CALL = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [] });
const BATCH = JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'eth_chainId' }, { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber' }]);

test('a JSON-RPC body in init is recognised: a string, bytes, and a batch', async () => {
  assert.deepEqual(await rpcOf('https://rpc.example/', CALL), ['eth_getBalance']);
  assert.deepEqual(await rpcOf('https://rpc.example/', new TextEncoder().encode(CALL)), ['eth_getBalance']);
  assert.deepEqual(await rpcOf('https://rpc.example/', BATCH), ['eth_chainId', 'eth_blockNumber']);
});

test('a JSON-RPC body inside a Request object is recognised, and the Request can still be sent', async () => {
  const req = new Request('https://rpc.example/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: CALL });
  assert.deepEqual(await rpcOf(req, undefined), ['eth_getBalance']);
  // Reading it must not use the original up: the request is sent after this.
  assert.equal(req.bodyUsed, false);
  assert.equal(await req.clone().text(), CALL);
  assert.deepEqual(await rpcOf(req, undefined), ['eth_getBalance']);
  assert.deepEqual(await rpcOf(new Request('https://rpc.example/', { method: 'POST', body: BATCH }), undefined), ['eth_chainId', 'eth_blockNumber']);
});

test('init.body wins over the body of the Request, as in fetch itself', async () => {
  const req = new Request('https://rpc.example/', { method: 'POST', body: CALL });
  assert.deepEqual(await rpcOf(req, BATCH), ['eth_chainId', 'eth_blockNumber']);
});

test('requests that are not JSON-RPC give an empty list and are never read twice', async () => {
  assert.deepEqual(await rpcOf('https://example.com/', undefined), []);
  assert.deepEqual(await rpcOf(new Request('https://example.com/'), undefined), []);
  assert.deepEqual(await rpcOf(new Request('https://example.com/', { method: 'POST', body: 'name=a&amount=5' }), undefined), []);
  assert.deepEqual(await rpcOf(new Request('https://example.com/', { method: 'POST', body: '{"amount":5}' }), undefined), []);
  assert.deepEqual(await rpcOf('https://example.com/', 'not json'), []);
  assert.deepEqual(await rpcOf('https://example.com/', new FormData()), []);
  assert.deepEqual(await rpcOf(null, undefined), []);
  // A Request whose body was already read cannot be copied: say "not JSON-RPC", do not throw.
  const used = new Request('https://rpc.example/', { method: 'POST', body: CALL });
  await used.text();
  assert.deepEqual(await rpcOf(used, undefined), []);
});

// One server that does not answer is not a dead tunnel, if another server answers.
test('another server that answers shows the tunnel is alive', async () => {
  const asked = [];
  const alive = await answersElsewhere('https://down.example', ['https://a.example', 'https://down.example', 'https://b.example'], async (o) => { asked.push(o); return o === 'https://a.example'; });
  assert.equal(alive, true); // one answer is enough, the other may fail
  assert.deepEqual(asked.sort(), ['https://a.example', 'https://b.example']); // the silent server itself is never asked
});
test('with no other server known, or none answering, the tunnel is not called alive', async () => {
  assert.equal(await answersElsewhere('https://down.example', [], async () => true), false);
  assert.equal(await answersElsewhere('https://down.example', ['https://down.example'], async () => true), false);
  assert.equal(await answersElsewhere('https://down.example', ['https://a.example', 'https://b.example'], async () => false), false);
  assert.equal(await answersElsewhere('https://down.example', ['https://a.example'], async () => { throw new Error('tunnel shut down'); }), false);
  assert.equal(await answersElsewhere('https://down.example', ['https://a.example'], () => { throw new Error('thrown at once'); }), false);
});
test('at most the two most recent other servers are asked', async () => {
  const asked = [];
  await answersElsewhere('https://x.example', ['https://1.example', 'https://2.example', 'https://3.example', 'https://x.example'], async (o) => { asked.push(o); return false; });
  assert.deepEqual(asked.sort(), ['https://2.example', 'https://3.example']);
});
test('the first answer decides: a slow second server is not waited for', async () => {
  const t0 = Date.now();
  const alive = await answersElsewhere('https://x.example', ['https://slow.example', 'https://fast.example'], (o) => (o === 'https://fast.example' ? true : new Promise(() => {})));
  assert.equal(alive, true);
  assert.ok(Date.now() - t0 < 500);
});
test('an unreachable server is not taken for a dead tunnel, whatever its message says', () => {
  assert.equal(looksLikeDeadTunnel(Object.assign(new Error('the tunnel timed out'), { code: HOST_UNREACHABLE })), false);
  assert.ok(looksLikeDeadTunnel(new Error('IO error: connect attempt timed out'))); // still a reason to look, before the other server is asked
});
test('silence or a connection that timed out may be the server; an error that names the tunnel is not', () => {
  assert.ok(mayBeTheServer(Object.assign(new Error('x'), { code: 'ENYMWATCH_TUNNEL_TIMEOUT' })));
  assert.ok(mayBeTheServer(new Error('IO error: connect attempt timed out')));
  for (const m of ['tunnel shut down', 'tunnel error: tunnel not ready: Shutdown', 'the tunnel timed out', 'disconnected', 'Invalid URL']) assert.equal(mayBeTheServer(new Error(m)), false, m);
});
test('the other server is asked after the wait, once, and never when the request finished first', async () => {
  let asks = 0;
  const w = watchElsewhere('https://x.example', 20, async () => { asks++; return true; });
  assert.equal(asks, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(asks, 1);
  assert.equal(await w.result(), true);
  assert.equal(await w.result(), true);
  assert.equal(asks, 1);
  let asks2 = 0;
  const w2 = watchElsewhere('https://x.example', 20, async () => { asks2++; return true; });
  w2.cancel();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(asks2, 0);
});
test('the result can be wanted before the wait is over, and a failing question counts as no', async () => {
  let asks = 0;
  const w = watchElsewhere('https://x.example', 10_000, async () => { asks++; return true; });
  assert.equal(await w.result(), true);
  assert.equal(asks, 1);
  assert.equal(await watchElsewhere('https://x.example', 10_000, async () => { throw new Error('no'); }).result(), false);
});
