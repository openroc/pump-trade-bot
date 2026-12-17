#!/usr/bin/env node
/**
 * pumpbot CLI.
 *
 *   pumpbot buy <mint> [amount] [--chain bsc] [--slippage 500] [--live|--dry-run]
 *   pumpbot sell <mint> [tokenAmount]
 *   pumpbot scan [--chain solana] [--limit 20] [--json]
 *                               # recent tokens + entry-filter verdict
 *   pumpbot manage [--take-profit 3000] [--stop-loss 2000] [--token <mint>] [--live|--dry-run]
 *                               # take-profit / stop-loss exits derived from the ledger
 *   pumpbot                     # interactive: paste an address, it buys with presets
 *   pumpbot status              # recent intents from the ledger
 *   pumpbot wallet              # addresses and balances
 *   pumpbot config              # effective configuration (secrets redacted)
 *   pumpbot init-keystore --chain solana --out .pumpbot/solana.json
 *
 * Exit codes: 0 = the command did what it was asked (a trade that worked, or
 * an intentional refusal such as a duplicate or a policy block), 1 = the
 * command failed (usage error, failed trade, unreadable market data).
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Connection } from '@solana/web3.js';
import { Keypair } from '@solana/web3.js';
import { Wallet } from 'ethers';
import { loadConfig, type BotConfig } from './config.js';
import { Logger } from './logger.js';
import { Ledger } from './db.js';
import { TradeRouter } from './engine/router.js';
import { PositionManager } from './engine/manage.js';
import { EntryFilter, Scanner, type CandidateReport } from './engine/scan.js';
import { DexScreenerClient } from './chains/market/marketData.js';
import { ChainHolderAnalyzer, SolanaHolderSource } from './chains/market/holders.js';
import { encryptSecret } from './security/keystore.js';
import { base58Encode, base58Decode } from './util/base58.js';
import { formatUnits } from './util/decimal.js';
import {
  exitCodeForResult,
  exitCodeForResults,
  resolveModeFlags,
  type Mode,
} from './util/exit.js';
import { parseArgs, type Args } from './util/args.js';
import type { ExecutionEvent } from './types.js';

function promptSecret(question: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  return rl.question(question).then((answer) => {
    rl.close();
    return answer.trim();
  });
}

function onEvent(event: ExecutionEvent): void {
  switch (event.type) {
    case 'quote':
      console.log(
        `  quote: ${event.quote.venue} -> ${formatUnits(event.quote.expectedOut, 0)} tokens ` +
          `(min ${formatUnits(event.quote.minOut, 0)}, fee ${event.quote.feeBps}bps, ${event.quote.quoteLatencyMs}ms)`,
      );
      break;
    case 'attempt-start':
      console.log(`  attempt ${event.attemptNo} ...`);
      break;
    case 'attempt-result':
      console.log(
        `  attempt ${event.attempt.attemptNo}: ${event.attempt.status}` +
          (event.attempt.txSignature ? ` tx=${event.attempt.txSignature}` : '') +
          (event.attempt.error ? ` error=${event.attempt.error}` : ''),
      );
      break;
    case 'status':
      console.log(`  status: ${event.status}${event.detail ? ` (${event.detail})` : ''}`);
      break;
    default:
      break;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const logger = new Logger({ level: (args.flags['log-level'] as never) ?? 'info' });

  // `--live` together with `--dry-run` is a usage error, checked before
  // anything else happens: it must never be resolved by silently picking one.
  const modeRequest = resolveModeFlags(args.flags);
  if (modeRequest.error) {
    console.error(modeRequest.error);
    process.exitCode = 1;
    return;
  }

  if (args.command === 'init-keystore') {
    await initKeystore(args, logger);
    return;
  }

  const config = loadConfig({
    configPath: typeof args.flags['config'] === 'string' ? (args.flags['config'] as string) : undefined,
    overrides: buildOverrides(args, modeRequest.mode),
  });
  logger.setLevel(config.logLevel);

  // The effective mode: an explicit flag wins, otherwise the config file and
  // the environment decide. It is passed to every trade explicitly instead of
  // being inferred inside the engine.
  const mode: Mode = modeRequest.mode ?? config.mode;
  const dryRun = mode === 'dry-run';

  const ledger = new Ledger(resolve(config.ledgerPath), { namespace: config.ledgerNamespace });
  const market = new DexScreenerClient({
    baseUrl: config.market.apiUrl,
    references: config.market.nativeReferences,
  });
  const holders = buildHolderAnalyzer(config);
  const router = new TradeRouter({
    config,
    ledger,
    logger,
    promptPassword: () => promptSecret('Keystore password: '),
    market,
    holders,
  });

  try {
    switch (args.command) {
      case 'buy':
      case 'sell': {
        const address = args.positional[0];
        if (!address) {
          console.error(`usage: pumpbot ${args.command} <address> [amount]`);
          process.exitCode = 1;
          return;
        }
        // For a buy the positional amount is native value (SOL/BNB/...);
        // for a sell it is the token amount.
        const amount = args.positional[1];
        if (args.command === 'sell' && !amount && !args.flags['all']) {
          console.error(
            'usage: pumpbot sell <address> <tokenAmount> | pumpbot sell <address> --all',
          );
          process.exitCode = 1;
          return;
        }
        const decimalsFlag =
          typeof args.flags['decimals'] === 'string' ? Number(args.flags['decimals']) : undefined;
        if (decimalsFlag !== undefined && !Number.isInteger(decimalsFlag)) {
          console.error(`--decimals must be an integer: ${args.flags['decimals']}`);
          process.exitCode = 1;
          return;
        }
        const result = await router.trade(
          {
            address,
            side: args.command,
            amountNative: amount,
            sellAll: args.command === 'sell' && !!args.flags['all'],
            tokenDecimals: decimalsFlag,
            chain: typeof args.flags['chain'] === 'string' ? (args.flags['chain'] as string) : undefined,
            slippageBps:
              typeof args.flags['slippage'] === 'string' ? Number(args.flags['slippage']) : undefined,
            force: !!args.flags['force'],
            // Passed explicitly: the mode must not depend on a config
            // override reaching the engine by accident.
            dryRun,
          },
          { onEvent },
        );
        printResult(result);
        // A failed trade must be visible to the shell: exit code 0 with
        // "FAILED" on stdout is a trap for cron jobs and watchdogs.
        process.exitCode = exitCodeForResult(result);
        break;
      }
      case 'status': {
        const intents = ledger.listIntents(Number(args.flags['limit'] ?? 20));
        if (!intents.length) {
          console.log('no intents recorded yet');
          break;
        }
        console.log('time                 chain     side  status                 token');
        for (const i of intents) {
          console.log(
            `${new Date(i.createdAt).toISOString()}  ${String(i.token.chain).padEnd(8)}  ${i.side.padEnd(4)}  ` +
              `${i.status.padEnd(20)}  ${i.token.address.slice(0, 12)}…${i.txSignature ? ' ' + i.txSignature.slice(0, 12) : ''}`,
          );
        }
        break;
      }
      case 'wallet': {
        const chainFlag = typeof args.flags['chain'] === 'string' ? (args.flags['chain'] as string) : undefined;
        const probe = chainFlag && chainFlag !== 'solana'
          ? '0x0000000000000000000000000000000000000000'
          : '11111111111111111111111111111111';
        const { adapter } = await router.resolve(probe, chainFlag);
        console.log(`address: ${adapter.walletAddress()}`);
        console.log(`native : ${formatUnits(await adapter.nativeBalance(), adapter.nativeDecimals)} ${adapter.nativeSymbol}`);
        break;
      }
      case 'config': {
        console.log(JSON.stringify(redactConfig(config), null, 2));
        break;
      }
      case 'scan': {
        const chain = typeof args.flags['chain'] === 'string' ? (args.flags['chain'] as string) : 'solana';
        const limit = Number(args.flags['limit'] ?? 20);
        const filter = new EntryFilter({
          market,
          holders,
          logger,
          filters: {
            minLiquidityUsd: config.policy.minLiquidityUsd,
            maxTopHolderBps: config.policy.maxTopHolderBps,
            maxDevWalletBps: config.policy.maxDevWalletBps,
            minPairAgeMinutes: config.policy.minPairAgeMinutes,
            maxPairAgeMinutes: config.policy.maxPairAgeMinutes,
          },
        });
        const scanner = new Scanner({ market, filter, logger });
        const reports = await scanner.scan(chain, limit);
        if (args.flags['json']) {
          console.log(JSON.stringify(reports, null, 2));
          break;
        }
        printScan(reports);
        break;
      }
      case 'manage': {
        const takeProfitBps =
          typeof args.flags['take-profit'] === 'string'
            ? Number(args.flags['take-profit'])
            : config.defaults.takeProfitBps;
        const stopLossBps =
          typeof args.flags['stop-loss'] === 'string'
            ? Number(args.flags['stop-loss'])
            : config.defaults.stopLossBps;
        if (!Number.isInteger(takeProfitBps) || takeProfitBps < 0) {
          console.error(`--take-profit must be a non-negative integer: ${args.flags['take-profit']}`);
          process.exitCode = 1;
          return;
        }
        if (!Number.isInteger(stopLossBps) || stopLossBps < 0) {
          console.error(`--stop-loss must be a non-negative integer: ${args.flags['stop-loss']}`);
          process.exitCode = 1;
          return;
        }
        const manager = new PositionManager({
          ledger,
          market,
          router,
          logger,
          takeProfitBps,
          stopLossBps,
        });
        // `manage` follows the same effective mode as the trade commands:
        // dry-run unless the operator explicitly asked for live.
        const manageDryRun = dryRun;
        if (!manageDryRun && !modeRequest.mode) {
          console.warn(
            'warning: live mode comes from the config file / environment — sells will be broadcast; ' +
              'pass --dry-run to simulate.',
          );
        }
        const outcome = await manager.run({
          dryRun: manageDryRun,
          force: !!args.flags['force'],
          token: typeof args.flags['token'] === 'string' ? (args.flags['token'] as string) : undefined,
        });
        if (args.flags['json']) {
          console.log(
            JSON.stringify(
              {
                dryRun: manageDryRun,
                reports: outcome.reports,
                results: outcome.results.map((r) => ({
                  ok: r.ok,
                  status: r.intent.status,
                  txSignature: r.intent.txSignature,
                  error: r.error,
                })),
              },
              null,
              2,
            ),
          );
        } else {
          printManage(outcome, manageDryRun);
        }
        // One failed sell makes the whole run a failure.
        process.exitCode = exitCodeForResults(outcome.results);
        break;
      }
      case 'interactive':
      default: {
        await interactiveLoop(router, config);
        break;
      }
    }
  } finally {
    router.close();
    ledger.close();
  }
}

function buildOverrides(args: Args, mode?: Mode): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  // The mode is set from exactly one flag (a conflict was already rejected as
  // a usage error), so it can never be applied silently.
  if (mode) o.mode = mode;
  if (typeof args.flags['slippage'] === 'string') o.defaults = { slippageBps: Number(args.flags['slippage']) };
  if (typeof args.flags['amount'] === 'string') o.defaults = { ...(o.defaults as object), amountNative: args.flags['amount'] };
  return o;
}

async function interactiveLoop(router: TradeRouter, config: BotConfig): Promise<void> {
  const rl = createInterface({ input: stdin, output: stdout });
  console.log(
    `pumpbot interactive — paste a token address to buy it with presets ` +
      `(${config.defaults.amountNative} ${config.mode === 'live' ? 'LIVE' : 'DRY-RUN'}, ${config.defaults.slippageBps}bps slippage). Ctrl+C to exit.`,
  );
  // The session keeps running after a failed trade, but the exit code still
  // reports that at least one trade failed.
  let failed = false;
  try {
    for (;;) {
      const answer = (await rl.question('address> ')).trim();
      if (!answer) continue;
      if (answer === 'q' || answer === 'exit') break;
      const result = await router.trade({ address: answer, side: 'buy' }, { onEvent });
      printResult(result);
      if (exitCodeForResult(result) !== 0) failed = true;
    }
  } finally {
    rl.close();
  }
  if (failed) process.exitCode = 1;
}

function printResult(result: Awaited<ReturnType<TradeRouter['trade']>>): void {
  if (result.skipped && result.skipped !== 'dry-run') {
    console.log(
      `SKIPPED ${result.skipped} (${result.intent.status}` +
        (result.intent.txSignature ? `, prior tx=${result.intent.txSignature}` : '') +
        `): ${result.error ?? 'nothing was broadcast'}`,
    );
    return;
  }
  if (result.ok) {
    console.log(
      `DONE ${result.intent.status}` +
        (result.intent.txSignature ? ` tx=${result.intent.txSignature}` : '') +
        (result.skipped === 'dry-run' ? ' (dry run, nothing was broadcast)' : ''),
    );
  } else {
    console.log(`FAILED ${result.intent.status}: ${result.error ?? 'unknown error'}`);
  }
}

function buildHolderAnalyzer(config: BotConfig): ChainHolderAnalyzer {
  // The holder source talks to a plain Solana RPC connection. It is a read
  // only consumer, so it does not need the wallet.
  const rpc = config.solana.rpcUrls[0];
  const connection = new Connection(rpc, config.solana.commitment);
  return new ChainHolderAnalyzer({ solana: new SolanaHolderSource(connection) });
}

function printScan(reports: CandidateReport[]): void {
  if (!reports.length) {
    console.log('no candidates found');
    return;
  }
  console.log('token                                   price(USD)   liquidity    age      checks');
  for (const r of reports) {
    const price = r.metrics?.priceUsd !== undefined ? `$${r.metrics.priceUsd.toPrecision(4)}` : '?';
    const liq = r.metrics?.liquidityUsd !== undefined ? `$${Math.round(r.metrics.liquidityUsd)}` : '?';
    const age = r.metrics?.ageMinutes !== undefined ? `${r.metrics.ageMinutes.toFixed(1)}m` : '?';
    const checks = r.checks.length
      ? r.checks.map((c) => `${c.name}=${c.status}`).join(' ')
      : 'no checks active';
    console.log(
      `${r.address.padEnd(38)} ${price.padEnd(11)} ${liq.padEnd(12)} ${age.padEnd(8)} ${checks}`,
    );
  }
  const passed = reports.filter((r) => r.passed).length;
  console.log(`\n${passed}/${reports.length} candidates passed the entry filters`);
}

function printManage(
  outcome: { reports: import('./engine/manage.js').PositionReport[]; results: import('./types.js').ExecutionResult[] },
  dryRun: boolean,
): void {
  if (!outcome.reports.length) {
    console.log('no open positions in the ledger');
    return;
  }
  console.log('token                                   amount        pnl      action');
  for (const r of outcome.reports) {
    const pnl = r.pnlBps !== undefined ? `${(r.pnlBps / 100).toFixed(2)}%` : '?';
    console.log(`${r.token.padEnd(38)} ${r.tokenAmount.toString().padEnd(12)} ${pnl.padEnd(8)} ${r.action}`);
  }
  for (const result of outcome.results) {
    console.log(
      `  sell ${result.intent.token.address}: ${result.ok ? result.intent.status : 'failed'}` +
        (result.intent.txSignature ? ` tx=${result.intent.txSignature}` : '') +
        (result.error ? ` error=${result.error}` : ''),
    );
  }
  if (dryRun) console.log('\n(dry run — no sell was broadcast; pass --live to execute)');
}

function redactConfig(config: BotConfig): unknown {
  const clone = JSON.parse(JSON.stringify(config)) as Record<string, any>;
  if (clone.wallets?.solana?.privateKeyEnv) clone.wallets.solana.privateKeyEnv = '<env var>';
  if (clone.wallets?.evm) {
    for (const k of Object.keys(clone.wallets.evm)) {
      if (clone.wallets.evm[k]?.privateKeyEnv) clone.wallets.evm[k].privateKeyEnv = '<env var>';
    }
  }
  return clone;
}

async function initKeystore(args: Args, logger: Logger): Promise<void> {
  const chain = (args.flags['chain'] as string) ?? 'solana';
  const out = resolve((args.flags['out'] as string) ?? `.pumpbot/${chain}.keystore.json`);
  const password = await promptSecret('New keystore password: ');
  const confirm = await promptSecret('Confirm password: ');
  if (password !== confirm) {
    console.error('passwords do not match');
    process.exitCode = 1;
    return;
  }
  const fromEnv = args.flags['from-env'];
  let secret: string;
  let address: string;
  if (typeof fromEnv === 'string') {
    const raw = process.env[fromEnv];
    if (!raw) throw new Error(`env ${fromEnv} is not set`);
    secret = raw.trim();
    address =
      chain === 'solana'
        ? Keypair.fromSecretKey(base58DecodeLocal(secret)).publicKey.toBase58()
        : new Wallet(secret).address;
  } else if (chain === 'solana') {
    const kp = Keypair.generate();
    secret = base58Encode(kp.secretKey);
    address = kp.publicKey.toBase58();
  } else {
    const wallet = Wallet.createRandom();
    secret = wallet.privateKey;
    address = wallet.address;
  }
  const store = encryptSecret(secret, password);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  logger.info('keystore written', { path: out, address, chain });
  console.log(`keystore: ${out}\naddress : ${address}`);
}

function base58DecodeLocal(s: string): Uint8Array {
  return base58Decode(s);
}

main().catch((err) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
