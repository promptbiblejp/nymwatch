// Carries requests made with undici through the mixnet.
//
// undici is the HTTP client inside Node.js, and also an npm package that programs and
// libraries install to call it directly: request(), stream(), its own fetch(). Those
// calls never touch http.request(), so the http bridge does not see them; under the
// guard alone they are refused when undici opens its TLS socket.
//
// Every copy of undici, the one inside Node.js and the ones from npm, looks up where
// to send a request in one shared place: the global dispatcher. This module puts a
// dispatcher there that sends the request with mixFetch and hands the answer back
// through the handler undici gave it. No socket is opened, so nothing leaves directly.
//
// Works with undici 5, 6 and 7 from npm, and with the copy inside Node.js.
//
// Not carried, and therefore still refused by the guard: upgrades (WebSocket) and
// CONNECT, which are passed to the real dispatcher; and any request a program sends
// through a dispatcher of its own (new Agent(), new Pool(), new Client(), a
// ProxyAgent, or the `dispatcher` option), because that never asks the global one.
//
// What differs from a real connection, because a mixnet request is one message each
// way: the request body is collected and sent whole, the answer arrives whole and is
// then handed over in pieces (no streaming: a server-sent event stream does not
// work), there are no trailers, and bodyTimeout is not applied.
import { EventEmitter } from 'node:events';
import { STATUS_CODES } from 'node:http';

const SLOTS = [Symbol.for('undici.globalDispatcher.1'), Symbol.for('undici.globalDispatcher.2')];
const PIECE = 64 * 1024;

// Headers that describe the connection a real socket would have had (see bridge.mjs).
const CONNECTION_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade',
  'expect', 'proxy-connection', 'te', 'trailer', 'accept-encoding']);

const text = (x) => (typeof x === 'string' ? x : Buffer.isBuffer(x) || x instanceof Uint8Array ? Buffer.from(x).toString('latin1') : String(x));

// undici accepts headers as an object, as [name, value, name, value], or as pairs.
export function readDispatchHeaders(given) {
  const out = {};
  const add = (name, value) => {
    if (name === undefined || name === null || value === undefined || value === null) return;
    const key = text(name).toLowerCase();
    if (CONNECTION_HEADERS.has(key)) return;
    const one = Array.isArray(value) ? value.map(text).join(', ') : text(value);
    out[key] = key in out ? `${out[key]}, ${one}` : one;
  };
  if (!given) return out;
  if (Array.isArray(given)) {
    if (Array.isArray(given[0])) for (const [name, value] of given) add(name, value);
    else for (let i = 0; i + 1 < given.length; i += 2) add(given[i], given[i + 1]);
  } else if (typeof given[Symbol.iterator] === 'function') for (const [name, value] of given) add(name, value);
  else for (const [name, value] of Object.entries(given)) add(name, value);
  return out;
}

// The address a dispatch is for: origin + path (+ query).
export function readDispatchTarget(opts) {
  const url = new URL(String(opts.path ?? '/'), String(opts.origin));
  if (opts.query && typeof opts.query === 'object') {
    for (const [name, value] of Object.entries(opts.query)) {
      if (value === undefined || value === null) continue;
      for (const one of Array.isArray(value) ? value : [value]) url.searchParams.append(name, String(one));
    }
  }
  return url;
}

const bytesOf = (x) => (typeof x === 'string' ? Buffer.from(x) : Buffer.from(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength));

async function readBody(body, headers) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string' || ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return bytesOf(body);
  if (body instanceof FormData) {
    const packed = new Response(body); // gives the multipart bytes and their boundary
    headers['content-type'] = packed.headers.get('content-type');
    return Buffer.from(await packed.arrayBuffer());
  }
  if (typeof body.arrayBuffer === 'function') return Buffer.from(await body.arrayBuffer()); // a Blob
  if (typeof body[Symbol.asyncIterator] === 'function' || typeof body[Symbol.iterator] === 'function') {
    const parts = [];
    for await (const part of body) parts.push(bytesOf(part));
    return Buffer.concat(parts);
  }
  throw Object.assign(new Error('nymwatch: this kind of request body cannot be carried through the mixnet'), { code: 'ENYMWATCH_BODY_NOT_CARRIED' });
}

const aborted = (reason) => (reason instanceof Error ? reason
  : Object.assign(new Error('Request aborted'), { name: 'AbortError', code: 'UND_ERR_ABORTED', cause: reason }));
const GZIP = (buf) => buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;

// undici has two shapes of handler. The older one (onConnect, onHeaders, onData,
// onComplete, onError) is what request() and fetch() pass; the newer one
// (onRequestStart, onResponseStart, ...) is what its interceptors pass. Both are
// driven from the same four steps here.
function adapt(handler, abort, state) {
  const resume = () => { state.paused = false; const wake = state.wake; state.wake = null; wake?.(); };
  if (typeof handler.onRequestStart === 'function') {
    const controller = { abort, pause() { state.paused = true; }, resume,
      get aborted() { return state.done; }, get paused() { return state.paused; }, get reason() { return state.reason; } };
    return {
      start: () => handler.onRequestStart(controller, {}),
      head: (status, headers, statusText) => handler.onResponseStart?.(controller, status, headers, statusText),
      data: (piece) => handler.onResponseData?.(controller, piece),
      end: () => handler.onResponseEnd?.(controller, {}),
      error: (e) => handler.onResponseError?.(controller, e),
    };
  }
  return {
    start: () => handler.onConnect?.(abort, {}),
    head: (status, headers, statusText) => {
      handler.onResponseStarted?.();
      if (handler.onHeaders?.(status, toRaw(headers), resume, statusText) === false) state.paused = true;
    },
    data: (piece) => { if (handler.onData?.(piece) === false) state.paused = true; },
    end: () => handler.onComplete?.([]),
    error: (e) => handler.onError?.(e),
  };
}

// undici 7 hands its interceptors (redirect, retry, ...) the newer shape of handler,
// and wraps an older one first; undici 6 hands them the older shape and checks for it.
// compose() below cannot know which undici an interceptor came from, so it hands over
// a handler that answers to both: the newer methods are written in terms of the older
// ones, and the older ones are the handler's own.
const toRaw = (headers) => {
  const raw = [];
  for (const [name, value] of Object.entries(headers ?? {})) for (const one of Array.isArray(value) ? value : [value]) raw.push(Buffer.from(name, 'latin1'), Buffer.from(String(one), 'latin1'));
  return raw;
};
export function wrapOlderHandler(handler) {
  if (!handler || typeof handler !== 'object' || typeof handler.onRequestStart === 'function') return handler;
  const both = {};
  for (const name of ['onConnect', 'onUpgrade', 'onResponseStarted', 'onHeaders', 'onData', 'onComplete', 'onError', 'onBodySent', 'onRequestSent']) {
    if (typeof handler[name] === 'function') both[name] = (...args) => handler[name](...args);
  }
  return Object.assign(both, {
    onRequestStart(controller, context) { handler.onConnect?.((reason) => controller.abort(reason), context); },
    onRequestUpgrade(controller, statusCode, headers, socket) { handler.onUpgrade?.(statusCode, toRaw(headers), socket); },
    onResponseStart(controller, statusCode, headers, statusMessage) {
      handler.onResponseStarted?.();
      if (handler.onHeaders?.(statusCode, toRaw(headers), () => controller.resume(), statusMessage) === false) controller.pause();
    },
    onResponseData(controller, data) { if (handler.onData?.(data) === false) controller.pause(); },
    onResponseEnd(controller, trailers) { handler.onComplete?.(toRaw(trailers)); },
    onResponseError(controller, err) { if (!handler.onError) throw err; handler.onError(err); },
  });
}

// undici 5 and 6 take a maxRedirections option on request() and stream(). Their own
// Agent is what follows the redirects, so here it has to be done by hand, by the rules
// undici uses: 303 becomes a GET without a body, as does a POST answered with 301 or
// 302; a body's headers go with the body; and credentials do not cross to another origin.
const REDIRECTS = new Set([300, 301, 302, 303, 307, 308]);
export function nextAfterRedirect(status, location, from, method, headers, hasBody) {
  if (!REDIRECTS.has(status) || !location) return null;
  let url = null;
  try { url = new URL(location, from); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const dropBody = (status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST');
  const crossed = url.origin !== from.origin;
  const kept = {};
  for (const [name, value] of Object.entries(headers)) {
    if (dropBody && name.startsWith('content-')) continue;
    if (crossed && (name === 'authorization' || name === 'cookie' || name === 'proxy-authorization')) continue;
    kept[name] = value;
  }
  return { url, method: dropBody ? 'GET' : method, headers: kept, hasBody: hasBody && !dropBody };
}

function carryDispatch(url, firstMethod, opts, handler, carry) {
  let method = firstMethod;
  const state = { done: false, paused: false, wake: null, reason: undefined };
  const cut = new AbortController();
  let timer = null;
  let h = null;
  const fail = (e) => {
    if (state.done) return;
    state.done = true; clearTimeout(timer); cut.abort();
    const wake = state.wake; state.wake = null; wake?.();
    try { h.error(e); } catch { /* the handler has no use for the error: nothing more to do */ }
  };
  const abort = (reason) => { state.reason = reason; fail(aborted(reason)); };
  const whenFlowing = () => (state.paused && !state.done ? new Promise((r) => { state.wake = r; }) : null);
  h = adapt(handler, abort, state);
  (async () => {
    try {
      h.start(); // undici's own request() and fetch() set up their abort here, before anything is sent
      if (state.done) return;
      const headers = readDispatchHeaders(opts.headers);
      const body = await readBody(opts.body, headers);
      if (state.done) return;
      if (opts.headersTimeout > 0) timer = setTimeout(() => fail(Object.assign(new Error('Headers Timeout Error'), { name: 'HeadersTimeoutError', code: 'UND_ERR_HEADERS_TIMEOUT' })), opts.headersTimeout);
      const hops = Number.isInteger(opts.maxRedirections) && opts.maxRedirections > 0 ? opts.maxRedirections : 0;
      let step = { url, method, headers, hasBody: Boolean(body?.length) && method !== 'GET' && method !== 'HEAD' };
      let answer = null;
      for (let hop = 0; ; hop++) {
        const init = { method: step.method, headers: step.headers, redirect: 'manual', signal: cut.signal, via: 'undici' };
        if (step.hasBody) init.body = body;
        answer = await carry(step.url.href, init);
        if (state.done) return;
        const next = hop < hops ? nextAfterRedirect(answer.status, answer.headers.get('location'), step.url, step.method, step.headers, step.hasBody) : null;
        if (!next) break;
        await answer.arrayBuffer().catch(() => {}); // the redirect's own body is not wanted
        step = next;
      }
      method = step.method;
      const bytes = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await answer.arrayBuffer());
      clearTimeout(timer);
      if (state.done) return;
      const out = {};
      answer.headers.forEach((value, name) => { if (name !== 'set-cookie') out[name] = value; });
      const cookies = answer.headers.getSetCookie?.() ?? [];
      if (cookies.length) out['set-cookie'] = cookies;
      // As in the http bridge: the request asked for plain bytes. If the answer still
      // names gzip but the bytes are not gzip, the tunnel has already decoded it.
      if (/gzip/i.test(out['content-encoding'] ?? '') && !GZIP(bytes)) delete out['content-encoding'];
      if (out['content-length'] !== undefined && method !== 'HEAD') out['content-length'] = String(bytes.length);
      h.head(answer.status, out, answer.statusText || STATUS_CODES[answer.status] || '');
      for (let at = 0; at < bytes.length; at += PIECE) {
        await whenFlowing();
        if (state.done) return;
        h.data(bytes.subarray(at, at + PIECE));
      }
      await whenFlowing();
      if (state.done) return;
      state.done = true;
      h.end();
    } catch (e) { fail(e instanceof Error ? e : new Error(String(e))); }
  })();
}

let installed = null;
// carry(url, init) must answer with a fetch Response: in Nymwatch it is mixFetch.
// passthrough() says when a dispatch must reach the real dispatcher untouched: the Nym
// SDK's own calls, which the guard then allows or refuses like any other socket.
// Answers null, and changes nothing, when this Node.js has no global dispatcher.
export function installUndiciBridge({ carry, passthrough = () => false }) {
  if (installed) return installed.uninstall;
  void globalThis.Request; // Node.js loads its undici, and sets the global dispatcher, on first use
  const original = globalThis[SLOTS[0]];
  if (!original || typeof original.dispatch !== 'function') return null;
  const stats = { bridged: 0, passedThrough: 0 };

  class MixDispatcher extends EventEmitter {
    dispatch(opts, handler) {
      let url = null;
      const method = String(opts?.method ?? 'GET').toUpperCase();
      try { url = readDispatchTarget(opts); } catch { url = null; }
      const carryable = url !== null && (url.protocol === 'http:' || url.protocol === 'https:') && !opts.upgrade && method !== 'CONNECT'
        && handler && typeof handler === 'object';
      if (!carryable || passthrough()) { stats.passedThrough++; return original.dispatch(opts, handler); }
      stats.bridged++;
      carryDispatch(url, method, opts, handler, carry);
      return true;
    }
    // A program that closes the global dispatcher must not take the tunnel's own
    // connections down with it: there is nothing of this dispatcher's to close.
    close(callback) { if (typeof callback === 'function') { queueMicrotask(callback); return undefined; } return Promise.resolve(); }
    destroy(err, callback) { const cb = typeof err === 'function' ? err : callback; if (typeof cb === 'function') { queueMicrotask(cb); return undefined; } return Promise.resolve(); }
    get closed() { return false; }
    get destroyed() { return false; }
    compose(...args) {
      let dispatch = this.dispatch.bind(this);
      for (const interceptor of Array.isArray(args[0]) ? args[0] : args) {
        if (interceptor == null) continue;
        if (typeof interceptor !== 'function') throw new TypeError(`invalid interceptor, expected function received ${typeof interceptor}`);
        const inner = interceptor(dispatch);
        if (typeof inner !== 'function') throw new TypeError('invalid interceptor');
        dispatch = (opts, handler) => inner(opts, wrapOlderHandler(handler));
      }
      return Object.create(this, { dispatch: { value: dispatch } });
    }
  }
  // dispatcher.request(), .stream() and the rest are written in terms of this.dispatch.
  for (const name of ['request', 'stream', 'pipeline', 'connect', 'upgrade']) {
    if (typeof original[name] === 'function') MixDispatcher.prototype[name] = function viaDispatch(...args) { return original[name].apply(this, args); };
  }

  const mine = new MixDispatcher();
  const before = SLOTS.map((slot) => Object.getOwnPropertyDescriptor(globalThis, slot));
  const put = (slot, value) => {
    if (Object.getOwnPropertyDescriptor(globalThis, slot)) globalThis[slot] = value;
    else Object.defineProperty(globalThis, slot, { value, writable: true, enumerable: false, configurable: true });
  };
  for (const slot of SLOTS) put(slot, mine);
  const uninstall = () => {
    SLOTS.forEach((slot, i) => { if (globalThis[slot] !== mine) return; if (before[i]) globalThis[slot] = before[i].value; else delete globalThis[slot]; });
    installed = null;
  };
  installed = { uninstall, stats, dispatcher: mine };
  return uninstall;
}
export const getUndiciBridgeStats = () => (installed ? { ...installed.stats, inPlace: globalThis[SLOTS[0]] === installed.dispatcher } : null);
