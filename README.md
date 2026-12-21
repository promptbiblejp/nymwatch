# Nymwatch

A watch-only BNB Chain wallet that only speaks through the [Nym mixnet](https://nym.com), and proves it.

When a wallet shows you a balance, it has just told an RPC provider "this IP address cares about this account". Do that a few times and the provider can tie your addresses to each other and to where you are. Nymwatch sends every one of those questions through the mixnet, so the provider sees a mixnet exit instead of you.

Nymwatch does not ask you to take that on trust. It records every connection the program opens, refuses the ones that are not the mixnet, and writes the routing report from those records.

Built for the Nym track of the BNB Privacy Hackathon.

## What is in here

| Part | What it does |
| --- | --- |
| `npm run wallet -- <address>` | The wallet as a command-line tool. Balances, BEP-20 tokens, gas, account facts, opBNB, and relaying a signed transaction. |
| `docs/` | The same wallet as a static page, live at https://promptbiblejp.github.io/nymwatch/. No build step, no CDN, no wallet connection. |
| `npm run report` | Runs every flow with and without the mixnet and writes [`out/routing-report.md`](out/routing-report.md) from what it measured. |
| `npm test` | Checks the guard and the ABI helpers without touching the network. |

## The routing report

[`out/routing-report.md`](out/routing-report.md) is the report the track asks for. It is generated, not written: run `npm run report` and you get your own, with your own numbers. It contains

1. every outbound flow, marked mixnet or clearnet, with the JSON-RPC methods that actually went through the tunnel;
2. every host the process contacted directly, and why;
3. the source IP an echo service sees with and without the mixnet;
4. five deliberate attempts to get out without the mixnet, and what happened to each;
5. latency for five real flows with and without the mixnet;
6. the limits of the measurement.

The published copy leaves out the direct IP of the machine that ran it. Set `NYMWATCH_SHOW_IP=1` to print your own.

## How the bypass prevention works

**In Node.js** ([`src/guard.mjs`](src/guard.mjs)). The guard is imported before anything else and replaces `net.Socket.prototype.connect`, `dns.lookup` and `fetch`. Every TCP socket in the process passes through the first of these, whoever opens it: our code, viem, the Nym SDK, `https`, `WebSocket`. Each call is written to a ledger. Once the tunnel is open the guard is strict: the Nym API and the entry gateway the SDK chose are allowed, and everything else is refused before a packet leaves. A developer who forgets to pass the mixnet fetch to a client gets an error, not a silent leak. The report tries exactly that mistake.

**In the browser** ([`docs/index.html`](docs/index.html), [`docs/app.js`](docs/app.js)). The page ships with a Content-Security-Policy whose `connect-src` lists only the Nym API and WebSocket gateways. No RPC host is on it. When the tunnel is ready the page adds a second policy, `connect-src 'none'`, for the document itself. From then on the only code that can reach the network is the Nym tunnel worker, and the page can only talk to it through `mixFetch`. The "Try to get around it" button makes five attempts (`fetch`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, an image request) and shows the browser refusing them. Two honest details: the first policy has to allow `wss:` to any host, because the gateway is not known before the SDK picks one, so the page sends nothing of its own until the second policy is in place; and Chrome reports no policy violation event for a refused WebSocket, so that attempt is judged by whether the connection opens.

Live page: https://promptbiblejp.github.io/nymwatch/ (checked in Chrome: tunnel ready in 13 to 21 seconds over two runs, balances loaded with two requests through the mixnet, five of five bypass attempts refused).

## BNB Chain

- BNB Smart Chain mainnet: BNB balance, BEP-20 balances through Multicall3, chain head, gas price, nonce, code.
- opBNB mainnet: balance and head for the same address.
- BNB Smart Chain testnet: relaying a signed transaction with `eth_sendRawTransaction`.
- Endpoints are the public ones from the BNB Chain documentation. Calls that are made together are sent as one JSON-RPC batch, which matters when each round trip crosses the mixnet.

## Run it

Requires Node.js 22 or later. No account, API key or wallet is needed.

```
npm install
npm test
npm run wallet -- 0x8894E0a0c962CB723c1976a4421c95949bE2D4E3
npm run report
```

For the page, run `node scripts/build-web.mjs` once to copy the Nym SDK into `docs/vendor`, then serve the `docs` folder with any static file server.

## What Nymwatch does not do

- It is watch-only. It never holds a key and never asks you to connect a wallet. The relay flow signs with a key that is made in memory for that one call and holds no funds, so the node answers "insufficient funds". It shows that a signed payload leaves through the mixnet; it is not a successful transfer.
- The mixnet hides who is asking. The RPC provider at the exit still sees which address is asked about. On-chain address privacy is a different problem and is out of scope for this track.
- The mixnet is slower than a direct connection: seconds, not milliseconds. The report gives the numbers.
- The Node.js guard covers `net`, `tls`, `http`, `https`, `fetch`, `WebSocket` and `dns.lookup` in its own process. It does not see child processes, native addons or `dns.resolve*`. The wallet uses none of them.
- While the tunnel is being set up, the SDK chooses its entry gateway and the guard lets it. The wallet sends nothing during that window.

## License

MIT. The Nym SDK packages are Apache-2.0 and belong to Nym Technologies SA.
