#!/usr/bin/env node
/**
 * pumpbot CLI.
 *
 *   pumpbot buy <mint> [amount] [--chain bsc] [--slippage 500] [--live]
 *   pumpbot sell <mint> [tokenAmount]
 *   pumpbot                     # interactive: paste an address, it buys with presets
 *   pumpbot status              # recent intents from the ledger
 *   pumpbot wallet              # addresses and balances
 *   pumpbot config              # effective configuration (secrets redacted)
 *   pumpbot init-keystore --chain solana --out .pumpbot/solana.json
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { Wallet } from 'ethers';
import { loadConfig, type BotConfig } from './config.js';
import { Logger } from './logger.js';
import { Ledger } from './db.js';
import { TradeRouter } from './engine/router.js';
import { encryptSecret } from './security/keystore.js';
import { base58Encode, base58Decode } from './util/base58.js';
import { formatUnits } from './util/decimal.js';
import type { ExecutionEvent } from './types.js';

interface Args {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const [command = 'interactive', ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { command, positional, flags };
}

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

  if (args.command === 'init-keystore') {
    await initKeystore(args, logger);
    return;
  }

  const config = loadConfig({
    configPath: typeof args.flags['config'] === 'string' ? (args.flags['config'] as string) : undefined,
    overrides: buildOverrides(args),
  });
  logger.setLevel(config.logLevel);

  const ledger = new Ledger(resolve(config.ledgerPath));
  const router = new TradeRouter({
    config,
    ledger,
    logger,
    promptPassword: () => promptSecret('Keystore password: '),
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
        const amountNative = args.positional[1];
        const result = await router.trade(
          {
            address,
            side: args.command,
            amountNative,
            chain: typeof args.flags['chain'] === 'string' ? (args.flags['chain'] as string) : undefined,
            slippageBps:
              typeof args.flags['slippage'] === 'string' ? Number(args.flags['slippage']) : undefined,
            force: !!args.flags['force'],
            dryRun: args.flags['live'] ? false : undefined,
          },
          { onEvent },
        );
        printResult(result);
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

function buildOverrides(args: Args): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  if (args.flags['live']) o.mode = 'live';
  if (args.flags['dry-run']) o.mode = 'dry-run';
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
  try {
    for (;;) {
      const answer = (await rl.question('address> ')).trim();
      if (!answer) continue;
      if (answer === 'q' || answer === 'exit') break;
      const result = await router.trade({ address: answer, side: 'buy' }, { onEvent });
      printResult(result);
    }
  } finally {
    rl.close();
  }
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
