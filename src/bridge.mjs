// Carries node:http and node:https requests through the mixnet.
//
// fetch() is not the only way a Node.js program makes an HTTP request. ethers, axios,
// web3.js (through node-fetch), got and superagent all call http.request() or
// https.request(). Under the guard alone those calls are refused, which is safe but
// means the program has to be changed before it can run behind the mixnet. With this
// bridge installed the same calls are answered by the tunnel: the request the library
// built is sent with mixFetch, and the library gets back an ordinary
// http.IncomingMessage. No socket is opened for it, so there is nothing for the guard
// to refuse and nothing that leaves directly.
//
// Not bridged, and therefore still refused by the guard: WebSocket upgrades, CONNECT,
// Unix sockets and named pipes, a caller-supplied createConnection, http2, and any
// library that opens its own TCP or TLS socket. The undici package does that too, but
// it is carried by its own bridge: see dispatcher.mjs.
//
// What differs from a real socket, because a mixnet request is one message each way:
// the body is sent when the request ends and arrives in one piece (no streaming, no
// 100-continue, no trailers), the response is always reported as HTTP/1.1, the socket
// a library sees is a stand-in with no address, and the `agent` option is ignored.
import http from 'node:http';
import https from 'node:https';
import { Writable, Duplex } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';

// Headers that describe the connection a real socket would have had. The tunnel makes
// its own connection at the exit, so these must not be copied onto it. accept-encoding
// is dropped so that the answer comes back as plain bytes whatever the tunnel does.
const CONNECTION_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade',
  'expect', 'proxy-connection', 'te', 'trailer', 'accept-encoding']);

const standInSocket = (secure) => {
  const s = new Duplex({ read() {}, write(chunk, enc, cb) { cb(); } });
  const self = () => s;
  return Object.assign(s, { connecting: false, encrypted: secure, authorized: secure, remoteAddress: undefined, remotePort: undefined,
    setTimeout: self, setNoDelay: self, setKeepAlive: self, ref: self, unref: self });
};

const readHeaders = (given) => {
  const out = new Map(); // lower-case name -> { name, value }
  if (!given) return out;
  if (Array.isArray(given)) {
    // [name, value, name, value] or [[name, value], ...]
    const pairs = Array.isArray(given[0]) ? given : given.reduce((acc, x, i) => (i % 2 ? acc[acc.length - 1].push(x) : acc.push([x]), acc), []);
    for (const [name, value] of pairs) if (name !== undefined && value !== undefined) out.set(String(name).toLowerCase(), { name: String(name), value });
    return out;
  }
  for (const [name, value] of Object.entries(given)) if (value !== undefined && value !== null) out.set(name.toLowerCase(), { name, value });
  return out;
};

// http.request(url[, options][, callback]) or http.request(options[, callback]).
export function readRequestArgs(defaultProtocol, args) {
  let [a, b, c] = args;
  let opts; let callback;
  if (typeof a === 'string' || a instanceof URL) {
    const u = new URL(a);
    opts = { protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port, path: `${u.pathname}${u.search}` };
    if (u.username || u.password) opts.auth = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
    if (b && typeof b === 'object') { opts = { ...opts, ...b }; callback = c; } else callback = b;
  } else { opts = { ...(a ?? {}) }; callback = b; }
  const protocol = opts.protocol ?? defaultProtocol;
  const method = String(opts.method ?? 'GET').toUpperCase();
  const headers = readHeaders(opts.headers);
  let host = String(opts.hostname ?? opts.host ?? 'localhost');
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  const port = opts.port ?? opts.defaultPort ?? '';
  const path = opts.path ?? '/';
  if (opts.auth && !headers.has('authorization')) headers.set('authorization', { name: 'Authorization', value: `Basic ${Buffer.from(String(opts.auth)).toString('base64')}` });
  const upgrade = headers.has('upgrade') || /upgrade/i.test(String(headers.get('connection')?.value ?? ''));
  const bridgeable = (protocol === 'http:' || protocol === 'https:') && method !== 'CONNECT' && !upgrade && !opts.socketPath && !opts.createConnection;
  let url = null;
  if (bridgeable) { try { url = new URL(`${protocol}//${host}${port ? `:${port}` : ''}${path}`).href; } catch { url = null; } }
  return { bridgeable: bridgeable && url !== null, url, protocol, method, headers, path, host, timeout: opts.timeout, signal: opts.signal,
    callback: typeof callback === 'function' ? callback : null };
}

const hangUp = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
const GZIP = (buf) => buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;

class MixClientRequest extends Writable {
  #chunks = []; #headers; #url; #carry; #secure; #timer = null; #abort = new AbortController(); #sent = false;
  constructor(parsed, carry) {
    super({ autoDestroy: false });
    this.#headers = parsed.headers; this.#url = parsed.url; this.#carry = carry; this.#secure = parsed.protocol === 'https:';
    this.method = parsed.method; this.path = parsed.path; this.host = parsed.host; this.protocol = parsed.protocol;
    this.aborted = false; this.finished = false; this.reusedSocket = false; this.res = null;
    this.socket = this.connection = standInSocket(this.#secure);
    if (parsed.callback) this.once('response', parsed.callback);
    if (parsed.timeout) this.setTimeout(parsed.timeout);
    if (parsed.signal) {
      const onAbort = () => this.destroy(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', cause: parsed.signal.reason }));
      if (parsed.signal.aborted) process.nextTick(onAbort);
      else { parsed.signal.addEventListener('abort', onAbort, { once: true }); this.once('close', () => parsed.signal.removeEventListener('abort', onAbort)); }
    }
    process.nextTick(() => { if (!this.destroyed) this.emit('socket', this.socket); });
  }
  setHeader(name, value) { this.#headers.set(String(name).toLowerCase(), { name: String(name), value }); return this; }
  getHeader(name) { return this.#headers.get(String(name).toLowerCase())?.value; }
  hasHeader(name) { return this.#headers.has(String(name).toLowerCase()); }
  removeHeader(name) { this.#headers.delete(String(name).toLowerCase()); }
  getHeaderNames() { return [...this.#headers.keys()]; }
  getRawHeaderNames() { return [...this.#headers.values()].map((h) => h.name); }
  getHeaders() { return Object.fromEntries([...this.#headers].map(([k, h]) => [k, h.value])); }
  get headersSent() { return this.#sent; }
  setTimeout(ms, cb) {
    if (typeof cb === 'function') this.once('timeout', cb);
    clearTimeout(this.#timer); this.#timer = null;
    if (ms > 0 && !this.res && !this.destroyed) this.#timer = setTimeout(() => this.emit('timeout'), ms);
    return this;
  }
  setNoDelay() {} setSocketKeepAlive() {} flushHeaders() {}
  abort() { if (this.aborted) return; this.aborted = true; this.emit('abort'); this.destroy(); }
  _write(chunk, enc, cb) { this.#chunks.push(chunk); cb(); }
  _final(cb) { cb(); this.finished = true; this.#send(); }
  _destroy(err, cb) {
    clearTimeout(this.#timer); this.#timer = null;
    this.#abort.abort();
    this.socket.destroy();
    cb(err ?? (this.res ? null : hangUp())); // as with a real socket: closing before the answer is an error
  }
  async #send() {
    this.#sent = true;
    const headers = {};
    for (const [name, h] of this.#headers) if (!CONNECTION_HEADERS.has(name)) headers[name] = Array.isArray(h.value) ? h.value.join(', ') : String(h.value);
    const init = { method: this.method, headers, redirect: 'manual', signal: this.#abort.signal, via: this.#secure ? 'node:https' : 'node:http' };
    const body = Buffer.concat(this.#chunks); this.#chunks = [];
    if (body.length && this.method !== 'GET' && this.method !== 'HEAD') init.body = body;
    try {
      const answer = await this.#carry(this.#url, init);
      await new Promise((r) => setImmediate(r)); // never before 'socket' and 'finish', however fast the answer was
      if (this.destroyed) return;
      const bytes = this.method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await answer.arrayBuffer());
      if (this.destroyed) return;
      this.#deliver(answer, bytes);
    } catch (e) { if (!this.destroyed) this.destroy(e instanceof Error ? e : new Error(String(e))); }
  }
  #deliver(answer, bytes) {
    const res = new http.IncomingMessage(this.socket);
    res.statusCode = answer.status;
    res.statusMessage = answer.statusText || http.STATUS_CODES[answer.status] || '';
    res.httpVersionMajor = 1; res.httpVersionMinor = 1; res.httpVersion = '1.1';
    res.req = this;
    const headers = {}; const raw = [];
    answer.headers.forEach((value, name) => { if (name !== 'set-cookie') { headers[name] = value; raw.push(name, value); } });
    const cookies = answer.headers.getSetCookie?.() ?? [];
    if (cookies.length) { headers['set-cookie'] = cookies; for (const c of cookies) raw.push('set-cookie', c); }
    // The request asked for plain bytes. If the answer still names gzip but the bytes
    // are not gzip, the tunnel has already decoded it: say so, or the library would
    // try to decode it a second time.
    if (/gzip/i.test(headers['content-encoding'] ?? '') && !GZIP(bytes)) {
      delete headers['content-encoding'];
      for (let i = raw.length - 2; i >= 0; i -= 2) if (raw[i] === 'content-encoding') raw.splice(i, 2);
    }
    if (headers['content-length'] !== undefined && this.method !== 'HEAD') {
      headers['content-length'] = String(bytes.length);
      for (let i = 0; i < raw.length; i += 2) if (raw[i] === 'content-length') raw[i + 1] = String(bytes.length);
    }
    res.headers = headers; res.rawHeaders = raw;
    this.res = res;
    clearTimeout(this.#timer); this.#timer = null;
    const heard = this.emit('response', res);
    if (bytes.length) res.push(bytes);
    res.push(null);
    res.complete = true;
    res.once('end', () => process.nextTick(() => { res.destroy(); this.destroy(); }));
    if (!heard) res.resume(); // nobody asked for the answer: discard it, as Node does
  }
}

let installed = null;
// carry(url, init) must answer with a fetch Response: in Nymwatch it is mixFetch.
// passthrough() says when a call must reach the real http module untouched: the Nym
// SDK's own calls, which the guard then allows or refuses like any other socket.
export function installHttpBridge({ carry, passthrough = () => false }) {
  if (installed) return installed.uninstall;
  const original = { http: { request: http.request, get: http.get }, https: { request: https.request, get: https.get } };
  const stats = { bridged: 0, passedThrough: 0 };
  const wrap = (mod, name, protocol) => function request(...args) {
    let parsed = null;
    try { parsed = readRequestArgs(protocol, args); } catch { parsed = null; }
    if (!parsed?.bridgeable || passthrough()) { stats.passedThrough++; return original[name].request.apply(mod, args); }
    stats.bridged++;
    return new MixClientRequest(parsed, carry);
  };
  http.request = wrap(http, 'http', 'http:');
  https.request = wrap(https, 'https', 'https:');
  http.get = function get(...args) { const req = http.request(...args); req.end(); return req; };
  https.get = function get(...args) { const req = https.request(...args); req.end(); return req; };
  syncBuiltinESMExports(); // so that `import { request } from 'node:https'` is bridged too
  const uninstall = () => {
    Object.assign(http, original.http); Object.assign(https, original.https);
    syncBuiltinESMExports(); installed = null;
  };
  installed = { uninstall, stats };
  return uninstall;
}
export const getBridgeStats = () => (installed ? { ...installed.stats } : null);
