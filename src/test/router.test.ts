/**
 * Policy regressions.
 *
 * The per-token buy cap used to be checked against the *requested* amount
 * only, so the default-amount path could buy more than the cap allows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TradeRouter } from '../engine/router.js';
import { Ledger } from '../db.js';
import { Logger } from '../logger.js';
import { defaultConfig } from '../config.js';
import { parseUnits } from '../util/decimal.js';
import type { TokenRef } from '../types.js';

const TOKEN: TokenRef = {
  kind: 'evm',
  chain: 'bsc',
  address: '0x1111111111111111111111111111111111111111',
  nativeSymbol: 'BNB',
};

function makeRouter(policy: Partial<ReturnType<typeof defaultConfig>['policy']> = {}) {
  const config = defaultConfig();
  config.policy = { ...config.policy, ...policy };
  const ledger = new Ledger(':memory:');
  const router = new TradeRouter({ config, ledger, logger: new Logger({ level: 'error' }) });
  return { router, ledger };
}

test('the per-token buy cap applies to the resolved amount', () => {
  const { router, ledger } = makeRouter({ maxBuyPerTokenNative: '1' });
  const req = { address: TOKEN.address, side: 'buy' as const };

  assert.equal(router.checkPolicy(req, TOKEN, parseUnits('0.5', 18)), null);
  assert.match(
    router.checkPolicy(req, TOKEN, parseUnits('2', 18)) ?? '',
    /exceeds the per-token cap/,
  );
  ledger.close();
});

test('a buy without an explicit amount is still capped', () => {
  const { router, ledger } = makeRouter({ maxBuyPerTokenNative: '0.01' });
  const req = { address: TOKEN.address, side: 'buy' as const, amountNative: '0.02' };
  assert.match(router.checkPolicy(req, TOKEN) ?? '', /exceeds the per-token cap/);
  ledger.close();
});

test('the deny and allow lists are enforced', () => {
  const { router, ledger } = makeRouter({ denyMints: [TOKEN.address] });
  const req = { address: TOKEN.address, side: 'buy' as const };
  assert.match(router.checkPolicy(req, TOKEN, parseUnits('0.1', 18)) ?? '', /deny list/);
  ledger.close();

  const allowed = makeRouter({ allowMints: ['0x2222222222222222222222222222222222222222'] });
  assert.match(
    allowed.router.checkPolicy(req, TOKEN, parseUnits('0.1', 18)) ?? '',
    /allow list/,
  );
  allowed.ledger.close();
});
