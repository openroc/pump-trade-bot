import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base58Decode, base58Encode } from '../util/base58.js';

test('base58 round-trips random buffers', () => {
  for (const len of [1, 8, 32, 64]) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = (i * 37 + 11) % 256;
    const encoded = base58Encode(bytes);
    assert.deepEqual(Array.from(base58Decode(encoded)), Array.from(bytes));
  }
});

test('base58 decodes the canonical all-zero 32-byte key', () => {
  const decoded = base58Decode('11111111111111111111111111111111');
  assert.equal(decoded.length, 32);
  assert.ok(decoded.every((b) => b === 0));
});

test('base58 preserves leading zero bytes', () => {
  const bytes = new Uint8Array([0, 0, 1, 2, 3]);
  const encoded = base58Encode(bytes);
  assert.ok(encoded.startsWith('11'));
  assert.deepEqual(Array.from(base58Decode(encoded)), Array.from(bytes));
});

test('base58 rejects characters outside the alphabet', () => {
  assert.throws(() => base58Decode('abc0def'), /invalid base58 character/);
  assert.throws(() => base58Decode('OIl'), /invalid base58 character/);
});

test('base58 of an empty buffer is an empty string', () => {
  assert.equal(base58Encode(new Uint8Array(0)), '');
  assert.equal(base58Decode('').length, 0);
});
