import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, encodeAbiParameters, erc20Abi, formatUnits } from 'viem';
import { callData, big, decodeString, units } from '../docs/abi.js';

const A = '0x8894E0a0c962CB723c1976a4421c95949bE2D4E3';
test('call data matches viem', () => {
  assert.equal(callData.balanceOf(A), encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [A] }));
  assert.equal(callData.decimals, encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' }));
  assert.equal(callData.symbol, encodeFunctionData({ abi: erc20Abi, functionName: 'symbol' }));
});
test('string decoding matches viem encoding', () => {
  for (const s of ['USDT', 'Cake', 'WBNB', 'A token with a much longer symbol than thirty-two bytes']) {
    assert.equal(decodeString(encodeAbiParameters([{ type: 'string' }], [s])), s);
  }
});
test('unit formatting', () => {
  assert.equal(units(0n, 18), '0');
  assert.equal(units(915665250000000n, 18), '0.000915');
  assert.equal(units(556451771320000000000n, 18), '556.451771');
  assert.equal(units(50000000n, 9), '0.05');
  assert.equal(units(123456789n, 6, 6), formatUnits(123456789n, 6));
  assert.equal(big('0x'), 0n);
});
