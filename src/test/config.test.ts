import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyEnv,
  defaultConfig,
  detectChainKind,
  isEvmAddress,
  isSolanaAddress,
  isSolanaMint,
  loadConfig,
  validateConfig,
} from '../config.js';

test('chain detection recognises Solana and EVM addresses', () => {
  assert.equal(detectChainKind('9n4nbM75f5Ui33ZbPYXn59EwSG7C5eAvm9K9g9WqEY1p'), 'solana');
  assert.equal(detectChainKind('0x1F98431c8aD98523631AE4a59f267346ea31F984'), 'evm');
  assert.equal(detectChainKind('not-an-address'), 'unknown');
  assert.equal(isEvmAddress('0x1F98431c8aD98523631AE4a59f267346ea31F984'), true);
  assert.equal(isEvmAddress('1F98431c8aD98523631AE4a59f267346ea31F984'), false);
  assert.equal(isSolanaAddress('9n4nbM75f5Ui33ZbPYXn59EwSG7C5eAvm9K9g9WqEY1p'), true);
  assert.equal(isSolanaMint('9n4nbM75f5Ui33ZbPYXn59EwSG7C5eAvm9K9g9WqEY1p'), true);
  assert.equal(isSolanaMint('short'), false);
});

test('the default config is dry-run', () => {
  const cfg = defaultConfig();
  assert.equal(cfg.mode, 'dry-run');
  assert.equal(cfg.defaults.slippageBps, 500);
  assert.equal(cfg.policy.maxOpenIntents, 1);
});

test('env vars override the defaults', () => {
  const cfg = defaultConfig();
  applyEnv(cfg, {
    PUMPBOT_MODE: 'live',
    PUMPBOT_AMOUNT: '0.5',
    PUMPBOT_SLIPPAGE_BPS: '250',
    PUMPBOT_MAX_ATTEMPTS: '5',
    PUMPBOT_LEDGER: '/tmp/ledger.db',
  });
  assert.equal(cfg.mode, 'live');
  assert.equal(cfg.defaults.amountNative, '0.5');
  assert.equal(cfg.defaults.slippageBps, 250);
  assert.equal(cfg.defaults.maxAttempts, 5);
  assert.equal(cfg.ledgerPath, '/tmp/ledger.db');
});

test('a config file is merged over the defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pumpbot-config-'));
  try {
    const path = join(dir, 'pumpbot.config.json');
    writeFileSync(
      path,
      JSON.stringify({
        mode: 'dry-run',
        defaults: { amountNative: '0.05', slippageBps: 300 },
        evm: {
          bsc: {
            chainId: 56,
            rpcUrls: ['https://rpc.example'],
            nativeSymbol: 'BNB',
            nativeDecimals: 18,
            wrappedNative: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
            routers: [{ kind: 'uniswap-v3', address: '0x1F98431c8aD98523631AE4a59f267346ea31F984' }],
          },
        },
      }),
    );
    const cfg = loadConfig({ configPath: path, env: {} });
    assert.equal(cfg.defaults.amountNative, '0.05');
    assert.equal(cfg.defaults.slippageBps, 300);
    // Untouched defaults survive the merge.
    assert.equal(cfg.defaults.maxAttempts, 3);
    assert.equal(cfg.evm.bsc.chainId, 56);
    assert.equal(cfg.evm.bsc.routers.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validation rejects out-of-range slippage and broken router addresses', () => {
  const cfg = defaultConfig();
  cfg.defaults.slippageBps = 99_999;
  assert.throws(() => validateConfig(cfg), /slippageBps out of range/);

  const cfg2 = defaultConfig();
  cfg2.evm.bsc = {
    chainId: 56,
    rpcUrls: ['https://rpc.example'],
    nativeSymbol: 'BNB',
    nativeDecimals: 18,
    wrappedNative: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
    routers: [{ kind: 'uniswap-v3', address: 'nope' }],
  };
  assert.throws(() => validateConfig(cfg2), /router address invalid/);
});
