/**
 * Ledger namespaces.
 *
 * Two bot instances that share one ledger file (a scanner and a trader, two
 * strategies, …) must not see each other's intents, fills or positions —
 * otherwise they block each other's trades and mix up the cost basis.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../db.js';
import type { TradeIntent } from '../types.js';

function intent(token: string, key: string): TradeIntent {
  return {
    id: `id-${key}`,
    idempotencyKey: key,
    side: 'buy',
    token: { kind: 'solana', chain: 'solana', address: token, nativeSymbol: 'SOL' },
    amount: 1_000_000n,
    slippageBps: 500,
    status: 'created',
    createdAt: Date.now(),
    attempts: [],
  };
}

function fill(ledger: Ledger, token: string, side: 'buy' | 'sell', amount: string, out: string) {
  ledger.recordFill({
    intentId: 'i',
    chain: 'solana',
    token,
    side,
    amount,
    outAmount: out,
    txSignature: `sig-${side}-${token}`,
    createdAt: Date.now(),
  });
}

test('two namespaces in one file do not see each other', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pumpbot-ns-'));
  const path = join(dir, 'ledger.db');

  const a = new Ledger(path, { namespace: 'alpha' });
  const b = new Ledger(path, { namespace: 'beta' });

  a.upsertIntent(intent('TOKEN_A', 'key-1'));
  b.upsertIntent(intent('TOKEN_B', 'key-2'));

  assert.equal(a.listIntents().length, 1);
  assert.equal(b.listIntents().length, 1);
  assert.equal(a.listIntents()[0].token.address, 'TOKEN_A');
  assert.equal(b.listIntents()[0].token.address, 'TOKEN_B');

  a.close();
  b.close();
});

test('the same idempotency key is allowed in two namespaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pumpbot-ns-'));
  const path = join(dir, 'ledger.db');

  const a = new Ledger(path, { namespace: 'alpha' });
  const b = new Ledger(path, { namespace: 'beta' });

  const first = a.upsertIntent(intent('TOKEN', 'same-key'));
  const second = b.upsertIntent(intent('TOKEN', 'same-key'));
  assert.equal(first.created, true);
  assert.equal(second.created, true, 'the key must not collide across namespaces');

  a.close();
  b.close();
});

test('the duplicate guard does not cross namespaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pumpbot-ns-'));
  const path = join(dir, 'ledger.db');

  const a = new Ledger(path, { namespace: 'alpha' });
  const b = new Ledger(path, { namespace: 'beta' });

  fill(a, 'TOKEN', 'buy', '1000', '5000');
  assert.equal(a.hasRecentFill('solana', 'TOKEN', 60_000, 'buy'), true);
  assert.equal(b.hasRecentFill('solana', 'TOKEN', 60_000, 'buy'), false);

  a.close();
  b.close();
});

test('positions are kept per namespace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pumpbot-ns-'));
  const path = join(dir, 'ledger.db');

  const a = new Ledger(path, { namespace: 'alpha' });
  const b = new Ledger(path, { namespace: 'beta' });

  fill(a, 'TOKEN', 'buy', '1000', '5000');
  fill(b, 'TOKEN', 'buy', '2000', '9000');

  assert.equal(a.listPositions()[0].tokenAmount, 5000n);
  assert.equal(b.listPositions()[0].tokenAmount, 9000n);
  assert.equal(a.listPositions()[0].nativeSpent, 1000n);

  a.close();
  b.close();
});

test('an old ledger file keeps working and stays in the default namespace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pumpbot-ns-'));
  const path = join(dir, 'ledger.db');

  const legacy = new Ledger(path, { namespace: 'default' });
  legacy.upsertIntent(intent('TOKEN', 'legacy-key'));
  legacy.close();

  const reopened = new Ledger(path);
  assert.equal(reopened.namespace, 'default');
  assert.equal(reopened.listIntents().length, 1);
  assert.equal(reopened.getIntentByKey('legacy-key')?.token.address, 'TOKEN');
  reopened.close();
});

test('a ledger file written before namespaces existed is migrated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pumpbot-ns-'));
  const path = join(dir, 'ledger.db');
  const now = Date.now();

  // A file in the old shape: no `ns` column, bare idempotency key.
  {
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE intents (
        id              TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        chain           TEXT NOT NULL,
        token           TEXT NOT NULL,
        side            TEXT NOT NULL,
        amount          TEXT NOT NULL,
        slippage_bps    INTEGER NOT NULL,
        status          TEXT NOT NULL,
        tx_signature    TEXT,
        out_amount      TEXT,
        error           TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE TABLE fills (
        intent_id    TEXT NOT NULL,
        chain        TEXT NOT NULL,
        token        TEXT NOT NULL,
        side         TEXT NOT NULL,
        amount       TEXT NOT NULL,
        out_amount   TEXT NOT NULL,
        tx_signature TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      );
      INSERT INTO intents (id, idempotency_key, chain, token, side, amount, slippage_bps, status, created_at, updated_at)
        VALUES ('old-id', 'old-key', 'solana', 'OLD_TOKEN', 'buy', '1000', 500, 'confirmed', ${now}, ${now});
      INSERT INTO fills (intent_id, chain, token, side, amount, out_amount, tx_signature, created_at)
        VALUES ('old-id', 'solana', 'OLD_TOKEN', 'buy', '1000', '5000', 'old-sig', ${now});
    `);
    db.close();
  }

  const ledger = new Ledger(path);
  // The legacy intent is visible in the default namespace ...
  assert.equal(ledger.listIntents().length, 1);
  assert.equal(ledger.listIntents()[0].token.address, 'OLD_TOKEN');
  // ... and still reachable by its original idempotency key.
  assert.equal(ledger.getIntentByKey('old-key')?.id, 'old-id');
  // The legacy fill is visible too, so the duplicate guard still fires.
  assert.equal(ledger.hasRecentFill('solana', 'OLD_TOKEN', 60_000, 'buy'), true);
  assert.equal(ledger.listPositions()[0].tokenAmount, 5000n);
  ledger.close();
});
