// The guard on its own, without any network: strict mode must refuse, and record, every way out.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dns from 'node:dns';
import https from 'node:https';
import { BLOCK_CODE, setPolicy, setPhase, getLedger } from '../src/guard.mjs';

setPolicy('strict', () => false);
setPhase('test');
const refusals = () => getLedger().filter((r) => r.blocked).length;

test('fetch is refused', async () => {
  const n = refusals();
  await assert.rejects(fetch('https://bsc-dataseed.bnbchain.org'), (e) => e.code === BLOCK_CODE);
  assert.equal(refusals(), n + 1);
});

test('https.get is refused at the socket', async () => {
  const n = refusals();
  const err = await new Promise((res) => { https.get('https://bsc-dataseed.bnbchain.org', () => res(null)).on('error', res); });
  assert.equal(err?.code, BLOCK_CODE);
  assert.ok(refusals() > n);
});

test('a raw TCP socket is refused', async () => {
  const err = await new Promise((res) => { net.connect(443, '1.1.1.1', () => res(null)).on('error', res); });
  assert.equal(err?.code, BLOCK_CODE);
});

test('dns.lookup is refused', async () => {
  const err = await new Promise((res) => { dns.lookup('bsc-dataseed.bnbchain.org', (e) => res(e)); });
  assert.equal(err?.code, BLOCK_CODE);
  await assert.rejects(dns.promises.lookup('bsc-dataseed.bnbchain.org'), (e) => e.code === BLOCK_CODE);
});

test('an allowed host passes the policy and is recorded as not blocked', async () => {
  setPolicy('strict', (rec) => rec.host === '127.0.0.1');
  const server = net.createServer((s) => s.end()).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  await new Promise((res, rej) => { net.connect(server.address().port, '127.0.0.1', res).on('error', rej); });
  server.close();
  const last = getLedger().filter((r) => r.kind === 'tcp').at(-1);
  assert.equal(last.host, '127.0.0.1');
  assert.equal(last.blocked, false);
});
