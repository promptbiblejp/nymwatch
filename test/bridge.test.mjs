// The http/https bridge, checked without a network: a stand-in takes the place of the tunnel.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { request as namedHttpsRequest } from 'node:https';
import { BLOCK_CODE, setPolicy, setPhase } from '../src/guard.mjs';
import { installHttpBridge, readRequestArgs, getBridgeStats } from '../src/bridge.mjs';

setPhase('test');
const realRequest = https.request;
const calls = [];
let answer = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
let sdk = false;
const uninstall = installHttpBridge({ carry: async (url, init) => { calls.push({ url, init }); return answer(url, init); }, passthrough: () => sdk });

const read = (res) => new Promise((resolve, reject) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve(Buffer.concat(c))); res.on('error', reject); });
const send = (mod, args, body) => new Promise((resolve, reject) => {
  const req = mod.request(...args, async (res) => { try { resolve({ req, res, body: await read(res) }); } catch (e) { reject(e); } });
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});
const last = () => calls[calls.length - 1];

test('a POST made with https.request is carried, body and headers included', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
  const { res, body: got } = await send(https, ['https://rpc.example/path?x=1', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Host: 'rpc.example', Connection: 'keep-alive', 'Accept-Encoding': 'gzip', 'X-Mine': 'yes' } }], body);
  assert.equal(last().url, 'https://rpc.example/path?x=1');
  assert.equal(last().init.method, 'POST');
  assert.equal(last().init.via, 'node:https');
  assert.equal(last().init.redirect, 'manual');
  assert.equal(Buffer.from(last().init.body).toString(), body);
  assert.deepEqual(last().init.headers, { 'content-type': 'application/json', 'x-mine': 'yes' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.statusMessage, 'OK');
  assert.equal(res.httpVersion, '1.1');
  assert.ok(res instanceof http.IncomingMessage);
  assert.equal(res.headers['content-type'], 'application/json');
  assert.equal(got.toString(), '{"ok":true}');
});

test('the options form builds the same address, with port and path', async () => {
  await send(http, [{ hostname: 'node.example', port: 8545, path: '/v1', method: 'GET' }]);
  assert.equal(last().url, 'http://node.example:8545/v1');
  assert.equal(last().init.via, 'node:http');
  assert.equal(last().init.body, undefined);
  await send(https, [{ host: '2001:db8::1', path: '/' }]);
  assert.equal(last().url, 'https://[2001:db8::1]/');
});

test('http.get ends the request by itself; a URL object and auth are understood', async () => {
  const res = await new Promise((resolve, reject) => https.get(new URL('https://user:p%40ss@api.example/a'), resolve).on('error', reject));
  assert.equal((await read(res)).toString(), '{"ok":true}');
  assert.equal(last().url, 'https://api.example/a');
  assert.equal(last().init.headers.authorization, `Basic ${Buffer.from('user:p@ss').toString('base64')}`);
});

test('headers given as a flat list, set later, or removed are all respected', async () => {
  const req = https.request({ hostname: 'h.example', method: 'POST', headers: ['A', '1', 'B', '2'] });
  req.setHeader('C', ['x', 'y']); req.removeHeader('a');
  assert.equal(req.getHeader('b'), '2'); assert.equal(req.hasHeader('A'), false);
  assert.deepEqual(req.getHeaderNames(), ['b', 'c']);
  await new Promise((resolve, reject) => { req.on('response', (res) => { res.resume(); res.on('end', resolve); }); req.on('error', reject); req.end('z'); });
  assert.deepEqual(last().init.headers, { b: '2', c: 'x, y' });
});

test('the status, several cookies and an empty body come back as Node would give them', async () => {
  answer = () => { const h = new Headers({ location: 'https://elsewhere.example/' }); h.append('set-cookie', 'a=1'); h.append('set-cookie', 'b=2'); return new Response(null, { status: 302, headers: h }); };
  const { res, body } = await send(https, ['https://r.example/']);
  assert.equal(res.statusCode, 302);
  assert.equal(res.statusMessage, 'Found');
  assert.deepEqual(res.headers['set-cookie'], ['a=1', 'b=2']);
  assert.equal(res.headers.location, 'https://elsewhere.example/');
  assert.equal(body.length, 0);
  assert.equal(res.rawHeaders.filter((x) => x === 'set-cookie').length, 2);
});

test('an answer the tunnel already decoded loses its gzip label; real gzip keeps it', async () => {
  answer = () => new Response('plain text', { headers: { 'content-encoding': 'gzip', 'content-length': '999' } });
  let r = await send(https, ['https://z.example/']);
  assert.equal(r.res.headers['content-encoding'], undefined);
  assert.equal(r.res.headers['content-length'], '10');
  assert.equal(r.body.toString(), 'plain text');
  const packed = zlib.gzipSync('plain text');
  answer = () => { const res = new Response('x'); Object.defineProperty(res, 'arrayBuffer', { value: async () => packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.length) }); Object.defineProperty(res, 'headers', { value: new Headers({ 'content-encoding': 'gzip' }) }); return res; };
  r = await send(https, ['https://z.example/']);
  assert.equal(r.res.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(r.body).toString(), 'plain text');
  answer = () => new Response('{"ok":true}');
});

test('a failure in the tunnel reaches the caller as an error event with its code', async () => {
  answer = () => { throw Object.assign(new Error('nymwatch: the tunnel was reopened but the request still failed'), { code: 'ENYMWATCH_TUNNEL_DOWN' }); };
  await assert.rejects(send(https, ['https://down.example/']), { code: 'ENYMWATCH_TUNNEL_DOWN' });
  answer = () => new Response('{"ok":true}');
});

test('destroying the request before the answer gives a hang-up, and the late answer is dropped', async () => {
  let release; answer = () => new Promise((r) => { release = () => r(new Response('late')); });
  const req = https.request('https://slow.example/');
  let responded = false; req.on('response', () => { responded = true; });
  const failed = new Promise((resolve) => req.on('error', resolve));
  const closed = new Promise((resolve) => req.on('close', resolve));
  req.end();
  await new Promise((r) => setImmediate(r));
  req.destroy();
  assert.equal((await failed).code, 'ECONNRESET');
  await closed;
  release(); await new Promise((r) => setTimeout(r, 20));
  assert.equal(responded, false);
  answer = () => new Response('{"ok":true}');
});

test('setTimeout fires when no answer comes, and not after one did', async () => {
  let release; answer = () => new Promise((r) => { release = () => r(new Response('ok')); });
  const req = https.request('https://quiet.example/');
  req.on('error', () => {});
  const timedOut = new Promise((resolve) => req.setTimeout(20, resolve));
  req.end();
  await timedOut;
  req.destroy(); release();
  answer = () => new Response('{"ok":true}');
  let fired = false;
  const r = await new Promise((resolve, reject) => { const q = https.request('https://quick.example/', { timeout: 30 }, resolve); q.on('timeout', () => { fired = true; }); q.on('error', reject); q.end(); });
  await read(r); await new Promise((x) => setTimeout(x, 60));
  assert.equal(fired, false);
});

test('an abort signal ends the request with an AbortError', async () => {
  let release; answer = () => new Promise((r) => { release = () => r(new Response('ok')); });
  const ac = new AbortController();
  const req = https.request('https://abort.example/', { signal: ac.signal });
  const failed = new Promise((resolve) => req.on('error', resolve));
  req.end(); await new Promise((r) => setImmediate(r)); ac.abort();
  assert.equal((await failed).name, 'AbortError');
  release(); answer = () => new Response('{"ok":true}');
});

test('the request emits socket, finish, response and close, in that order', async () => {
  const seen = [];
  const req = https.request('https://order.example/', { method: 'POST' });
  for (const name of ['socket', 'finish', 'response', 'close']) req.on(name, () => seen.push(name));
  req.on('response', (res) => res.resume());
  const closed = new Promise((resolve) => req.on('close', resolve));
  req.end('x'); await closed;
  assert.deepEqual(seen, ['socket', 'finish', 'response', 'close']);
  assert.equal(req.socket.encrypted, true);
  assert.equal(req.socket.connecting, false);
});

test('an answer nobody listens for is discarded and the request still closes', async () => {
  const req = https.request('https://ignored.example/');
  const closed = new Promise((resolve) => req.on('close', resolve));
  req.end(); await closed;
  assert.equal(req.res.complete, true);
});

test('a named import of request is bridged as well', async () => {
  const n = calls.length;
  await new Promise((resolve, reject) => { const req = namedHttpsRequest('https://named.example/', (res) => { res.resume(); res.on('end', resolve); }); req.on('error', reject); req.end(); });
  assert.equal(calls.length, n + 1);
});

test('what cannot be carried is left to the guard, which refuses it: upgrade, CONNECT, pipes, own sockets', async () => {
  setPolicy('strict', () => false);
  const n = calls.length;
  const refused = (args) => new Promise((resolve) => { const req = https.request(...args); req.on('error', resolve); req.end(); });
  for (const args of [
    [{ hostname: 'ws.example', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } }],
    [{ hostname: 'proxy.example', method: 'CONNECT', path: 'rpc.example:443' }],
    [{ socketPath: '\\\\.\\pipe\\nymwatch-test', path: '/' }],
  ]) assert.equal((await refused(args)).code, BLOCK_CODE, JSON.stringify(args));
  assert.equal(calls.length, n);
  assert.equal(readRequestArgs('https:', [{ hostname: 'x.example', createConnection: () => {} }]).bridgeable, false);
  setPolicy('observe');
});

test("the SDK's own calls are not carried: they go to the real module and the guard decides", async () => {
  setPolicy('strict', () => false);
  sdk = true;
  const n = calls.length;
  const err = await new Promise((resolve) => { const req = https.request('https://validator.example/'); req.on('error', resolve); req.end(); });
  assert.equal(err.code, BLOCK_CODE);
  assert.equal(calls.length, n);
  sdk = false; setPolicy('observe');
});

test('the counts say how many calls were carried, and uninstalling puts the real functions back', () => {
  const s = getBridgeStats();
  assert.ok(s.bridged >= 15 && s.passedThrough >= 4, JSON.stringify(s));
  assert.notEqual(https.request, realRequest);
  uninstall();
  assert.equal(https.request, realRequest);
  assert.equal(getBridgeStats(), null);
});
