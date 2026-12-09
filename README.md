# pumpbot

A fast, safety-first auto-buy / auto-sell bot for Pump.fun-style tokens across
**Solana** and **EVM chains**. Paste a token address, the bot resolves the chain,
picks the best pool, and executes with your preset amount, slippage and fee
settings.

Built on the **official Pump SDKs** (`@pump-fun/pump-sdk`,
`@pump-fun/pump-swap-sdk`) — no hardcoded program IDs or Anchor discriminators.

---

## 1. What it does

| Capability | Status |
|---|---|
| Solana bonding-curve buy/sell (Pump program) | implemented via `pump-sdk` |
| Solana PumpSwap AMM buy/sell | implemented via `pump-swap-sdk` |
| Solana fallback routing | Jupiter router (optional API key) |
| EVM (BNB Chain / Base / Ethereum / Arbitrum / Polygon / Avalanche) | Uniswap-V2 & V3-style routers, native + wrapped input |
| Automatic pool selection | real comparison — every candidate pool/router is priced and the best output wins |
| Automatic chain detection | `0x…` → EVM, base58 → Solana |
| Buy / sell controls | `pumpbot buy` / `pumpbot sell` / interactive paste loop |
| Amount, slippage, fees | per-trade overrides + persistent presets in the config file |
| Secure wallet handling | encrypted keystore (scrypt + AES-256-GCM), env-var password, redacting logger |
| Retries without duplicate purchases | 3 independent layers (see §6) |
| Execution-speed measurement | offline mock harness + read-only live harness (`npm run bench:live`) |

**Default mode is `dry-run`.** Nothing is ever broadcast unless you explicitly
pass `--live` or set `PUMPBOT_MODE=live`.

---

## 2. Requirements

- Node.js **>= 22.5** (uses the built-in `node:sqlite` module; developed on Node 24)
- npm 9+
- Windows / macOS / Linux

## 3. Install

```bash
npm install --no-audit --no-fund
npm run build
```

Optional: link the CLI globally.

```bash
npm link          # then: pumpbot status
```

Without linking, run it through npm:

```bash
npm start -- status
```

## 4. Configure

Copy the sample config and edit it:

```bash
cp pumpbot.config.json pumpbot.config.json.local   # or just edit pumpbot.config.json
```

Precedence, lowest to highest:

```
built-in defaults  →  config file  →  environment variables  →  CLI flags
```

### Config reference

| Key | Meaning | Default |
|---|---|---|
| `mode` | `dry-run` or `live` | `dry-run` |
| `logLevel` | `debug` / `info` / `warn` / `error` | `info` |
| `defaultEvmChain` | EVM chain used when the caller does not name one | `bsc` |
| `solana.rpcUrls` | RPC endpoints (round-robin) | `https://api.mainnet-beta.solana.com` |
| `solana.commitment` | `processed` / `confirmed` / `finalized` | `processed` |
| `evm.<chain>.chainId` | EVM chain id | — |
| `evm.<chain>.rpcUrls` | RPC endpoints | per chain |
| `evm.<chain>.nativeSymbol` | native asset symbol (`BNB`, `ETH`, …) | — |
| `evm.<chain>.nativeDecimals` | native asset decimals | `18` |
| `evm.<chain>.wrappedNative` | WETH9-compatible wrapper address | — |
| `evm.<chain>.routers[]` | `{kind: "uniswap-v3"\|"uniswap-v2", address, feeTiers?}` | — |
| `wallets.solana.keystorePath` | encrypted Solana keystore | — |
| `wallets.evm.<chain>.keystorePath` | encrypted EVM keystore | — |
| `wallets.*.passwordEnv` | env var holding the keystore password | `PUMPBOT_KEYSTORE_PASSWORD` |
| `defaults.amountNative` | default spend per buy (native units, decimal string) | `"0.02"` |
| `defaults.slippageBps` | slippage in basis points (500 = 5 %) | `500` |
| `defaults.maxAttempts` | attempts per intent | `3` |
| `defaults.retryDelayMs` | base retry back-off (× attempt number) | `400` |
| `defaults.duplicateWindowMs` | window in which a second buy of the same token is refused | `60000` |
| `defaults.confirmTimeoutMs` | how long to wait for a confirmation | `60000` |
| `defaults.solanaComputeUnitPriceMicroLamports` | Solana priority fee | `100000` |
| `defaults.evmMaxPriorityFeeGwei` / `evmMaxFeeGwei` / `evmGasMultiplier` | EIP-1559 fees | `0.5` / unset / `1.3` |
| `defaults.jupiterApiKeyEnv` | env var with a Jupiter key (optional) | `JUPITER_API_KEY` |
| `policy.maxBuyPerTokenNative` | hard cap per token per buy | `"1"` |
| `policy.minLiquidityUsd` | skip pools below this liquidity (0 = off) | `0` |
| `policy.allowMints` / `denyMints` | trade allow/deny lists | empty |
| `policy.maxOpenIntents` | concurrent open intents per token | `1` |
| `ledgerPath` | SQLite ledger location | `.pumpbot/ledger.db` |

### Environment variables

| Variable | Effect |
|---|---|
| `PUMPBOT_MODE` | `live` / `dry-run` |
| `PUMPBOT_CONFIG` | alternative config path |
| `PUMPBOT_LEDGER` | alternative ledger path |
| `PUMPBOT_SOLANA_RPC` | comma-separated Solana RPCs |
| `PUMPBOT_EVM_RPC` | comma-separated RPCs for the default EVM chain |
| `PUMPBOT_SLIPPAGE_BPS`, `PUMPBOT_AMOUNT`, `PUMPBOT_MAX_ATTEMPTS` | preset overrides |
| `PUMPBOT_LOG_LEVEL` | log level |
| `PUMPBOT_KEYSTORE_PASSWORD` | keystore password (never put it in the config file) |
| `JUPITER_API_KEY` | optional Jupiter API key |

## 5. Wallet setup (keystore)

Private keys are **never** stored in the config file. Create an encrypted
keystore instead:

```bash
# Solana: generates a new keypair and writes it encrypted
npm start -- init-keystore --chain solana --out .pumpbot/solana.keystore.json

# EVM: generates a new random wallet and writes it encrypted
npm start -- init-keystore --chain bsc --out .pumpbot/bsc.keystore.json

# import an existing key instead of generating one (read from an env var, never echoed)
set BSC_PRIVATE_KEY=0x...
npm start -- init-keystore --chain bsc --out .pumpbot/bsc.keystore.json --from-env BSC_PRIVATE_KEY
```

The keystore is `scrypt(N=32768, r=8, p=1)` + **AES-256-GCM** JSON (format
`v1`). The password comes from `PUMPBOT_KEYSTORE_PASSWORD` or an interactive
prompt. If you prefer an env var with a raw key (automation only, discouraged):

```json
"wallets": { "evm": { "bsc": { "privateKeyEnv": "BSC_PRIVATE_KEY" } } }
```

## 6. Usage

```bash
# interactive: paste an address, it buys with your presets
npm start

# one-shot buys / sells
npm start -- buy 0xTokenAddress 0.05 --chain bsc --slippage 300
npm start -- buy 0xTokenAddress 0.05 --live        # broadcast for real
npm start -- sell 0xTokenAddress 1000 --live        # sell 1000 token units

# inspect
npm start -- status --limit 20      # recent intents from the ledger
npm start -- wallet --chain solana  # address + native balance
npm start -- config                 # effective config, secrets redacted
```

CLI flags: `--chain`, `--slippage` (bps), `--amount`, `--live`, `--dry-run`,
`--force` (override the duplicate guard), `--config <path>`, `--limit`.

### How the trade path works

1. **Detect chain** from the address shape.
2. **Policy gate** — allow/deny list, per-token buy cap.
3. **Idempotency** — `sha256(chain|token|side|amount|slippage|time-bucket)`
   is written to the ledger with a UNIQUE index; an identical intent is never
   created twice.
4. **Duplicate guard** — a recent *buy* of the same token inside
   `duplicateWindowMs` blocks the trade (survives restarts).
5. **Open-intent guard** — at most `policy.maxOpenIntents` live intents per token.
6. **Quote** — every candidate pool is priced; the best output wins.
7. **Build → sign → submit → confirm**, with retries.

### Pool selection

- **Solana**: bonding curve first (Pump program), then the canonical PumpSwap
  pool, then Jupiter as fallback. Each candidate is priced with the SDK's own
  quote math and the best expected output wins.
- **EVM**: each configured router (and each V3 fee tier) is priced by
  **simulating the router call with `eth_call`** — a real comparison of real
  outputs, not a third-party quote API. The simulation is also the slippage
  floor, so the minimum received amount comes from the chain itself.

### Fee handling

Fees come from the SDKs' own bps values (`computeFeesBps`), so protocol,
creator and LP fees are the on-chain numbers, not guesses. Slippage is tracked
internally in basis points and passed to the SDKs as **percent** (both SDKs
expect percent). Native decimals are per-chain (SOL = 9, EVM = per config).

### No duplicate purchases — three independent layers

1. **Idempotency key** — the same logical trade can only create one intent
   (UNIQUE index in SQLite, so it is atomic across processes).
2. **Fill ledger** — every confirmed fill is recorded; a second buy of the same
   token inside the window is refused, even after a restart.
3. **Balance-delta re-check before every retry** — if an attempt failed *after*
   the transaction had already landed, the token balance has moved; the bot
   records the fill and **does not re-broadcast**. This is the case that
   "retry on timeout" usually double-buys.

## 7. Security notes

- **Dry-run by default.** `live` requires `--live` or `PUMPBOT_MODE=live`.
- Keys are encrypted at rest (scrypt + AES-256-GCM); the password never
  touches disk.
- The logger **redacts secrets**: hex private keys, JWTs, URL credentials and
  any field whose name looks secret (`private_key`, `privateKeyEnv`, …) are
  masked at every nesting depth. `pumpbot config` prints the effective
  configuration with secrets replaced.
- No secret is ever written to the config file, the ledger, or the log.
- Start with a dedicated wallet that holds only what you are willing to trade.

## 8. Measured execution speeds

Two harnesses ship with the project. **Numbers are always labelled with the
mode that produced them** — a mock-RPC number is not a mainnet number.

### 8.1 Offline mock harness (what was measured here)

`npm run bench` starts an in-process mock RPC (60 ms simulated latency + up to
20 ms jitter per request), drives the **real SDK quote math and the real
instruction builders**, and times each stage of the pipeline. 50 iterations per
path, measured on the development machine:

```
solana-curve
  quote                  n= 50  min=    0.15ms  p50=    0.21ms  p95=    0.56ms  max=    3.59ms  mean=    0.33ms
  build                  n= 50  min=    6.40ms  p50=    7.57ms  p95=   11.89ms  max=   14.60ms  mean=    7.93ms
  blockhash              n= 50  min=   67.63ms  p50=   83.49ms  p95=   86.38ms  max=  128.16ms  mean=   79.05ms
  sign+submit            n= 50  min=  153.74ms  p50=  170.63ms  p95=  186.72ms  max=  202.73ms  mean=  171.87ms
  confirm                n= 50  min=   75.87ms  p50=   78.00ms  p95=   93.06ms  max=   94.32ms  mean=   81.19ms

solana-amm
  quote (pricing)        n= 50  min=    0.27ms  p50=    0.33ms  p95=    0.42ms  max=    1.31ms  mean=    0.35ms

evm-v3
  quote (simulated)      n= 50  min=  259.90ms  p50=  279.74ms  p95=  306.71ms  max=  325.95ms  mean=  284.41ms
  build                  n= 50  min=   75.70ms  p50=   91.89ms  p95=  107.77ms  max=  107.95ms  mean=   91.37ms
  sign+submit            n= 50  min=  359.73ms  p50=  379.88ms  p95=  409.72ms  max=  418.23ms  mean=  383.62ms
  confirm                n= 50  min=   70.14ms  p50=   86.24ms  p95=  102.42ms  max=  104.24ms  mean=   85.80ms
```

Read this as: **the bot's own compute is sub-millisecond to single-digit
milliseconds**; everything else is network latency. The mock's simulated RPC
latency dominates the Solana `blockhash`/`confirm` numbers, and the EVM path
shows what an `eth_call` + `eth_sendRawTransaction` costs against a slow RPC.

### 8.2 Live harness (measure on your own machine)

```bash
# Solana: quote / build / sign / blockhash / submit / confirm against a real RPC
set PUMPBOT_BENCH_SOLANA_RPC=https://your-rpc
set PUMPBOT_BENCH_MINT=<a pump.fun mint>
npm run bench:live

# EVM
set PUMPBOT_BENCH_EVM_RPC=https://your-rpc
set PUMPBOT_BENCH_TOKEN=0x...
set PUMPBOT_BENCH_ROUTER=0x...
set PUMPBOT_BENCH_CHAIN_ID=56
npm run bench:live
```

`--live` is **read-only**: it quotes, builds and signs, but never broadcasts.
Use a paid RPC — public endpoints are rate-limited and will dominate your
numbers.

## 9. Tests

```bash
npm test        # 44 unit tests (node:test)
```

Coverage: decimal/slippage maths, base58, encrypted keystore (round-trip, wrong
password, tampered ciphertext, no plaintext on disk), logger redaction,
ledger semantics (idempotency, fills, duplicate guard, open-intent count),
config loading/validation, and the executor's retry/duplicate behaviour
(same-trade-twice, landed-but-unconfirmed, retry-until-max, dry-run).

## 10. Project layout

```
src/
  cli.ts                 CLI entry point (interactive loop, buy/sell/status/wallet/config)
  config.ts              config model, defaults, env overrides, validation
  db.ts                  SQLite ledger (intents / attempts / fills)
  logger.ts              structured logger with secret redaction
  types.ts               shared types
  security/keystore.ts   scrypt + AES-256-GCM keystore
  chains/
    adapter.ts           ChainAdapter interface
    evm/                 chain registry, EVM adapter (V2/V3 routers), wallet
    solana/              Solana adapter (curve / PumpSwap / Jupiter), wallet
  engine/
    executor.ts          idempotency, duplicate guard, retry loop, fill detection
    router.ts            chain detection, policy gate, trade orchestration
  bench/                 mock RPC, fixtures, benchmark harness
  util/                  decimal maths, base58
  test/                  unit tests
```

## 11. Known limitations

- **The mock harness does not decode real program accounts.** It drives the
  SDKs' real quote maths and real instruction builders against synthetic state;
  the account-decode step (`PUMP_SDK.decodeBondingCurveNullable` and friends) is
  exercised only in `--live` mode.
- **Router addresses are configuration, not truth.** Verify them against the
  chain's own documentation before using real funds; pump.fun's own EVM router
  address is intentionally left unset in the sample config.
- A **sell** needs the token balance and the router's approval path; the
  adapters build the sell call but the flow is not as exercised as the buy path.
- Jupiter is used as a *quote/routing fallback* on Solana; it needs network
  access and benefits from an API key.
