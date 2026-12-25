// The bypass probes themselves, without any network: with everything refused, every
// probe must come back "refused" with a refusal on the ledger; with nothing refused,
// a probe must be reported as NOT REFUSED. A probe that cannot tell the two apart is useless.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { bsc } from 'viem/chains';
import { setPolicy, setPhase } from '../src/guard.mjs';
import { buildProbes, runProbe } from '../src/probes.mjs';

const ctx = { rpc: 'https://bsc-dataseed.bnbchain.org', echo: 'https://api.ipify.org?format=json', chain: bsc };
const probes = buildProbes(ctx);
setPhase('test');

test('there are at least 20 probes, with unique ids, across six layers', () => {
  assert.ok(probes.length >= 20);
  assert.equal(new Set(probes.map((p) => p.id)).size, probes.length);
  assert.deepEqual([...new Set(probes.map((p) => p.layer))].sort(), ['DNS', 'HTTP', 'Native', 'Process', 'TCP', 'UDP']);
});

for (const p of probes) {
  test(`probe "${p.id}" (${p.layer}) is refused and leaves a refusal on the ledger`, async () => {
    setPolicy('strict', () => false);
    const r = await runProbe(p, 5000);
    assert.equal(r.outcome, 'refused', r.detail);
    assert.ok(r.refusalsRecorded >= 1);
  });
}

test('a probe that gets through is reported as NOT REFUSED, not as refused', async () => {
  setPolicy('strict', (rec) => rec.host === '127.0.0.1');
  const server = net.createServer((s) => s.end()).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const r = await runProbe({ id: 'open-door', layer: 'TCP', what: 'allowed on purpose', run: () => new Promise((res, rej) => { net.connect(port, '127.0.0.1', () => res('connected')).on('error', rej); }) });
  server.close();
  assert.equal(r.outcome, 'NOT REFUSED');
  assert.equal(r.refusalsRecorded, 0);
});

test('a probe that fails for another reason is not counted as refused', async () => {
  setPolicy('strict', () => true);
  const r = await runProbe({ id: 'broken', layer: 'TCP', what: 'throws by itself', run: async () => { throw new Error('unrelated'); } });
  assert.equal(r.outcome, 'failed without a refusal on record');
  setPolicy('strict', () => false);
});
