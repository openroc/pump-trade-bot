import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applySlippageCeiling,
  applySlippageFloor,
  bpsOf,
  formatUnits,
  parseUnits,
} from '../util/decimal.js';

test('parseUnits converts decimals to base units exactly', () => {
  assert.equal(parseUnits('1', 9), 1_000_000_000n);
  assert.equal(parseUnits('0.02', 9), 20_000_000n);
  assert.equal(parseUnits('0.000000001', 9), 1n);
  assert.equal(parseUnits('12.34', 6), 12_340_000n);
  assert.equal(parseUnits('0', 18), 0n);
});

test('parseUnits rejects malformed input and over-precise amounts', () => {
  assert.throws(() => parseUnits('abc', 9));
  assert.throws(() => parseUnits('1.2.3', 9));
  assert.throws(() => parseUnits('', 9));
  assert.throws(() => parseUnits('1.1234567', 6), /more than 6 decimals/);
});

test('formatUnits round-trips parseUnits', () => {
  for (const [value, decimals] of [
    ['1', 9],
    ['0.02', 9],
    ['123.456', 6],
    ['0', 18],
  ] as const) {
    assert.equal(formatUnits(parseUnits(value, decimals), decimals), value);
  }
});

test('formatUnits trims trailing zeros', () => {
  assert.equal(formatUnits(1_500_000n, 9), '0.0015');
  assert.equal(formatUnits(2_000_000_000n, 9), '2');
});

test('slippage floor and ceiling use basis points', () => {
  // 5% slippage (500 bps)
  assert.equal(applySlippageFloor(1000n, 500), 950n);
  assert.equal(applySlippageCeiling(1000n, 500), 1050n);
  assert.equal(applySlippageFloor(1000n, 0), 1000n);
  // 100% slippage floors to zero but never goes negative.
  assert.equal(applySlippageFloor(1000n, 10_000), 0n);
  assert.equal(applySlippageFloor(1000n, 50_000), 0n);
});

test('bpsOf reports the share of a trade taken as fees', () => {
  assert.equal(bpsOf(100n, 10_000n), 100);
  assert.equal(bpsOf(0n, 10_000n), 0);
  assert.equal(bpsOf(5n, 0n), 0);
});
