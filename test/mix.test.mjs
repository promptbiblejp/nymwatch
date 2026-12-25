// The parts of the tunnel module that can be checked without a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import util from 'node:util';
import dns from 'node:dns';
import http from 'node:http';
import { BLOCK_CODE, setPolicy, setPhase, getLedger, getCounts, cutConnections } from '../src/guard.mjs';
import { mixFetch, looksLikeDeadTunnel, roleOfDirectHost, inSdkContext, getTunnelInfo, MAX_GENERATIONS } from '../src/mix.mjs';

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
