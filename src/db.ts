/**
 * Execution ledger.
 *
 * Backed by node:sqlite (no native build step). Two jobs:
 *   1. Idempotency: every trade gets a deterministic `idempotency_key`; the
 *      UNIQUE index guarantees a retried or double-clicked buy can never
 *      create a second intent for the same logical trade.
 *   2. Duplicate guard: `fills` records what actually landed on chain, so the
 *      bot can refuse a second buy of the same token inside a time window
 *      even across process restarts.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Attempt, IntentStatus, Side, TradeIntent } from './types.js';

export interface LedgerFill {
  intentId: string;
  chain: string;
  token: string;
  side: Side;
  amount: string;
  outAmount: string;
  txSignature: string;
  createdAt: number;
}

/** An intent that was reclaimed after a stale-intent sweep. */
export interface ReapedIntent {
  id: string;
  side: Side;
  /** True when the intent had already been broadcast (fill state unknown). */
  wasSubmitted: boolean;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS intents (
  id              TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  ns              TEXT NOT NULL DEFAULT '',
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
CREATE INDEX IF NOT EXISTS idx_intents_token ON intents(chain, token, created_at);
CREATE TABLE IF NOT EXISTS attempts (
  intent_id    TEXT NOT NULL,
  attempt_no   INTEGER NOT NULL,
  started_at   INTEGER NOT NULL,
  quote_ms     INTEGER NOT NULL,
  build_ms     INTEGER NOT NULL,
  sign_ms      INTEGER NOT NULL,
  submit_ms    INTEGER NOT NULL,
  confirm_ms   INTEGER NOT NULL,
  tx_signature TEXT,
  status       TEXT NOT NULL,
  error        TEXT,
  PRIMARY KEY (intent_id, attempt_no)
);
CREATE TABLE IF NOT EXISTS fills (
  intent_id    TEXT NOT NULL,
  ns           TEXT NOT NULL DEFAULT '',
  chain        TEXT NOT NULL,
  token        TEXT NOT NULL,
  side         TEXT NOT NULL,
  amount       TEXT NOT NULL,
  out_amount   TEXT NOT NULL,
  tx_signature TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fills_token ON fills(chain, token, created_at);
`;

/** A position derived from the fill history of the ledger. */
export interface LedgerPosition {
  chain: string;
  token: string;
  /** Token amount still held (bought minus sold). */
  tokenAmount: bigint;
  /** Native value paid for the tokens that are still held. */
  nativeSpent: bigint;
  /** Native value received from the tokens that were sold. */
  nativeReceived: bigint;
  /** Total token amount ever bought. */
  tokensBought: bigint;
  /** Average entry price per token, in native base units (0 when unknown). */
  entryPriceNative: bigint;
  firstActivityAt: number;
  lastActivityAt: number;
}

export class Ledger {
  private db: DatabaseSync;
  /**
   * Namespace of this bot instance inside the ledger file.
   *
   * Two instances that share one ledger file (for example a scanner and a
   * trader, or two different strategies) must not see each other's intents:
   * they would block each other's trades and mix up the positions. The
   * namespace is part of every key and every query.
   */
  private ns: string;

  constructor(path: string, opts: { namespace?: string } = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.ns = opts.namespace ?? 'default';
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Namespace this ledger instance is bound to. */
  get namespace(): string {
    return this.ns;
  }

  /**
   * Bring an older ledger file up to date.
   *
   * The namespace column was added later; rows that existed before are
   * assigned to the default namespace so that a single-instance setup keeps
   * working unchanged.
   */
  private migrate(): void {
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
    } catch {
      /* older SQLite builds ignore this */
    }
    for (const table of ['intents', 'fills']) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.length) continue;
      if (!cols.some((c) => c.name === 'ns')) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ns TEXT NOT NULL DEFAULT ''`);
      }
    }
    // Legacy rows were stored without the namespace prefix on their
    // idempotency key. The prefix is what makes a key namespace-scoped, so a
    // legacy row would become invisible to `getIntentByKey` — and its
    // idempotency protection would be lost. Rewrite the key in place.
    const legacy = this.db
      .prepare(`SELECT id, idempotency_key FROM intents WHERE ns = ''`)
      .all() as { id: string; idempotency_key: string }[];
    for (const row of legacy) {
      const scoped = `default:${row.idempotency_key}`;
      const clash = this.db
        .prepare(`SELECT 1 AS x FROM intents WHERE idempotency_key = ? LIMIT 1`)
        .get(scoped);
      if (clash) continue; // another row already owns the scoped key
      this.db
        .prepare(`UPDATE intents SET ns = 'default', idempotency_key = ? WHERE id = ?`)
        .run(scoped, row.id);
    }
    this.db
      .prepare(`UPDATE intents SET ns = 'default' WHERE ns = ''`)
      .run();
    this.db
      .prepare(`UPDATE fills SET ns = 'default' WHERE ns = ''`)
      .run();
  }

  /**
   * Namespace-qualified idempotency key.
   *
   * The UNIQUE index on `idempotency_key` is global to the file; putting the
   * namespace in front of the key makes it per namespace without changing the
   * schema.
   */
  private scopedKey(key: string): string {
    return `${this.ns}:${key}`;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  /** Insert the intent, or return the existing one for the same idempotency key. */
  upsertIntent(intent: TradeIntent): { intent: TradeIntent; created: boolean } {
    // INSERT OR IGNORE keeps this atomic: two concurrent workers racing on
    // the same idempotency key cannot both win, and the UNIQUE index is the
    // single source of truth (no read-then-write window).
    const key = this.scopedKey(intent.idempotencyKey);
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO intents (id, idempotency_key, ns, chain, token, side, amount, slippage_bps, status,
          tx_signature, out_amount, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        intent.id,
        key,
        this.ns,
        intent.token.chain,
        intent.token.address,
        intent.side,
        intent.amount.toString(),
        intent.slippageBps,
        intent.status,
        intent.txSignature ?? null,
        intent.outAmount?.toString() ?? null,
        intent.error ?? null,
        intent.createdAt,
        // `updated_at` starts at the creation time so an intent that was
        // inserted with an old timestamp is immediately recognisable as stale.
        intent.createdAt,
      );
    const stored = this.getIntentByKey(intent.idempotencyKey);
    if (!stored) return { intent, created: true };
    return { intent: stored, created: res.changes > 0 };
  }

  updateIntent(id: string, patch: Partial<TradeIntent>): void {
    const cur = this.db
      .prepare(`SELECT * FROM intents WHERE id = ? AND ns = ?`)
      .get(id, this.ns) as Record<string, unknown> | undefined;
    if (!cur) return;
    const status = (patch.status ?? cur.status) as string;
    const txSignature = patch.txSignature ?? (cur.tx_signature as string | null);
    const outAmount = patch.outAmount?.toString() ?? (cur.out_amount as string | null);
    const error = patch.error ?? (cur.error as string | null);
    this.db
      .prepare(
        `UPDATE intents SET status = ?, tx_signature = ?, out_amount = ?, error = ?, updated_at = ?
         WHERE id = ? AND ns = ?`,
      )
      .run(status, txSignature, outAmount, error, Date.now(), id, this.ns);
  }

  getIntent(id: string): TradeIntent | null {
    const row = this.db
      .prepare(`SELECT * FROM intents WHERE id = ? AND ns = ?`)
      .get(id, this.ns) as Record<string, unknown> | undefined;
    return row ? rowToIntent(row) : null;
  }

  getIntentByKey(key: string): TradeIntent | null {
    const row = this.db
      .prepare(`SELECT * FROM intents WHERE idempotency_key = ? AND ns = ?`)
      .get(this.scopedKey(key), this.ns) as Record<string, unknown> | undefined;
    return row ? rowToIntent(row) : null;
  }

  listIntents(limit = 50): TradeIntent[] {
    const rows = this.db
      .prepare(`SELECT * FROM intents WHERE ns = ? ORDER BY created_at DESC LIMIT ?`)
      .all(this.ns, limit) as Record<string, unknown>[];
    return rows.map(rowToIntent);
  }

  recordAttempt(intentId: string, attempt: Attempt): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO attempts
          (intent_id, attempt_no, started_at, quote_ms, build_ms, sign_ms, submit_ms, confirm_ms,
           tx_signature, status, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        intentId,
        attempt.attemptNo,
        attempt.startedAt,
        Math.round(attempt.quoteLatencyMs),
        Math.round(attempt.buildLatencyMs),
        Math.round(attempt.signLatencyMs),
        Math.round(attempt.submitLatencyMs),
        Math.round(attempt.confirmLatencyMs),
        attempt.txSignature ?? null,
        attempt.status,
        attempt.error ?? null,
      );
  }

  listAttempts(intentId: string): Attempt[] {
    const rows = this.db
      .prepare(`SELECT * FROM attempts WHERE intent_id = ? ORDER BY attempt_no`)
      .all(intentId) as Record<string, unknown>[];
    return rows.map((r) => ({
      attemptNo: Number(r.attempt_no),
      startedAt: Number(r.started_at),
      quoteLatencyMs: Number(r.quote_ms),
      buildLatencyMs: Number(r.build_ms),
      signLatencyMs: Number(r.sign_ms),
      submitLatencyMs: Number(r.submit_ms),
      confirmLatencyMs: Number(r.confirm_ms),
      txSignature: (r.tx_signature as string | null) ?? undefined,
      status: r.status as Attempt['status'],
      error: (r.error as string | null) ?? undefined,
    }));
  }

  /** Record a confirmed on-chain fill (drives the duplicate guard). */
  recordFill(fill: LedgerFill): void {
    this.db
      .prepare(
        `INSERT INTO fills (intent_id, ns, chain, token, side, amount, out_amount, tx_signature, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fill.intentId,
        this.ns,
        fill.chain,
        fill.token,
        fill.side,
        fill.amount,
        fill.outAmount,
        fill.txSignature,
        fill.createdAt,
      );
  }

  /** All fills of this namespace, newest first. */
  listFills(limit = 500): LedgerFill[] {
    const rows = this.db
      .prepare(`SELECT * FROM fills WHERE ns = ? ORDER BY created_at DESC LIMIT ?`)
      .all(this.ns, limit) as Record<string, unknown>[];
    return rows.map(rowToFill);
  }

  /**
   * Positions derived from the fill history.
   *
   * A buy fill stores `amount` = native spent and `out_amount` = tokens
   * received; a sell fill stores `amount` = tokens sold and `out_amount` =
   * native received. The entry price is the average native price per token
   * that was paid, which is exact and needs no market data.
   */
  listPositions(): LedgerPosition[] {
    const rows = this.db
      .prepare(`SELECT * FROM fills WHERE ns = ? ORDER BY created_at ASC`)
      .all(this.ns) as Record<string, unknown>[];
    const map = new Map<string, LedgerPosition>();
    for (const row of rows) {
      const fill = rowToFill(row);
      const key = `${fill.chain}:${fill.token}`;
      let pos = map.get(key);
      if (!pos) {
        pos = {
          chain: fill.chain,
          token: fill.token,
          tokenAmount: 0n,
          nativeSpent: 0n,
          nativeReceived: 0n,
          tokensBought: 0n,
          entryPriceNative: 0n,
          firstActivityAt: fill.createdAt,
          lastActivityAt: fill.createdAt,
        };
        map.set(key, pos);
      }
      if (fill.side === 'buy') {
        pos.tokensBought += BigInt(fill.outAmount);
        pos.nativeSpent += BigInt(fill.amount);
        pos.tokenAmount += BigInt(fill.outAmount);
      } else {
        pos.tokenAmount -= BigInt(fill.amount);
        pos.nativeReceived += BigInt(fill.outAmount);
      }
      pos.lastActivityAt = Math.max(pos.lastActivityAt, fill.createdAt);
      pos.firstActivityAt = Math.min(pos.firstActivityAt, fill.createdAt);
      pos.entryPriceNative =
        pos.tokensBought > 0n ? pos.nativeSpent / pos.tokensBought : 0n;
    }
    return [...map.values()].filter((p) => p.tokenAmount > 0n);
  }

  /** Most recent confirmed fill for a token, optionally within a window. */
  lastFill(chain: string, token: string, withinMs?: number): LedgerFill | null {
    const row = this.db
      .prepare(
        `SELECT * FROM fills WHERE ns = ? AND chain = ? AND token = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(this.ns, chain, token) as Record<string, unknown> | undefined;
    if (!row) return null;
    const fill = rowToFill(row);
    if (withinMs !== undefined && Date.now() - fill.createdAt >= withinMs) return null;
    return fill;
  }

  /** True when a buy of this token already landed inside the window. */
  hasRecentBuy(chain: string, token: string, withinMs: number): boolean {
    const fill = this.lastFill(chain, token, withinMs);
    return !!fill && fill.side === 'buy';
  }

  /** True when a fill of the given side landed inside the window. */
  hasRecentFill(chain: string, token: string, withinMs: number, side: Side): boolean {
    // The side is part of the query: looking at the newest fill of *any* side
    // would report "no recent sell" right after a newer buy landed, and a
    // second sell of the same position would slip through the guard.
    const row = this.db
      .prepare(
        `SELECT 1 AS x FROM fills
         WHERE ns = ? AND chain = ? AND token = ? AND side = ? AND created_at >= ?
         LIMIT 1`,
      )
      .get(this.ns, chain, token, side, Date.now() - withinMs);
    return !!row;
  }

  /** True when the given transaction signature is already known to the ledger. */
  hasSignature(sig: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM fills WHERE ns = ? AND tx_signature = ? LIMIT 1`)
      .get(this.ns, sig);
    return !!row;
  }

  /**
   * Count of live (non-terminal) intents for a token — used to block stacking
   * trades on the same token.
   *
   * Only intents that were touched inside `staleAfterMs` count: a process
   * that crashed half-way through an intent leaves a `created`/`quoted` row
   * behind, and without a staleness window that row would block the token
   * forever.
   */
  countOpenIntents(chain: string, token: string, staleAfterMs = 10 * 60_000): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM intents
         WHERE ns = ? AND chain = ? AND token = ? AND status IN ('created','quoted','signed','submitted')
           AND updated_at >= ?`,
      )
      .get(this.ns, chain, token, Date.now() - staleAfterMs) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }

  /**
   * Reclaim intents that were abandoned by a crashed process.
   *
   * - `created` / `quoted` intents were never broadcast, so they are simply
   *   closed as `failed`.
   * - `submitted` intents *may* have landed. They are moved to `unknown`
   *   (needs a manual review) instead of `failed`, and they no longer block
   *   the token forever.
   *
   * Returns the number of reclaimed intents.
   */
  reapStaleIntents(chain: string, token: string, staleAfterMs = 10 * 60_000): ReapedIntent[] {
    const rows = this.db
      .prepare(
        `SELECT id, status, side FROM intents
         WHERE ns = ? AND chain = ? AND token = ? AND status IN ('created','quoted','signed','submitted')
           AND updated_at < ?`,
      )
      .all(this.ns, chain, token, Date.now() - staleAfterMs) as {
      id: string;
      status: string;
      side: string;
    }[];
    const reaped: ReapedIntent[] = [];
    for (const row of rows) {
      const status = row.status === 'submitted' ? 'unknown' : 'failed';
      const error =
        row.status === 'submitted'
          ? 'stale intent reclaimed: the transaction may or may not have landed, review it on chain'
          : 'stale intent reclaimed';
      this.db
        .prepare(`UPDATE intents SET status = ?, error = ?, updated_at = ? WHERE id = ? AND ns = ?`)
        .run(status, error, Date.now(), row.id, this.ns);
      reaped.push({ id: row.id, side: row.side as Side, wasSubmitted: row.status === 'submitted' });
    }
    return reaped;
  }
}

function rowToFill(row: Record<string, unknown>): LedgerFill {
  return {
    intentId: String(row.intent_id),
    chain: String(row.chain),
    token: String(row.token),
    side: row.side as Side,
    amount: String(row.amount),
    outAmount: String(row.out_amount),
    txSignature: String(row.tx_signature),
    createdAt: Number(row.created_at),
  };
}

function rowToIntent(row: Record<string, unknown>): TradeIntent {
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    side: row.side as Side,
    token: {
      kind: (String(row.chain) === 'solana' ? 'solana' : 'evm') as 'solana' | 'evm',
      chain: String(row.chain) as TradeIntent['token']['chain'],
      address: String(row.token),
      nativeSymbol: '',
    },
    amount: BigInt(String(row.amount)),
    slippageBps: Number(row.slippage_bps),
    status: String(row.status) as IntentStatus,
    createdAt: Number(row.created_at),
    attempts: [],
    txSignature: (row.tx_signature as string | null) ?? undefined,
    outAmount: row.out_amount ? BigInt(String(row.out_amount)) : undefined,
    error: (row.error as string | null) ?? undefined,
  };
}
