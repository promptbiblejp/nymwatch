// The guard on its own, without any network: strict mode must refuse, and record, every way out.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import dgram from 'node:dgram';
import dns, { lookup as namedLookup, resolve4 as namedResolve4 } from 'node:dns';
import cp, { spawn as namedSpawn, spawnSync as namedSpawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { BLOCK_CODE, setPolicy, setPhase, getLedger, getCounts, cutConnections, getMode, getPhase } from '../src/guard.mjs';

const HOST = 'bsc-dataseed.bnbchain.org';
const strict = () => { setPolicy('strict', () => false); setPhase('test'); };
const refusals = () => getCounts().refused;
const last = () => getLedger().at(-1);
const viaCallback = (fn) => new Promise((res) => fn((e) => res(e)));
const socketError = (make) => new Promise((res) => { make(() => res(null)).on('error', res); });
const isBlock = (e) => e?.code === BLOCK_CODE;
strict();

// ---- HTTP and friends -------------------------------------------------------
test('fetch with a string is refused and recorded with its path', async () => {
  const n = refusals();
  await assert.rejects(fetch(`https://${HOST}/some/path`), isBlock);
  assert.equal(refusals(), n + 1);
  assert.deepEqual([last().kind, last().host, last().port, last().path, last().blocked], ['fetch', HOST, 443, '/some/path', true]);
});
test('fetch with a URL object is refused', async () => { await assert.rejects(fetch(new URL(`https://${HOST}`)), isBlock); });
test('fetch with a Request object is refused', async () => { await assert.rejects(fetch(new Request(`https://${HOST}`)), isBlock); });
test('fetch over plain http is refused on port 80', async () => {
  await assert.rejects(fetch(`http://${HOST}`), isBlock);
  assert.equal(last().port, 80);
});
test('fetch to an explicit port records that port', async () => {
  await assert.rejects(fetch(`https://${HOST}:8443/`), isBlock);
  assert.equal(last().port, 8443);
});
test('fetch of a data: URL never leaves and is not counted', async () => {
  const n = getCounts().events;
  const res = await fetch('data:text/plain,ok');
  assert.equal(await res.text(), 'ok');
  assert.equal(getCounts().events, n);
});
test('https.get is refused at the socket', async () => {
  const n = refusals();
  const err = await new Promise((res) => { https.get(`https://${HOST}`, () => res(null)).on('error', res); });
  assert.ok(isBlock(err));
  assert.ok(refusals() > n);
});
test('http.get is refused at the socket', async () => {
  const err = await new Promise((res) => { http.get(`http://${HOST}`, () => res(null)).on('error', res); });
  assert.ok(isBlock(err));
});
test('https.request with an options object is refused', async () => {
  const err = await new Promise((res) => { const r = https.request({ host: HOST, port: 443, method: 'POST' }, () => res(null)); r.on('error', res); r.end('{}'); });
  assert.ok(isBlock(err));
});
test('an https.Agent of its own does not get around the guard', async () => {
  const agent = new https.Agent({ keepAlive: true });
  const err = await new Promise((res) => { https.get(`https://${HOST}`, { agent }, () => res(null)).on('error', res); });
  agent.destroy();
  assert.ok(isBlock(err));
});
test('http2.connect is refused', async () => {
  const n = refusals();
  const err = await new Promise((res) => { http2.connect(`https://${HOST}`).on('error', res).on('connect', () => res(null)); });
  assert.ok(isBlock(err) || isBlock(err?.cause), String(err));
  assert.ok(refusals() > n);
});
test('WebSocket is refused and never opens', async () => {
  const n = refusals();
  const opened = await new Promise((res) => { const w = new WebSocket(`wss://${HOST}`); w.onopen = () => res(true); w.onerror = () => res(false); });
  assert.equal(opened, false);
  assert.ok(refusals() > n);
});

// ---- TCP --------------------------------------------------------------------
test('a raw TCP socket to an IPv4 address is refused', async () => {
  assert.ok(isBlock(await socketError((ok) => net.connect(443, '1.1.1.1', ok))));
  assert.deepEqual([last().kind, last().host, last().port], ['tcp', '1.1.1.1', 443]);
});
test('a raw TCP socket to an IPv6 address is refused', async () => {
  assert.ok(isBlock(await socketError((ok) => net.connect(443, '2606:4700:4700::1111', ok))));
});
test('net.connect with an options object is refused', async () => {
  assert.ok(isBlock(await socketError((ok) => net.connect({ host: HOST, port: 8545 }, ok))));
  assert.equal(last().port, 8545);
});
test('net.createConnection is refused', async () => {
  assert.ok(isBlock(await socketError((ok) => net.createConnection(443, HOST, ok))));
});
test('new net.Socket().connect is refused', async () => {
  assert.ok(isBlock(await new Promise((res) => { const s = new net.Socket(); s.on('error', res); s.connect(443, HOST, () => res(null)); })));
});
test('tls.connect is refused', async () => {
  assert.ok(isBlock(await socketError((ok) => tls.connect({ host: HOST, port: 443, servername: HOST }, ok))));
});
test('a connection to localhost is refused too when the policy says so', async () => {
  assert.ok(isBlock(await socketError((ok) => net.connect(9, '127.0.0.1', ok))));
});
test('a named pipe or unix socket path is refused', async () => {
  assert.ok(isBlock(await socketError((ok) => net.connect({ path: '\\\\.\\pipe\\nymwatch-test' }, ok))));
  assert.equal(last().host, null);
});

// ---- UDP --------------------------------------------------------------------
test('a UDP datagram is refused (port, address form)', async () => {
  const s = dgram.createSocket('udp4');
  const err = await viaCallback((done) => s.send(Buffer.from('x'), 53, '1.1.1.1', done));
  s.close();
  assert.ok(isBlock(err));
  assert.deepEqual([last().kind, last().host, last().port], ['udp', '1.1.1.1', 53]);
});
test('a UDP datagram is refused (offset, length form)', async () => {
  const s = dgram.createSocket('udp4');
  const err = await viaCallback((done) => s.send(Buffer.from('hello'), 0, 5, 3478, '8.8.8.8', done));
  s.close();
  assert.ok(isBlock(err));
  assert.deepEqual([last().host, last().port], ['8.8.8.8', 3478]);
});
test('a UDP datagram without a callback raises an error event instead of leaving', async () => {
  const s = dgram.createSocket('udp4');
  const err = await new Promise((res) => { s.on('error', res); s.send(Buffer.from('x'), 53, '1.1.1.1'); });
  s.close();
  assert.ok(isBlock(err));
});
test('UDP connect is refused', async () => {
  const s = dgram.createSocket('udp4');
  s.on('error', () => {});
  const err = await viaCallback((done) => s.connect(53, '1.1.1.1', done));
  try { s.close(); } catch {}
  assert.ok(isBlock(err));
});
test('an IPv6 UDP datagram is refused', async () => {
  const s = dgram.createSocket('udp6');
  const err = await viaCallback((done) => s.send(Buffer.from('x'), 53, '2606:4700:4700::1111', done));
  s.close();
  assert.ok(isBlock(err));
});

// ---- DNS --------------------------------------------------------------------
test('dns.lookup is refused, callback and promise form', async () => {
  assert.ok(isBlock(await viaCallback((done) => dns.lookup(HOST, done))));
  await assert.rejects(dns.promises.lookup(HOST), isBlock);
});
test('a named import of lookup is refused (the module snapshot is refreshed)', async () => {
  assert.ok(isBlock(await viaCallback((done) => namedLookup(HOST, done))));
});
test('a named import of resolve4 is refused', async () => {
  assert.ok(isBlock(await viaCallback((done) => namedResolve4(HOST, done))));
});
for (const call of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNs', 'resolveSrv', 'resolveTxt', 'resolveCaa', 'resolveSoa', 'resolvePtr', 'resolveNaptr', 'reverse']) {
  test(`dns.${call} is refused, callback and promise form`, async () => {
    const arg = call === 'reverse' ? '1.1.1.1' : HOST;
    assert.ok(isBlock(await viaCallback((done) => dns[call](arg, done))));
    await assert.rejects(dns.promises[call](arg), isBlock);
    assert.equal(last().call, call);
  });
}
test('a Resolver object pointed at another server is refused', async () => {
  const r = new dns.Resolver();
  r.setServers(['8.8.8.8']);
  assert.ok(isBlock(await viaCallback((done) => r.resolve4(HOST, done))));
});
test('a promises Resolver object is refused', async () => {
  await assert.rejects(new dns.promises.Resolver().resolveTxt(HOST), isBlock);
});
test('dns.lookupService is refused', async () => {
  assert.ok(isBlock(await viaCallback((done) => dns.lookupService('1.1.1.1', 443, done))));
});

// ---- processes, workers, native code ---------------------------------------
test('spawn is refused and the command is recorded', () => {
  assert.throws(() => cp.spawn('curl', ['https://example.com']), isBlock);
  assert.equal(last().kind, 'process');
  assert.match(last().command, /^curl https:\/\/example\.com/);
});
test('a named import of spawn is refused', () => { assert.throws(() => namedSpawn('curl', ['https://example.com']), isBlock); });
test('exec is refused', () => { assert.throws(() => cp.exec('curl https://example.com'), isBlock); });
test('execFile is refused', () => { assert.throws(() => cp.execFile('curl', ['https://example.com']), isBlock); });
test('fork is refused', () => { assert.throws(() => cp.fork('whatever.mjs'), isBlock); });
test('spawnSync, named and not, is refused', () => {
  assert.throws(() => cp.spawnSync('curl', ['https://example.com']), isBlock);
  assert.throws(() => namedSpawnSync('curl', ['https://example.com']), isBlock);
});
test('execSync and execFileSync are refused', () => {
  assert.throws(() => cp.execSync('nslookup example.com'), isBlock);
  assert.throws(() => cp.execFileSync('nslookup', ['example.com']), isBlock);
});
test('a worker thread is refused', () => {
  assert.throws(() => new Worker('fetch("https://example.com")', { eval: true }), isBlock);
  assert.equal(last().kind, 'worker');
});
test('process.binding of a socket binding is refused', () => {
  for (const name of ['tcp_wrap', 'udp_wrap', 'cares_wrap', 'pipe_wrap']) assert.throws(() => process.binding(name), isBlock);
  assert.equal(last().kind, 'native');
});
test('loading a native addon is refused', () => {
  assert.throws(() => process.dlopen({ exports: {} }, 'some-addon.node'), isBlock);
});

// ---- policy, ledger, modes --------------------------------------------------
test('an allowed host passes the policy and is recorded as not blocked', async () => {
  setPolicy('strict', (rec) => rec.host === '127.0.0.1');
  const server = net.createServer((s) => s.end()).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  await new Promise((res, rej) => { net.connect(server.address().port, '127.0.0.1', res).on('error', rej); });
  server.close();
  const tcp = getLedger().filter((r) => r.kind === 'tcp').at(-1);
  assert.deepEqual([tcp.host, tcp.blocked], ['127.0.0.1', false]);
  strict();
});
test('the policy sees the kind of each event, so it can allow TCP and still refuse UDP to the same host', async () => {
  setPolicy('strict', (rec) => rec.kind === 'tcp' && rec.host === '127.0.0.1');
  const s = dgram.createSocket('udp4');
  const err = await viaCallback((done) => s.send(Buffer.from('x'), 9, '127.0.0.1', done));
  s.close();
  assert.ok(isBlock(err));
  strict();
});
test('observe mode records without refusing', async () => {
  setPolicy('observe');
  assert.equal(getMode(), 'observe');
  const server = net.createServer((s) => s.end()).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const n = refusals();
  await new Promise((res, rej) => { net.connect(server.address().port, '127.0.0.1', res).on('error', rej); });
  server.close();
  assert.equal(refusals(), n);
  strict();
});
test('every record carries the phase it happened in', async () => {
  setPhase('phase-under-test');
  await assert.rejects(fetch(`https://${HOST}`), isBlock);
  assert.equal(last().phase, 'phase-under-test');
  assert.equal(getPhase(), 'phase-under-test');
  setPhase('test');
});
test('the ledger hands out copies, so a caller cannot edit the evidence', async () => {
  await assert.rejects(fetch(`https://${HOST}`), isBlock);
  const copy = getLedger();
  copy.at(-1).blocked = false;
  copy.length = 0;
  assert.equal(getLedger().at(-1).blocked, true);
});
test('the error names the destination and carries the code', async () => {
  const err = await fetch(`https://${HOST}`).catch((e) => e);
  assert.equal(err.code, BLOCK_CODE);
  assert.match(err.message, new RegExp(HOST.replaceAll('.', '\\.')));
});
test('cutConnections closes open sockets, all or by host', async () => {
  setPolicy('strict', (rec) => rec.host === '127.0.0.1');
  const server = net.createServer(() => {}).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const open = () => new Promise((res, rej) => { const s = net.connect(server.address().port, '127.0.0.1', () => res(s)); s.on('error', rej); });
  const [a, b] = [await open(), await open()];
  assert.equal(cutConnections('10.9.9.9'), 0);
  assert.equal(cutConnections('127.0.0.1'), 2);
  assert.ok(a.destroyed && b.destroyed);
  assert.equal(cutConnections(), 0);
  server.close();
  strict();
});
test('the ledger is bounded and keeps refusals when it drops old records', async () => {
  setPolicy('strict', (rec) => rec.kind === 'dns' && rec.host === 'localhost');
  const before = getCounts();
  for (let i = 0; i < 20_050; i++) dns.promises.lookup('localhost').catch(() => {});
  const after = getCounts();
  assert.equal(after.events - before.events, 20_050);
  assert.ok(getLedger().length <= 20_000);
  assert.ok(after.dropped > 0);
  assert.equal(getLedger().filter((r) => r.blocked).length, after.refused, 'no refusal was dropped');
  strict();
});
test('a bad testnet key is reported without printing the key', async () => {
  const { relaySignedTx } = await import('../src/wallet.mjs');
  process.env.NYMWATCH_TESTNET_KEY = 'not-a-key-SECRETVALUE';
  const err = await relaySignedTx({}).catch((e) => e);
  delete process.env.NYMWATCH_TESTNET_KEY;
  assert.match(err.message, /not a valid private key/);
  assert.ok(!err.message.includes('SECRETVALUE'));
});
