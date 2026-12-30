# Nymwatch

Put a BNB Chain wallet, app or agent behind the [Nym mixnet](https://nym.com) without rewriting it, and get a measured report of every connection it tried to open.

When a wallet shows you a balance, or an agent asks PancakeSwap for a price, it has just told an RPC provider "this IP address cares about this account and this trade". Do that a few times and the provider can tie your addresses to each other and to where you are. Sending those requests through the mixnet fixes that, but only if *all* of them go through it. One library that opens its own socket, one DNS lookup, one fallback when the tunnel drops, and the address is out.

Nymwatch is built around that second half. It sends the traffic through the mixnet, refuses the other ways a Node.js program opens a connection, and writes its report from what it recorded, not from what the code intends. What it cannot stop is listed at the end, not left out.

Built for the Nym track of the BNB Privacy Hackathon.

## Try it in two minutes

Requires Node.js 22 or later (the published measurements were taken on Node.js 24). No account, API key or wallet is needed.

```
git clone https://github.com/promptbiblejp/nymwatch
cd nymwatch
npm install
npm test
npm run demo
```

`npm run demo` is `node --import ./src/register.mjs examples/agent.mjs`. [`examples/agent.mjs`](examples/agent.mjs) is an ordinary agent: plain viem with its `http` transport, not one line about Nym. It asks PancakeSwap for a price, reads a balance, calls a helper that uses `node:https` instead of `fetch` (as ethers and axios do), and then makes a mistake real code makes: it opens a WebSocket for a block subscription. Run it without the flag (`node examples/agent.mjs`) and it talks to the RPC directly. Run it with the flag:

```
[nymwatch] tunnel ready in 11425 ms; fetch() now goes through the mixnet, http.request(), https.request() and undici too, everything else is refused
the outside world sees this agent as: <IP of a mixnet exit>
PancakeSwap: 1 BNB = 457.45 USDT
balance: 0.0010 BNB
a helper using node:https is seen as: <IP of a mixnet exit>
side channel: the WebSocket was refused by nymwatch
[nymwatch] 4 request(s) through the mixnet to 2 host(s); 1 direct attempt(s) refused; direct connections only to Nym: yes
[nymwatch] report: nymwatch-report.json
```

The price, the balance and the `node:https` helper all arrived through a mixnet exit. The WebSocket was refused before a packet left, and it is in the report. The program then ends by itself; the tunnel does not keep it alive.

## What is in here

| Part | What it does |
| --- | --- |
| `node --import ./src/register.mjs your.mjs` | Puts an existing Node.js program behind the mixnet with no code change. `fetch()`, `http.request()`, `https.request()` and the undici package go through the tunnel; other attempts to open a connection are refused; a routing report for that program is written on exit. |
| `nymHttp()` from [`src/viem.mjs`](src/viem.mjs) | A viem transport for code you do control. Use it where you would use `http()`. |
| `npm run wallet -- <address>` | A watch-only BNB Chain wallet built on the above: balances, BEP-20 tokens, a PancakeSwap quote, gas, account facts, opBNB, and relaying a signed transaction. |
| `docs/` | The same wallet as a static page, live at https://promptbiblejp.github.io/nymwatch/. No build step, no CDN, no wallet connection. |
| `npm run report` | Runs every flow with and without the mixnet, attacks its own guard, cuts its own tunnel, and writes [`out/routing-report.md`](out/routing-report.md) from what it measured. |
| `npm run soak` | A long watch with the tunnel cut on purpose several times. Writes [`out/soak.md`](out/soak.md). |
| `compat/` | Ten real libraries in thirteen versions (ethers 6 and 5, web3.js, axios, node-fetch, cross-fetch, got, ky, superagent, undici 7, 6 and 5, ws), unchanged, run under Nymwatch against BNB Chain. Writes [`out/compat.md`](out/compat.md). |
| `npm test` | 175 tests of the guard, the probes, the report text and the offline parts of the tunnel code, without touching the network. The tunnel itself is exercised by `npm run report` and `npm run soak`, not by unit tests. |

## The routing report

[`out/routing-report.md`](out/routing-report.md) is the report the track asks for. It is generated, not written: run `npm run report` and you get your own, with your own numbers. It contains

1. every outbound flow, marked mixnet or clearnet, with the JSON-RPC methods that actually went through the tunnel;
2. every host the process connected to directly, and why (the Nym API, and the entry gateway the SDK chose);
3. the source IP an echo service sees with and without the mixnet;
4. 22 deliberate attempts to get out without the mixnet, and what happened to each;
5. what happens when the tunnel is lost;
6. latency for six real flows with and without the mixnet;
7. the limits of the measurement.

The published copy leaves out the direct IP of the machine that ran it. Set `NYMWATCH_SHOW_IP=1` to print your own.

## How the bypass prevention works

**In Node.js** ([`src/guard.mjs`](src/guard.mjs)). The guard is the first import. It wraps the calls a Node.js program uses to open an outbound connection, or to hand the job to something that can:

| Layer | What is wrapped | Probes in the report |
| --- | --- | --- |
| HTTP | `fetch`, and through the socket layer `http`, `https`, `http2`, `WebSocket` | 7 |
| TCP | `net.Socket.prototype.connect`, which `tls` and everything above it end up calling, IPv4 and IPv6 | 3 |
| UDP | `dgram` send and connect, which is how QUIC, STUN and a hand-written DNS client leave | 2 |
| DNS | `lookup`, all `resolve*`, `reverse`, `Resolver` objects, callback, promise and `util.promisify` forms | 4 |
| Process | `spawn`, `exec`, `fork` and the sync forms; worker threads | 4 |
| Native | native addons, raw socket bindings | 2 |

Each call is written to a ledger. When the tunnel is opened the guard goes into strict mode, and connections that were already open are closed, so nothing from before the lock stays usable. From then on a call is allowed only if it goes to the Nym API, or to a host the Nym SDK itself connected to. The entry gateway is not known in advance, so the guard tracks the SDK's setup call, and the work that follows from it, with `AsyncLocalStorage`; the app's own code runs outside that context and cannot add a host. Other calls are refused before a packet leaves. Named imports are covered as well (`import { lookup } from 'node:dns'` reads a snapshot of the module; the guard refreshes the snapshots). A developer who forgets to pass the mixnet transport to a client gets an error, not a silent leak.

The report does not take "the SDK opened it" as proof that a host is the gateway. It marks a host as the entry gateway only if the SDK also logged that it opened its gateway WebSocket there; anything else the SDK opened is listed separately and fails the check.

**In the browser** ([`docs/index.html`](docs/index.html), [`docs/app.js`](docs/app.js)). The page ships with a Content-Security-Policy that allows the Nym API over HTTPS and WebSocket connections. It cannot name the WebSocket host, because the gateway is chosen at run time; no RPC host is allowed over HTTPS, and the page sends nothing of its own in this phase. When the tunnel is ready the page adds a second policy, `connect-src 'none'`, for the document itself. From then on the document can reach the network only by handing a request to the Nym tunnel worker through `mixFetch`.

The "Try to get around it" button makes seventeen attempts and shows the result of each. Each attempt uses an address of its own and counts as refused only when the browser reports a refusal for that address; an attempt that gives no result is shown as "no result" and not counted. In Chrome, 16 are stopped: 15 by the browser (fetch in two forms, XHR, WebSocket, EventSource, beacon, image, CSS image, script, stylesheet, iframe, audio, font, form, a new worker) and one by the page (WebRTC, which Nymwatch removes from its own window). One is not stopped, and the page says so: WebRTC taken back from a new empty frame. Chrome does not act on the policy directive for WebRTC, so a page cannot stop code that is written to escape this way. Navigation is in the same class: no policy stops a script from sending the whole page elsewhere.

Live page: https://promptbiblejp.github.io/nymwatch/

## Libraries that do not use fetch

A lot of Node.js code never calls `fetch`. ethers, axios, web3.js (through node-fetch), got and superagent build their requests with `http.request()` or `https.request()`. A guard that only refuses those calls is safe, but the program then has to be changed before it runs behind the mixnet at all.

Under `register.mjs` those two calls are answered by the tunnel instead ([`src/bridge.mjs`](src/bridge.mjs)). The request the library built is sent with the same mixnet fetch, and the library gets back an ordinary `http.IncomingMessage`. No socket is opened for it, so nothing leaves directly, and the report marks each destination with the way the request came in (`fetch`, `node:http`, `node:https`, `undici`).

The undici package is the third way out. Its `request()`, `stream()` and its own `fetch()` never touch `http.request()`; undici opens the TLS socket itself. But every copy of undici, the one inside Node.js and the ones from npm, asks one shared place where to send a request: the global dispatcher. Under `register.mjs` that dispatcher is Nymwatch's ([`src/dispatcher.mjs`](src/dispatcher.mjs)): it sends the request with the mixnet fetch and hands the answer back through the handler undici gave it, so undici's own redirect and retry interceptors keep working on top. It works with undici 7, 6 and 5: the two shapes of handler they use are both understood, and the `maxRedirections` option of 5 and 6, which undici's own Agent would have followed, is followed through the tunnel.

Measured through the real mixnet with the libraries themselves, unchanged, against BNB Smart Chain mainnet ([`out/compat.md`](out/compat.md) has every row; `cd compat && npm install && npm run compat` produces your own):

| Library | Cases | Without the bridge | With the bridge |
| --- | --- | --- | --- |
| ethers 6.18 | block number, balance, PancakeSwap quote; six calls in one batch; a full block; a node error | refused | 4 of 4 through the mixnet |
| ethers 5.8 | block number and balance; four calls at once | refused | 2 of 2 |
| web3.js 4.16 | block number, balance, chain id; a contract read; `BatchRequest` | refused | 3 of 3 |
| axios 1.23 | POST; five at once; a redirect; a 404; a timeout; an abort; a stream | refused | 7 of 7 |
| node-fetch 3.3 | POST; a redirect; an abort | refused | 3 of 3 |
| cross-fetch 4.1 | POST | refused | 1 of 1 |
| got 14.6 | POST; a redirect with a timeout set; a 404 | refused | 3 of 3 |
| superagent 10.4 | POST; a redirect with a query string; a 404 | refused | 3 of 3 |
| ky 1.14 | POST (ky uses `fetch`) | 1 of 1 | 1 of 1 |
| undici 7.30, the npm package | `request()`; six at once; its own `fetch()`; `stream()`; a redirect through its redirect interceptor; a 404 | refused | 6 of 6 |
| undici 6.29 | the same, and a redirect through its `maxRedirections` option | refused | 7 of 7 |
| undici 5.29 | the same as 7, with the redirect through its `maxRedirections` option | refused | 6 of 6 |
| undici 7, 6 and 5 with an `Agent` of their own | `request()` with `dispatcher: new Agent()`, which opens its own TLS socket | refused | refused, 3 of 3 |
| ws 8.23 | a WebSocket to a BNB Chain node | refused | refused |

In total 1 of 46 HTTP cases worked before and 46 of 46 work now; the four that cannot be carried are refused both times; connections to anything but Nym: 0 in both runs. Worked is read from Nymwatch's ledger, not from the library: the case's own check held and the requests are in the mixnet ledger.

The tunnel was also cut on purpose, twice, while undici, `fetch` and `https.request` were in use under `register.mjs`: 12 of 12 requests were answered, the first after each cut once the tunnel was back, and nothing left directly.

The same was first measured with Node's own `http` and `https` modules, 12 of 12:

| Check | Result |
| --- | --- |
| `https.get` to an IP echo service | answered, sees a mixnet exit |
| `https.request` POST, `eth_blockNumber` on BNB Smart Chain | answered |
| The same with `Accept-Encoding: gzip, deflate, br` | answered, readable |
| `https.request` POST, `eth_chainId` on opBNB | `0xcc` |
| A full block with its transactions (123 kB) | complete, 65 transactions, 32.8 s |
| Plain `http.request` | answered |
| A redirect | returned as 301 with its `Location`, not followed, as Node does |
| `HEAD` | status, no body |
| Raw TCP, raw TLS, a WebSocket upgrade through `https.request`, the built-in `WebSocket` | all four still refused |

What is not carried, and is still refused: WebSocket, CONNECT, Unix sockets and pipes, a caller's own `createConnection`, HTTP/2, and a library that opens its own TCP or TLS socket. undici is carried only when it uses the global dispatcher: a request sent through an `Agent`, `Pool`, `Client` or `ProxyAgent` the program made itself is refused. What differs from a real socket: a mixnet request is one message each way, so a body is sent when the request ends and the answer arrives in one piece; there is no streaming (a server-sent event stream does not work), and the `agent` option is ignored. `NYMWATCH_BRIDGE=0` turns the bridge off, and those calls are refused as before.

## When the tunnel is lost

A wallet that falls back to a direct connection when the tunnel drops leaks at the one moment the user cannot see it. Nymwatch has no fallback: the guard stays in strict mode, and a request either waits for the tunnel or fails.

The Nym SDK does not notice a lost gateway connection on its own (its state stays "ready") and cannot open a second tunnel in the same loaded copy. Nymwatch detects the silence by timeout, loads a fresh copy of the SDK, opens a new tunnel, and, if that one does not answer either, tries once more with another. A request is then sent again only when that is safe: a GET, or a JSON-RPC call. Any other request fails with a clear error once the tunnel is back, because Nymwatch cannot know whether sending it twice does harm.

A slow answer is not a lost tunnel. A large answer takes long through a mixnet (measured: a 444 kB block in 92 s), and the SDK reports no progress while it arrives. Treating that silence as a dead tunnel threw away a working tunnel and lost the answer. So when the timeout passes, Nymwatch first sends a tiny request to the same server. If that is answered within 12 seconds the tunnel is alive, and the original request keeps waiting, up to five minutes (`NYMWATCH_MAX_WAIT_MS`). Only when the tiny request gets no answer either is the tunnel reopened. The price is that a real loss is noticed up to 12 seconds later (`NYMWATCH_PROBE_MS`).

A server that is down is not a lost tunnel either. Silence from one server used to be read as a dead tunnel: one request to a port that never answers took 224 s, threw away two working tunnels and ended with an error that blamed the tunnel. Now, once a request has been silent for 15 seconds, Nymwatch also asks a server that has already answered through the mixnet. If that one answers, the tunnel is kept and the request fails with `ENYMWATCH_HOST_UNREACHABLE`: measured three times in a row, 42 s each, no tunnel reopened. No new destination is contacted for this, only servers the program has already used, and only through the mixnet. When no other server has answered yet, there is nothing to compare with and the tunnel is reopened as before.

`npm run report` cuts the tunnel once and measures this; `npm run soak` does it repeatedly over a longer watch. Results are in [`out/routing-report.md`](out/routing-report.md) section 5 and [`out/soak.md`](out/soak.md).

## BNB Chain

- BNB Smart Chain mainnet: BNB balance, BEP-20 balances through Multicall3, a PancakeSwap V2 quote, chain head, gas price, nonce, code.
- opBNB mainnet: balance and head for the same address.
- BNB Smart Chain testnet: relaying a signed transaction with `eth_sendRawTransaction`. Without a key, it signs with a throwaway key made in memory and records the node's answer. With `NYMWATCH_TESTNET_KEY` set to a funded testnet key, it sends a real 0-value transfer and waits until it is mined; the key is used to sign locally, and the direct baseline of the report never sends it.
- Endpoints are the public ones from the BNB Chain documentation. Calls that are made together are sent as one JSON-RPC batch, which matters when each round trip crosses the mixnet.

## Use it in your own code

Without changing the program, from a clone of this repository:

```
node --import /path/to/nymwatch/src/register.mjs your-agent.mjs
```

On Windows, write that path as a URL (`file:///C:/path/to/nymwatch/src/register.mjs`) or relative to the folder you start from (`./nymwatch/src/register.mjs`); Node does not take a drive-letter path there, nor in the `import` below.

`NYMWATCH_REPORT=path` chooses where the report goes (by default `nymwatch-report.json` in the folder you start it from); `NYMWATCH_QUIET=1` silences the status lines. Code that uses `fetch` (viem's `http` transport, most SDKs) or `http.request()` / `https.request()` goes through the mixnet. Code that opens connections any other way is refused, which is the point: you find out. Give your client a timeout of 30 seconds or more; the first request through a mixnet takes around ten.

In code you control:

```js
import { createPublicClient } from 'viem';
import { bsc } from 'viem/chains';
import { openTunnel, nymHttp } from '/path/to/nymwatch/src/viem.mjs';

await openTunnel(); // locks the process; call it before the first request
const client = createPublicClient({ chain: bsc, transport: nymHttp('https://bsc-dataseed.bnbchain.org') });
```

## What Nymwatch does not do

- It is watch-only. It never stores a key and never asks you to connect a wallet. Without `NYMWATCH_TESTNET_KEY`, the relay flow signs with a key made in memory for that one call, which holds no funds, so the node answers "insufficient funds". That shows a signed payload leaves through the mixnet; it is not a successful transfer.
- The mixnet hides who is asking. The RPC provider at the exit still sees which address is asked about. On-chain address privacy is a different problem and is out of scope for this track.
- The mixnet is slower than a direct connection: seconds, not milliseconds. The report gives the numbers.
- The guard lives in the same process as the code it watches. It is not a sandbox. Code that sets out to defeat it can (for example by keeping a reference to a function taken before the guard loaded), so the guard must be the first import, and against a hostile program you also want an operating-system firewall rule. It is built to catch mistakes and careless dependencies, and to prove what happened.
- It records calls that open connections, not packets. It does not watch inbound listening, and it does not see file access to network shares.
- Once locked, it refuses child processes, worker threads and native addons outright, because it cannot see inside them. A program that needs them will not run under `register.mjs`. A `fetch` to `localhost` is sent through the mixnet like any other, so it does not reach your own machine, and other connections to `localhost` are refused; `data:` and `blob:` fetches work.
- One process can reopen its tunnel 23 times (each reopening loads a fresh copy of the SDK, about 20 MB). After that it stops with a clear error and must be restarted. In one of two 30-minute watches the tunnel went silent by itself once, so a process that runs for days needs a supervisor that restarts it.
- A JSON-RPC call that is sent again after a reopening may reach the RPC twice. For a signed transaction the second copy is rejected as already known, so the caller can see an error for a transaction that was in fact accepted; check by hash.
- TLS options a caller passes to `https.request()` (`ca`, `cert`, `key`, `rejectUnauthorized`, `servername`, a custom `agent`) are not applied: the TLS connection to the server is made by the Nym SDK, which checks the certificate itself. Measured through the mixnet: a server with a self-signed certificate fails with `invalid peer certificate: UnknownIssuer`, and `rejectUnauthorized: false` does not change that. A program that needs a private CA or a client certificate will not work through the tunnel. With undici such options live in an `Agent` of the program's own, and that is refused (see the table above).
- A JSON-RPC call is recognised by its body, whether it is given as `fetch(url, { body })` or inside a `Request` object. A `POST` that is not JSON-RPC is never sent a second time.
- In the browser, WebRTC and navigation cannot be switched off by a page (see above).

## License

MIT. The Nym SDK packages are Apache-2.0 and belong to Nym Technologies SA. The browser demo ships copies of two of them in `docs/vendor/`; their versions and the two small changes made to them are in [`docs/vendor/VERSIONS.txt`](docs/vendor/VERSIONS.txt), and the license text is in [`docs/vendor/LICENSE-APACHE-2.0.txt`](docs/vendor/LICENSE-APACHE-2.0.txt).
