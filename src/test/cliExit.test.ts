import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { parseArgs } from '../util/args.js';
import { exitCodeForResult, exitCodeForResults, resolveModeFlags } from '../util/exit.js';

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(here, '..', 'cli.js');

/** Keep the CLI from creating a ledger inside the repository. */
function cliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PUMPBOT_LEDGER: resolve(tmpdir(), `pumpbot-cli-test-${randomUUID()}.db`) };
}

test('parseArgs: a boolean flag never swallows the next token', () => {
  const args = parseArgs(['buy', 'MINT', '--live', '0.01']);
  assert.equal(args.command, 'buy');
  assert.deepEqual(args.positional, ['MINT', '0.01']);
  assert.equal(args.flags['live'], true);
});

test('parseArgs: a value flag still takes the next token', () => {
  const args = parseArgs(['buy', 'MINT', '--chain', 'bsc', '--slippage', '500']);
  assert.deepEqual(args.positional, ['MINT']);
  assert.equal(args.flags['chain'], 'bsc');
  assert.equal(args.flags['slippage'], '500');
});

test('resolveModeFlags: neither flag leaves the mode to the config', () => {
  const r = resolveModeFlags({});
  assert.equal(r.error, undefined);
  assert.equal(r.mode, undefined);
});

test('resolveModeFlags: --live and --dry-run alone are unambiguous', () => {
  assert.equal(resolveModeFlags({ live: true }).mode, 'live');
  assert.equal(resolveModeFlags({ 'dry-run': true }).mode, 'dry-run');
});

test('resolveModeFlags: --live together with --dry-run is a usage error', () => {
  const r = resolveModeFlags({ live: true, 'dry-run': true });
  assert.ok(r.error, 'expected an error');
  assert.match(r.error as string, /mutually exclusive/);
  assert.equal(r.mode, undefined);
});

test('exitCodeForResult: a successful trade exits 0', () => {
  assert.equal(exitCodeForResult({ ok: true }), 0);
});

test('exitCodeForResult: a failed trade exits non-zero', () => {
  assert.equal(exitCodeForResult({ ok: false }), 1);
});

test('exitCodeForResult: an intentional refusal exits 0', () => {
  assert.equal(exitCodeForResult({ ok: false, skipped: 'duplicate' }), 0);
  assert.equal(exitCodeForResult({ ok: false, skipped: 'policy' }), 0);
  assert.equal(exitCodeForResult({ ok: true, skipped: 'dry-run' }), 0);
});

test('exitCodeForResults: one failure fails the whole run', () => {
  assert.equal(exitCodeForResults([]), 0);
  assert.equal(exitCodeForResults([{ ok: true }, { ok: true }]), 0);
  assert.equal(exitCodeForResults([{ ok: true }, { ok: false }]), 1);
  assert.equal(exitCodeForResults([{ ok: false, skipped: 'policy' }]), 0);
});

test('cli: --live together with --dry-run exits 1 and explains why', () => {
  let status = 0;
  let stderr = '';
  try {
    execFileSync(process.execPath, [cliPath, 'buy', 'MINT', '--live', '--dry-run'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cliEnv(),
    });
  } catch (err) {
    const e = err as { status?: number; stderr?: string };
    status = e.status ?? -1;
    stderr = e.stderr ?? '';
  }
  assert.equal(status, 1);
  assert.match(stderr, /mutually exclusive/);
});

test('cli: a usage error exits 1', () => {
  let status = 0;
  try {
    execFileSync(process.execPath, [cliPath, 'sell', 'MINT'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cliEnv(),
    });
  } catch (err) {
    status = (err as { status?: number }).status ?? -1;
  }
  assert.equal(status, 1);
});
