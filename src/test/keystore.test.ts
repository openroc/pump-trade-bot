import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decryptSecret,
  encryptSecret,
  KeystoreError,
  safeEqual,
  SecretBox,
} from '../security/keystore.js';

const SECRET = '5J3f8YxK2mQvR1sT7uW9xZ0aB1cD2eF3gH4iJ5kL6mN7oP8q';

test('keystore round-trips a secret', () => {
  const store = encryptSecret(SECRET, 'correct horse battery staple', { N: 1024 });
  assert.equal(decryptSecret(store, 'correct horse battery staple'), SECRET);
});

test('keystore rejects a wrong password without leaking the secret', () => {
  const store = encryptSecret(SECRET, 'right', { N: 1024 });
  assert.throws(
    () => decryptSecret(store, 'wrong'),
    (err: unknown) => {
      assert.ok(err instanceof KeystoreError);
      assert.match((err as Error).message, /wrong password or corrupted file/);
      assert.ok(!(err as Error).message.includes(SECRET));
      return true;
    },
  );
});

test('keystore rejects a tampered ciphertext', () => {
  const store = encryptSecret(SECRET, 'pw', { N: 1024 });
  const tampered = {
    ...store,
    cipher: { ...store.cipher, data: Buffer.from('garbage').toString('base64') },
  };
  assert.throws(() => decryptSecret(tampered, 'pw'), KeystoreError);
});

test('keystore rejects unsupported versions and empty passwords', () => {
  const store = encryptSecret(SECRET, 'pw', { N: 1024 });
  assert.throws(() => decryptSecret({ ...store, v: 2 as unknown as 1 }, 'pw'), KeystoreError);
  assert.throws(() => encryptSecret(SECRET, ''), KeystoreError);
  assert.throws(() => decryptSecret(store, ''), KeystoreError);
});

test('the encrypted file on disk never contains the plaintext secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pumpbot-keystore-'));
  try {
    const path = join(dir, 'wallet.enc.json');
    const store = encryptSecret(SECRET, 'pw', { N: 1024 });
    writeFileSync(path, JSON.stringify(store, null, 2));
    const raw = readFileSync(path, 'utf8');
    assert.ok(!raw.includes(SECRET));
    assert.ok(raw.includes('aes-256-gcm'));
    assert.equal(decryptSecret(JSON.parse(raw), 'pw'), SECRET);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('safeEqual compares without leaking length mismatches', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
});

test('SecretBox wipes the buffer and refuses further use', () => {
  const box = new SecretBox(SECRET);
  assert.equal(box.use((s) => s.length), SECRET.length);
  box.wipe();
  assert.throws(() => box.use((s) => s), KeystoreError);
});
