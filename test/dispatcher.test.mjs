// The undici bridge, checked without a network: a stand-in takes the place of the tunnel.
// The undici used here is the one inside Node.js: its fetch() sends through the same
// global dispatcher as the npm package does. compat/ runs the npm package itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { BLOCK_CODE, setPolicy, setPhase, clearnetFetch as nodeFetch } from '../src/guard.mjs';
import { installUndiciBridge, getUndiciBridgeStats, readDispatchHeaders, readDispatchTarget, wrapOlderHandler, nextAfterRedirect } from '../src/dispatcher.mjs';

setPhase('test');
const SLOT = Symbol.for('undici.globalDispatcher.1');
const calls = [];
let answer = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
let sdk = false;
void globalThis.Request; // Node.js sets its global dispatcher on first use
const real = globalThis[SLOT];
const uninstall = installUndiciBridge({ carry: async (url, init) => { calls.push({ url, init }); return answer(url, init); }, passthrough: () => sdk });
const mine = () => globalThis[SLOT];
const last = () => calls[calls.length - 1];
const never = () => new Promise(() => {});

// Sends one dispatch with an older-shape handler and collects what the handler is told.
const older = (opts, extra = {}) => new Promise((resolve) => {
  const seen = { order: [], chunks: [] };
  mine().dispatch(opts, {
    onConnect(abort) { seen.order.push('connect'); seen.abort = abort; extra.onConnect?.(abort); },
    onHeaders(status, raw, resume, statusText) { seen.order.push('headers'); Object.assign(seen, { status, raw, resume, statusText }); return extra.onHeaders?.(seen); },
    onData(chunk) { seen.order.push('data'); seen.chunks.push(chunk); return extra.onData?.(seen); },
    onComplete(trailers) { seen.order.push('complete'); seen.trailers = trailers; resolve(seen); },
    onError(err) { seen.order.push('error'); seen.error = err; resolve(seen); },
    ...(extra.onUpgrade ? { onUpgrade: extra.onUpgrade } : {}),
  });
});

test('a POST made with the fetch inside Node.js is carried, body and headers included', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
  const res = await nodeFetch('https://rpc.example/path?x=1', { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Mine': 'yes' } });
  assert.equal(last().url, 'https://rpc.example/path?x=1');
  assert.equal(last().init.method, 'POST');
  assert.equal(last().init.via, 'undici');
  assert.equal(last().init.redirect, 'manual');
  assert.equal(Buffer.from(last().init.body).toString(), body);
  assert.equal(last().init.headers['content-type'], 'application/json');
  assert.equal(last().init.headers['x-mine'], 'yes');
  for (const gone of ['host', 'connection', 'content-length', 'accept-encoding']) assert.equal(last().init.headers[gone], undefined, gone);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('the status, several cookies and an empty body come back', async () => {
  answer = () => { const h = new Headers({ 'x-a': '1' }); h.append('set-cookie', 'a=1'); h.append('set-cookie', 'b=2'); return new Response(null, { status: 204, statusText: 'Nothing', headers: h }); };
  const res = await nodeFetch('https://rpc.example/');
  assert.equal(res.status, 204);
  assert.equal(res.statusText, 'Nothing');
  assert.deepEqual(res.headers.getSetCookie(), ['a=1', 'b=2']);
  assert.equal(await res.text(), '');
  answer = () => new Response('gone', { status: 404 });
  const missing = await nodeFetch('https://rpc.example/none');
  assert.equal(missing.status, 404);
  assert.equal(missing.statusText, 'Not Found'); // filled in when the tunnel gives no text
  assert.equal(await missing.text(), 'gone');
});

test('an answer the tunnel already decoded loses its gzip label; real gzip is still decoded', async () => {
  answer = () => new Response('plain', { headers: { 'content-encoding': 'gzip', 'content-length': '99' } });
  const decoded = await nodeFetch('https://rpc.example/');
  assert.equal(await decoded.text(), 'plain');
  assert.equal(decoded.headers.get('content-encoding'), null);
  assert.equal(decoded.headers.get('content-length'), '5');
  answer = () => new Response(zlib.gzipSync('squeezed'), { headers: { 'content-encoding': 'gzip' } });
  assert.equal(await (await nodeFetch('https://rpc.example/')).text(), 'squeezed');
});

test('a failure in the tunnel reaches the caller with its code', async () => {
  answer = () => { throw Object.assign(new Error('nymwatch: the tunnel was reopened but the request still failed'), { code: 'ENYMWATCH_TUNNEL_DOWN' }); };
  const err = await nodeFetch('https://rpc.example/').then(() => null, (e) => e);
  assert.equal(err?.cause?.code, 'ENYMWATCH_TUNNEL_DOWN');
  const seen = await older({ origin: 'https://rpc.example', path: '/', method: 'GET' });
  assert.deepEqual(seen.order, ['connect', 'error']);
  assert.equal(seen.error.code, 'ENYMWATCH_TUNNEL_DOWN');
});

test('an abort signal ends the request, stops the tunnel request, and the late answer is dropped', async () => {
  let release; let signal;
  answer = (url, init) => { signal = init.signal; return new Promise((r) => { release = r; }); };
  const cut = new AbortController();
  const pending = nodeFetch('https://rpc.example/', { signal: cut.signal }).then(() => null, (e) => e);
  await new Promise((r) => setTimeout(r, 20));
  cut.abort();
  const err = await pending;
  assert.equal(err?.name, 'AbortError');
  assert.equal(signal.aborted, true);
  release(new Response('late'));
  await new Promise((r) => setTimeout(r, 20)); // nothing throws when the late answer is ignored
});

test('an older handler is told connect, headers, data, complete, with headers as bytes', async () => {
  answer = () => new Response('hello', { status: 201, headers: { 'x-a': '1' } });
  const seen = await older({ origin: 'https://rpc.example', path: '/a', method: 'GET' });
  assert.deepEqual(seen.order, ['connect', 'headers', 'data', 'complete']);
  assert.equal(seen.status, 201);
  assert.equal(seen.statusText, 'Created');
  assert.ok(seen.raw.every((b) => Buffer.isBuffer(b)));
  const pairs = Object.fromEntries(seen.raw.reduce((acc, b, i) => (i % 2 ? acc[acc.length - 1].push(b.toString()) : acc.push([b.toString()]), acc), []));
  assert.equal(pairs['x-a'], '1');
  assert.equal(Buffer.concat(seen.chunks).toString(), 'hello');
  assert.deepEqual(seen.trailers, []);
});

test('a large answer arrives whole, in pieces, and waits while the handler has paused', async () => {
  answer = () => new Response(Buffer.alloc(200_000, 7));
  let pausedAt = 0; let resumedAfterMs = null;
  const seen = await older({ origin: 'https://rpc.example', path: '/big', method: 'GET' }, {
    onData(s) {
      if (s.chunks.length !== 1) return undefined;
      pausedAt = Date.now();
      setTimeout(() => { resumedAfterMs = Date.now() - pausedAt; s.resume(); }, 60);
      return false; // pause after the first piece
    },
  });
  const all = Buffer.concat(seen.chunks);
  assert.equal(all.length, 200_000);
  assert.ok(all.every((b) => b === 7));
  assert.ok(seen.chunks.length >= 4 && seen.chunks.every((c) => c.length <= 64 * 1024), `${seen.chunks.length} pieces`);
  assert.ok(resumedAfterMs >= 50, 'the second piece waited for resume()');
  assert.equal(seen.order.at(-1), 'complete');
});

test('a newer handler is driven through its controller, and can pause and abort', async () => {
  answer = () => new Response(Buffer.alloc(150_000, 1), { status: 200, headers: { 'x-a': '1' } });
  const got = await new Promise((resolve) => {
    const seen = { order: [], bytes: 0 };
    mine().dispatch({ origin: 'https://rpc.example', path: '/', method: 'GET' }, {
      onRequestStart(controller) { seen.order.push('start'); seen.controller = controller; },
      onResponseStart(controller, status, headers, statusText) { seen.order.push('head'); Object.assign(seen, { status, headers, statusText }); },
      onResponseData(controller, piece) {
        seen.bytes += piece.length;
        if (seen.order.at(-1) !== 'data') { controller.pause(); seen.pausedSeen = controller.paused; setTimeout(() => controller.resume(), 30); }
        seen.order.push('data');
      },
      onResponseEnd(controller, trailers) { seen.order.push('end'); seen.trailers = trailers; resolve(seen); },
      onResponseError(controller, err) { seen.order.push('error'); seen.error = err; resolve(seen); },
    });
  });
  assert.deepEqual([got.order[0], got.order[1], got.order.at(-1)], ['start', 'head', 'end']);
  assert.equal(got.status, 200);
  assert.equal(got.headers['x-a'], '1');
  assert.equal(got.bytes, 150_000);
  assert.equal(got.pausedSeen, true);
  assert.deepEqual(got.trailers, {});

  answer = never;
  const cut = await new Promise((resolve) => {
    mine().dispatch({ origin: 'https://rpc.example', path: '/', method: 'GET' }, {
      onRequestStart(controller) { setTimeout(() => controller.abort(new Error('enough')), 10); },
      onResponseError(controller, err) { resolve({ err, aborted: controller.aborted, reason: controller.reason }); },
    });
  });
  assert.equal(cut.err.message, 'enough');
  assert.equal(cut.aborted, true);
  assert.equal(cut.reason.message, 'enough');
});

test('headersTimeout fires when no answer comes, and aborting without a reason gives an AbortError', async () => {
  answer = never;
  const slow = await older({ origin: 'https://rpc.example', path: '/', method: 'GET', headersTimeout: 40 });
  assert.equal(slow.error.code, 'UND_ERR_HEADERS_TIMEOUT');
  const cut = await older({ origin: 'https://rpc.example', path: '/', method: 'GET' }, { onConnect: (abort) => setTimeout(() => abort(), 10) });
  assert.equal(cut.error.name, 'AbortError');
  assert.equal(cut.error.code, 'UND_ERR_ABORTED');
  // An abort raised inside onConnect itself: nothing is sent.
  const before = calls.length;
  const early = await older({ origin: 'https://rpc.example', path: '/', method: 'GET' }, { onConnect: (abort) => abort(new Error('not now')) });
  assert.equal(early.error.message, 'not now');
  assert.equal(calls.length, before);
});

test('headers in every form undici accepts, and the query option, are understood', () => {
  assert.deepEqual(readDispatchHeaders({ 'X-A': '1', Accept: ['a', 'b'], Host: 'h', 'Content-Length': 3, gone: undefined }), { 'x-a': '1', accept: 'a, b' });
  assert.deepEqual(readDispatchHeaders(['X-A', '1', Buffer.from('x-b'), Buffer.from('2'), 'connection', 'keep-alive']), { 'x-a': '1', 'x-b': '2' });
  assert.deepEqual(readDispatchHeaders([['X-A', '1'], ['x-a', '2']]), { 'x-a': '1, 2' });
  assert.deepEqual(readDispatchHeaders(new Headers({ 'X-A': '1', 'Accept-Encoding': 'gzip' })), { 'x-a': '1' });
  assert.deepEqual(readDispatchHeaders(null), {});
  assert.equal(readDispatchTarget({ origin: 'https://rpc.example:8443', path: '/a?x=1' }).href, 'https://rpc.example:8443/a?x=1');
  assert.equal(readDispatchTarget({ origin: new URL('http://rpc.example'), path: '/p', query: { a: 1, b: ['x', 'y'], c: undefined } }).href, 'http://rpc.example/p?a=1&b=x&b=y');
  assert.equal(readDispatchTarget({ origin: 'https://rpc.example' }).href, 'https://rpc.example/');
});

test('every kind of body is collected and sent whole; GET sends none', async () => {
  answer = () => new Response('ok');
  const send = async (body, headers) => { await older({ origin: 'https://rpc.example', path: '/', method: 'POST', body, headers }); return last().init; };
  assert.equal(Buffer.from((await send('text')).body).toString(), 'text');
  assert.equal(Buffer.from((await send(new Uint8Array([104, 105]))).body).toString(), 'hi');
  assert.equal(Buffer.from((await send(new Blob(['blob']))).body).toString(), 'blob');
  assert.equal(Buffer.from((await send((async function* parts() { yield 'a'; yield Buffer.from('b'); })())).body).toString(), 'ab');
  const form = new FormData(); form.append('name', 'value');
  const sent = await send(form);
  assert.match(sent.headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.match(Buffer.from(sent.body).toString(), /name="name"\r\n\r\nvalue/);
  assert.equal((await send(null)).body, undefined);
  await older({ origin: 'https://rpc.example', path: '/', method: 'GET', body: 'ignored' });
  assert.equal(last().init.body, undefined);
  const odd = await older({ origin: 'https://rpc.example', path: '/', method: 'POST', body: 42 });
  assert.equal(odd.error.code, 'ENYMWATCH_BODY_NOT_CARRIED');
});

test('compose gives interceptors the newer handler, as undici does, and still carries', async () => {
  answer = () => new Response('composed', { headers: { 'x-a': '1' } });
  let shape = null;
  const interceptor = (dispatch) => (opts, handler) => { shape = typeof handler.onRequestStart; return dispatch({ ...opts, path: '/changed' }, handler); };
  const composed = mine().compose(interceptor, null);
  const seen = await new Promise((resolve) => {
    const s = { chunks: [] };
    composed.dispatch({ origin: 'https://rpc.example', path: '/', method: 'GET' }, {
      onConnect() {}, onHeaders(status) { s.status = status; }, onData(c) { s.chunks.push(c); }, onComplete() { resolve(s); }, onError(e) { s.error = e; resolve(s); },
    });
  });
  assert.equal(shape, 'function');
  assert.equal(last().url, 'https://rpc.example/changed');
  assert.equal(seen.status, 200);
  assert.equal(Buffer.concat(seen.chunks).toString(), 'composed');
  assert.throws(() => mine().compose('not a function'), TypeError);
  const newer = { onRequestStart() {} };
  assert.equal(wrapOlderHandler(newer), newer);
});

test('an interceptor written for undici 6 gets the older handler it checks for', async () => {
  // undici 6 validates that the handler has onConnect, onHeaders, onData, onComplete and
  // onError, and then drives it through those; undici 7 drives it through the newer ones.
  const shapes = [];
  const sixStyle = (dispatch) => (opts, handler) => {
    for (const name of ['onConnect', 'onHeaders', 'onData', 'onComplete', 'onError']) assert.equal(typeof handler[name], 'function', name);
    shapes.push(typeof handler.onRequestStart);
    return dispatch(opts, { onConnect: (...a) => handler.onConnect(...a), onHeaders: (...a) => handler.onHeaders(...a), onData: (...a) => handler.onData(...a),
      onComplete: (...a) => handler.onComplete(...a), onError: (...a) => handler.onError(...a) });
  };
  answer = () => new Response('six');
  const composed = mine().compose(sixStyle);
  const seen = await new Promise((resolve) => {
    const got = { order: [], chunks: [] };
    composed.dispatch({ origin: 'https://rpc.example', path: '/six', method: 'GET' }, {
      onConnect() { got.order.push('connect'); }, onHeaders(status) { got.order.push('headers'); got.status = status; return true; },
      onData(chunk) { got.order.push('data'); got.chunks.push(chunk); return true; }, onComplete() { got.order.push('complete'); resolve(got); }, onError(e) { got.error = e; resolve(got); },
    });
  });
  assert.deepEqual(shapes, ['function']); // and the same handler answers to the newer shape
  assert.equal(seen.error, undefined);
  assert.deepEqual(seen.order, ['connect', 'headers', 'data', 'complete']);
  assert.equal(seen.status, 200);
  assert.equal(Buffer.concat(seen.chunks).toString(), 'six');
  assert.equal(last().url, 'https://rpc.example/six');
});

test('maxRedirections, the option of undici 5 and 6, is followed through the tunnel and no further', async () => {
  const from = calls.length;
  answer = (url) => (url.endsWith('/c') ? new Response('landed') : new Response('moved', { status: 302, headers: { location: url.endsWith('/a') ? '/b' : 'https://other.example/c' } }));
  const hdrs = { authorization: 'Bearer x', 'content-type': 'application/json', 'x-keep': '1' };
  const two = await older({ origin: 'https://rpc.example', path: '/a', method: 'POST', body: '{"n":1}', headers: hdrs, maxRedirections: 2 });
  assert.equal(two.error, undefined);
  assert.equal(two.status, 200);
  assert.equal(Buffer.concat(two.chunks).toString(), 'landed');
  const hops = calls.slice(from);
  assert.deepEqual(hops.map((c) => [c.init.method, c.url]), [['POST', 'https://rpc.example/a'], ['GET', 'https://rpc.example/b'], ['GET', 'https://other.example/c']]);
  assert.equal(Buffer.from(hops[0].init.body).toString(), '{"n":1}');
  assert.equal(hops[1].init.body, undefined); // a POST answered with 302 goes on as a GET without its body
  assert.equal(hops[1].init.headers['content-type'], undefined);
  assert.equal(hops[1].init.headers.authorization, 'Bearer x'); // same origin: kept
  assert.equal(hops[2].init.headers.authorization, undefined); // another origin: not sent
  assert.equal(hops[2].init.headers['x-keep'], '1');
  for (const c of hops) { assert.equal(c.init.redirect, 'manual'); assert.equal(c.init.via, 'undici'); }

  const one = await older({ origin: 'https://rpc.example', path: '/a', method: 'GET', maxRedirections: 1 });
  assert.equal(one.status, 302); // the limit is reached: the redirect itself is the answer
  assert.equal(Buffer.concat(one.chunks).toString(), 'moved');
  const before = calls.length;
  const none = await older({ origin: 'https://rpc.example', path: '/a', method: 'GET' });
  assert.equal(none.status, 302); // not asked for: not followed
  assert.equal(calls.length, before + 1);
});

test('the rules for the request after a redirect', () => {
  const from = new URL('https://rpc.example/a?x=1');
  const h = { 'content-type': 'text/plain', 'content-language': 'en', cookie: 'c=1', 'proxy-authorization': 'p', 'x-keep': '1' };
  assert.equal(nextAfterRedirect(200, '/b', from, 'GET', h, false), null);
  assert.equal(nextAfterRedirect(302, null, from, 'GET', h, false), null);
  assert.equal(nextAfterRedirect(302, 'ftp://files.example/x', from, 'GET', h, false), null);
  assert.equal(nextAfterRedirect(302, 'http://[bad', from, 'GET', h, false), null);
  const kept = nextAfterRedirect(307, '../b?y=2', from, 'POST', h, true);
  assert.deepEqual([kept.url.href, kept.method, kept.hasBody], ['https://rpc.example/b?y=2', 'POST', true]); // 307 and 308 repeat the request as it was
  assert.deepEqual(kept.headers, h);
  const see = nextAfterRedirect(303, 'https://rpc.example/b', from, 'PUT', h, true);
  assert.deepEqual([see.method, see.hasBody, Object.keys(see.headers)], ['GET', false, ['cookie', 'proxy-authorization', 'x-keep']]);
  assert.equal(nextAfterRedirect(303, '/b', from, 'HEAD', h, false).method, 'HEAD');
  assert.equal(nextAfterRedirect(301, '/b', from, 'PUT', h, true).method, 'PUT'); // only POST is turned into GET by 301 and 302
  const away = nextAfterRedirect(308, 'http://rpc.example/b', from, 'GET', h, false);
  assert.deepEqual(Object.keys(away.headers), ['content-type', 'content-language', 'x-keep']); // https to http is another origin
});

test('what cannot be carried is left to the real dispatcher and the guard refuses it: upgrade, CONNECT', async () => {
  setPolicy('strict', () => false);
  const before = calls.length;
  for (const opts of [
    { origin: 'https://ws.example', path: '/', method: 'GET', upgrade: 'websocket' },
    { origin: 'https://proxy.example', path: 'rpc.example:443', method: 'CONNECT' },
  ]) {
    const seen = await older(opts, { onUpgrade() {} });
    assert.equal(seen.error?.code, BLOCK_CODE, JSON.stringify(opts));
  }
  assert.equal(calls.length, before);
  setPolicy('observe');
});

test("the SDK's own calls are not carried: they go to the real dispatcher and the guard decides", async () => {
  setPolicy('strict', () => false);
  sdk = true;
  const before = calls.length;
  const seen = await older({ origin: 'https://validator.example', path: '/api', method: 'GET' });
  assert.equal(seen.error?.code, BLOCK_CODE); // the real dispatcher tried to open a socket
  assert.equal(calls.length, before);
  sdk = false; setPolicy('observe');
});

test('closing the global dispatcher closes nothing of the tunnel, and the counts are kept', async () => {
  await mine().close();
  await mine().destroy();
  await new Promise((r) => mine().close(r));
  assert.equal(mine().closed, false);
  assert.equal(real.closed ?? false, false);
  answer = () => new Response('still');
  assert.equal(await (await nodeFetch('https://rpc.example/')).text(), 'still');
  const stats = getUndiciBridgeStats();
  assert.ok(stats.bridged >= 20 && stats.passedThrough === 3, JSON.stringify(stats));
  assert.equal(stats.inPlace, true);
});

test('uninstalling puts the real dispatcher back', () => {
  uninstall();
  assert.equal(globalThis[SLOT], real);
  assert.equal(getUndiciBridgeStats(), null);
});
