// The Markdown report must say NO in bold when a check fails, and must never turn a
// failure into a pass by the way it prints it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../src/render.mjs';

const stat = { median: 30, min: 20, max: 40, runs: 5 };
const base = () => ({
  generatedAt: '2026-01-01T00:00:00.000Z', node: 'v24', platform: 'test', runsPerFlow: 5,
  verdict: { noAppDestinationReachedDirectly: true, noUnexpectedClearnetHost: true, allProbesRefused: true, failedClosedWhenTunnelWasCut: true, tunnelReopenedByItself: true, sourceIpDiffers: true, allFlowsWorked: true },
  totals: { mixnetRequests: 10, socketEventsWhileLocked: 30, refusals: 22 },
  flows: [{ title: 'Portfolio', network: 'BSC', destination: 'rpc.example', route: 'mixnet', failure: null }],
  mixnetDestinations: [{ host: 'rpc.example', requests: 10, rpcMethods: ['eth_call'] }, { host: 'echo.example', requests: 1, rpcMethods: [] }],
  clearnetExceptions: [{ host: 'validator.nymtech.net', kind: 'tcp', port: 443, role: 'nym-api', count: 3 }, { host: 'gw.example', kind: 'tcp', port: 9001, role: 'entry-gateway', count: 2 }],
  sourceIp: { withoutMixnet: 'redacted', withMixnet: '203.0.113.9', differs: true, echoService: 'echo.example' },
  tunnel: { setupMs: 9000, entryGatewayHosts: ['gw.example'], iprCandidates: 600 },
  bypassProbes: [{ id: 'fetch', layer: 'HTTP', what: 'fetch("x")', outcome: 'refused', refusalsRecorded: 1 }, { id: 'udp', layer: 'UDP', what: 'dgram', outcome: 'refused', refusalsRecorded: 1 }],
  tunnelLoss: { socketsCut: 1, requestsDuringOutage: [{ answered: false, ms: 8000 }], healed: { ok: true, ms: 20000, block: 123 }, recoveries: [{ ok: true, reopenMs: 9000 }], outageToFirstAnswerMs: 36000 },
  leaksDuringOutage: 0, appHostLookups: 0, maxReopenings: 23,
  latency: [{ title: 'Portfolio', direct: stat, mixnetFirstCallMs: 9000, mixnet: stat }],
});

test('a clean run has seven result rows, all yes, and no bold NO', () => {
  const md = renderMarkdown(base());
  assert.equal(md.split('\n').filter((l) => /\| yes \|$/.test(l)).length, 7);
  assert.ok(!md.includes('**NO**'));
});
for (const key of Object.keys(base().verdict)) {
  test(`a failed "${key}" is printed as a bold NO`, () => {
    const r = base(); r.verdict[key] = false;
    assert.equal(renderMarkdown(r).split('**NO**').length - 1, 1);
  });
}
test('the seven sections are numbered in order', () => {
  const heads = renderMarkdown(base()).split('\n').filter((l) => /^## \d/.test(l)).map((l) => l.slice(3, 4));
  assert.deepEqual(heads, ['1', '2', '3', '4', '5', '6', '7']);
});
test('a probe that was not refused stands out and lowers the count', () => {
  const r = base(); r.bypassProbes[1].outcome = 'NOT REFUSED'; r.bypassProbes[1].refusalsRecorded = 0;
  const md = renderMarkdown(r);
  assert.ok(md.includes('**NOT REFUSED**'));
  assert.ok(md.includes('1 of 2 refused.'));
});
test('a request answered while the tunnel was down is shown as answered, in bold', () => {
  const r = base(); r.tunnelLoss.requestsDuringOutage = [{ answered: true, ms: 50 }];
  assert.ok(renderMarkdown(r).includes('**answered** in 50 ms'));
});
test('a tunnel that did not reopen is shown as failed', () => {
  const r = base(); r.tunnelLoss.healed = { ok: false, ms: 60000, error: 'timed out' }; r.tunnelLoss.recoveries = [{ ok: false, error: 'no gateway' }];
  const md = renderMarkdown(r);
  assert.ok(md.includes('**failed**: timed out'));
  assert.ok(md.includes('**no**: no gateway'));
});
test('an unexplained direct host is called a leak', () => {
  const r = base(); r.clearnetExceptions.push({ host: 'rpc.example', kind: 'tcp', port: 443, role: 'UNEXPECTED', count: 1 });
  assert.ok(renderMarkdown(r).includes('Treat as a leak.'));
});
test('a flow that failed shows its error instead of ok', () => {
  const r = base(); r.flows[0].failure = 'boom';
  assert.ok(renderMarkdown(r).includes('failed: boom'));
});
test('a plain HTTPS destination is not given JSON-RPC methods', () => {
  assert.ok(renderMarkdown(base()).includes('| `echo.example` | 1 | (plain HTTPS) |'));
});
test('the note about the hidden IP is printed only when the IP was hidden', () => {
  assert.ok(renderMarkdown(base()).includes('left out of the published file'));
  const r = base(); r.sourceIp.withoutMixnet = '198.51.100.7';
  assert.ok(!renderMarkdown(r).includes('left out of the published file'));
});
test('a local lookup of a wallet destination is called out', () => {
  const r = base(); r.appHostLookups = 2;
  assert.ok(renderMarkdown(r).includes('**2 lookup(s) of a wallet destination were made locally.**'));
});
test('a host the SDK opened but did not name as its gateway is flagged', () => {
  const r = base(); r.clearnetExceptions.push({ host: 'odd.example', kind: 'tcp', port: 443, role: 'sdk-other', count: 1 });
  assert.ok(renderMarkdown(r).includes('look at it before trusting this run'));
});
test('the relay flow says what the node did with the transaction', () => {
  const r = base();
  r.flows = [{ title: 'Relay', network: 'testnet', destination: 'rpc.example', route: 'mixnet', failure: null, sample: { accepted: false, nodeAnswer: 'insufficient funds' } }];
  assert.ok(renderMarkdown(r).includes('ok, delivered; the node answered: insufficient funds'));
  r.flows[0].sample = { accepted: true, mined: true, hash: '0xabc', block: 7 };
  assert.ok(renderMarkdown(r).includes('mined in block 7: `0xabc`'));
});
