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
| Token discovery | `pumpbot scan` — recently listed tokens, filtered by liquidity, holder concentration, developer wallet and pair age |
| Exit automation | `pumpbot manage` — take-profit / stop-loss sells derived from the ledger's fill history |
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
| `solana.rpcUrls` | RPC endpoints (failover pool — a failing endpoint is skipped, the next one is used) | `https://api.mainnet-beta.solana.com` |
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
| `defaults.duplicateWindowMs` | window in which a second trade of the same token and side is refused | `60000` |
| `defaults.confirmTimeoutMs` | how long to wait for a confirmation | `60000` |
| `defaults.intentDeadlineMs` | hard deadline for one intent; an expired intent is never signed or broadcast | `120000` |
| `defaults.staleIntentMs` | after this age an unfinished intent is reclaimed (unsent → `failed`, sent → `unknown`) | `600000` |
| `defaults.solanaComputeUnitPriceMicroLamports` | Solana priority fee | `100000` |
| `defaults.evmMaxPriorityFeeGwei` / `evmMaxFeeGwei` / `evmGasMultiplier` | EIP-1559 fees | `0.5` / unset / `1.3` |
| `defaults.jupiterApiKeyEnv` | env var with a Jupiter key (optional) | `JUPITER_API_KEY` |
| `policy.maxBuyPerTokenNative` | hard cap per token per buy | `"1"` |
| `policy.minLiquidityUsd` | skip pools below this liquidity (0 = off) | `0` |
| `policy.maxTopHolderBps` | largest share of the supply one wallet may hold (2000 = 20 %; 0 = off) | `0` |
| `policy.maxDevWalletBps` | largest share the developer/creator wallet may hold (0 = off) | `0` |
| `policy.minPairAgeMinutes` | skip pools younger than this (0 = off) | `0` |
| `policy.maxPairAgeMinutes` | skip pools older than this (0 = off) | `0` |
| `policy.allowMints` / `denyMints` | trade allow/deny lists | empty |
| `policy.maxOpenIntents` | concurrent open intents per token | `1` |
| `defaults.takeProfitBps` | take-profit threshold for `manage` (3000 = +30 %; 0 = off) | `0` |
| `defaults.stopLossBps` | stop-loss threshold for `manage` (2000 = -20 %; 0 = off) | `0` |
| `market.apiUrl` | market data API (DexScreener compatible) | `https://api.dexscreener.com` |
| `market.apiKeyEnv` | env var with a market data API key (optional) | `PUMPBOT_MARKET_API_KEY` |
| `market.nativeReferences` | per chain `{base: wrapped native, quote: stablecoin}` used to price the native coin in USD | built-in |
| `ledgerPath` | SQLite ledger location | `.pumpbot/ledger.db` |
| `ledgerNamespace` | namespace inside the ledger file (see §10) | `"default"` |

### Environment variables

| Variable | Effect |
|---|---|
| `PUMPBOT_MODE` | `live` / `dry-run` |
| `PUMPBOT_CONFIG` | alternative config path |
| `PUMPBOT_LEDGER` | alternative ledger path |
| `PUMPBOT_LEDGER_NS` | ledger namespace (isolate several bot instances in one file) |
| `PUMPBOT_MARKET_API_URL` | alternative market data endpoint |
| `PUMPBOT_MARKET_API_KEY_ENV` | name of the env var holding the market data API key |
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
npm start -- sell 0xTokenAddress --all             # sell the whole token position

# inspect
npm start -- status --limit 20      # recent intents from the ledger
npm start -- wallet --chain solana  # address + native balance
npm start -- config                 # effective config, secrets redacted

# discovery: recent tokens + entry-filter verdict
npm start -- scan --chain solana --limit 20
npm start -- scan --chain bsc --json

# exits: take profit / stop loss, driven by the ledger's fill history
npm start -- manage --take-profit 3000 --stop-loss 2000            # dry run
npm start -- manage --take-profit 3000 --stop-loss 2000 --live     # broadcast
npm start -- manage --token <mint> --json                          # one token only
```

CLI flags: `--chain`, `--slippage` (bps), `--amount`, `--live`, `--dry-run`,
`--force` (override the duplicate guard), `--config <path>`, `--limit`,
`--json` (`scan`, `manage`), `--decimals <n>` (sell), `--all` (sell whole
position), `--take-profit <bps>`, `--stop-loss <bps>`, `--token <address>`.

`--live` and `--dry-run` are mutually exclusive. Passing both is a usage error
(exit code 1) — the bot never silently picks one of them, because "the dry run
that was supposed to be live" is the worst possible surprise. Without either
flag the mode comes from the config file and `PUMPBOT_MODE`, and it stays
`dry-run` unless that says otherwise.

### Exit codes

The CLI is meant to be driven by a scheduler, so the exit code is part of its
contract:

| Code | Meaning |
|---|---|
| `0` | the command did what it was asked: the trade went through, **or** it was intentionally not executed (a duplicate inside the guard window, a policy block, a dry run) |
| `1` | the command failed: a usage error, a failed trade, unreadable market data, a failed sell in `manage` |

A failed trade therefore never exits `0`. `FAILED …` on stdout with exit code
`0` would be invisible to cron, Task Scheduler and every watchdog built on top
of them.

### Amount units — buy vs. sell

The amount means **different things per side**, and the bot rejects anything
that does not fit:

| Side | Amount unit | Example |
|---|---|---|
| `buy` | native coin (BNB / ETH / SOL) | `buy 0xToken 0.05` → spend 0.05 BNB |
| `sell` | **token** units | `sell 0xToken 1000` → sell 1000 tokens |

A `sell` without an amount and without `--all` is a usage error (exit code 1)
— it can never silently mean "sell everything". `--all` sells the entire token
balance that the chain reports. If the token's decimals are unknown to the
chain adapter, pass `--decimals <n>` explicitly; a non-integer value is
rejected. Selling more than the actual balance is refused before signing.

### Token discovery — `pumpbot scan`

`scan` lists recently created tokens on a chain and applies the entry filters to
each of them:

```bash
npm start -- scan --chain solana --limit 20
npm start -- scan --chain bsc --limit 50 --json
```

The output lists each candidate with its price, liquidity, pool age and the
verdict of every individual check (`pass` / `fail` / `unknown`), followed by the
number of candidates that passed.

The filters are configured under `policy`:

| Filter | Meaning |
|---|---|
| `minLiquidityUsd` | skip pools whose liquidity is below this value |
| `maxTopHolderBps` | skip tokens where the largest wallet holds more than this share of the supply |
| `maxDevWalletBps` | skip tokens where the developer/creator wallet holds more than this share |
| `minPairAgeMinutes` / `maxPairAgeMinutes` | skip pools that are too young or too old |

**The same filters gate a real buy.** They are evaluated in the buy path
*before anything is signed*, so a token that `scan` rejects can never be
bought by accident — the scanner is not just a report, it is the same gate the
trade path uses.

**A missing number is not a pass.** Each check has three states: `pass`,
`fail` and `unknown`. If the market data source or the holder source cannot
answer, the check is `unknown` and the trade is **refused**
(`cannot verify, refusing to trade`). A filter that silently passes when its
data source is down is worse than no filter at all.

Filters that are set to `0` are switched off entirely — with every filter off,
the bot never contacts the market data service at all.

### Exits — `pumpbot manage`

`manage` closes positions when they hit a profit or loss threshold. The open
position and the entry price come from the **ledger's confirmed fills**, not
from a separate state file, so the entry price is exact:

```
entry price = native coin paid ÷ tokens received
```

The current price is read from the market data source and converted into the
chain's native coin (`priceUsd ÷ nativePriceUsd`), so the comparison stays
apples-to-apples even when the native coin itself has moved since the entry.

```bash
npm start -- manage --take-profit 3000 --stop-loss 2000            # dry run
npm start -- manage --take-profit 3000 --stop-loss 2000 --live     # broadcast
npm start -- manage --token <mint> --json                          # one token only
```

- `--take-profit` / `--stop-loss` are in basis points (`3000` = +30 %,
  `2000` = −20 %). `0` switches that threshold off; the defaults come from
  `defaults.takeProfitBps` / `defaults.stopLossBps`.
- **Dry-run by default.** `manage` follows the same effective mode as `buy`
  and `sell`: it only reports what it *would* sell unless the mode is live
  (`--live`, `PUMPBOT_MODE=live` or `"mode": "live"` in the config file). When
  the live mode comes from the config file or the environment instead of an
  explicit `--live`, the run prints a warning before it broadcasts anything.
- **No price → no sale.** If the price cannot be read, the position is
  reported as `no-price` and is left alone. Acting on a missing price is how
  bots sell at the worst possible moment.
- The sell goes through the **regular trade path**, so it inherits every
  safety mechanism: policy checks, the balance read before signing, the
  slippage floor, the duplicate guard and the unknown-fill protection.
- A fully sold position disappears from the ledger's position list — the
  position *is* the fill history.

### Running it as a night watch

`scan` and `manage` are read-mostly and can be run from a scheduler. On
Windows, a repeating task is the simplest option:

```powershell
# every 5 minutes: refresh the candidate list
$action = New-ScheduledTaskAction -Execute "npm.cmd" -Argument "start -- scan --chain solana --limit 20" -WorkingDirectory "C:\path\to\pumpbot"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName "pumpbot-scan" -Action $action -Trigger $trigger
```

The same works with `manage --live` for the exit logic, but note that a
`--live` run needs the keystore password: set `PUMPBOT_KEYSTORE_PASSWORD` in
the environment of the scheduled task, otherwise the run stops at the
password prompt.

### Ledger namespaces — several bots, one file

Two bots (a scanner and a trader, or two strategies) can share a single
ledger file without interfering with each other. Every row carries a
namespace (`ns`) and every idempotency key is prefixed with it
(`<ns>:<key>`), so intents, fills, positions and duplicate guards are scoped
per namespace:

```json
{ "ledgerPath": ".pumpbot/ledger.db", "ledgerNamespace": "scanner" }
```

```bash
set PUMPBOT_LEDGER_NS=trader
```

The namespace can be set in the config file (`ledgerNamespace`) or per process
via `PUMPBOT_LEDGER_NS`. An existing ledger file is migrated automatically:
the `ns` column is added, the rows that were there before are assigned to the
`default` namespace, and their idempotency keys are rewritten to
`default:<key>` so they stay reachable and keep their idempotency
protection.

### How the trade path works

1. **Detect chain** from the address shape.
2. **Policy gate** — allow/deny list, per-token buy cap checked against the
   *resolved* amount (an omitted amount is checked against the default, not
   skipped).
3. **Entry filters** — liquidity, holder concentration, developer wallet and
   pool age are evaluated *before anything is signed*. A failed check and a
   check that cannot answer are both a refusal (see the `scan` section).
4. **Idempotency** — `sha256(chain|token|side|amount|slippage|time-bucket)`
   is written to the ledger with a UNIQUE index; an identical intent is never
   created twice. Dry runs use their own key namespace (`dry-run:<key>`) so a
   simulation never burns the idempotency key of the next live trade.
5. **Duplicate guard** — a recent trade of the same token **and the same side**
   inside `duplicateWindowMs` blocks the trade (survives restarts). A recent
   *buy* never blocks a *sell* and vice versa.
6. **Open-intent guard** — at most `policy.maxOpenIntents` live intents per
   token; intents that went stale (older than `defaults.staleIntentMs`) do not
   count and are reclaimed instead of blocking the token forever.
7. **Quote** — every candidate pool is priced; the best output wins.
8. **Balance check (fail-closed)** — the native balance is read *before*
   signing. If it cannot be read, the trade is aborted; nothing is signed and
   nothing is broadcast.
9. **Build → sign → submit → confirm**, with retries. The intent deadline
   (`defaults.intentDeadlineMs`) is refreshed on every attempt and checked
   *before* broadcasting, so an expired intent never reaches the chain.

### Pool selection

- **Solana**: the bonding curve (Pump program), the canonical PumpSwap pool and
  Jupiter are quoted **in parallel**, and the venue with the largest expected
  output wins — a real comparison, not a fixed priority order. If one venue
  cannot price the trade it is skipped (with its reason kept for the log); if
  every venue fails, the error names *all* the reasons instead of swallowing
  them. Jupiter reports the underlying cause as well (a `fetch failed` is
  followed by what actually went wrong, e.g. a TLS handshake that never
  finished).
- **Solana RPCs**: `solana.rpcUrls` is a failover pool. A failing endpoint is
  put on a short cool-down and the next endpoint is used; if all of them fail,
  the error lists every endpoint and its reason.
- **EVM**: each configured router (and each V3 fee tier) is priced by
  **simulating the router call with `eth_call`** — a real comparison of real
  outputs, not a third-party quote API. The simulation is also the slippage
  floor, so the minimum received amount comes from the chain itself.
- **EVM sells**: the plan is `approve(WETH) → swap(minOut = quoted − slippage) →
  unwrap(minOut)`; the minimum output is never `0`, and a reverted transaction
  is reported as *not confirmed* instead of a successful sell.
- **EVM buys**: the router call is first simulated as a direct native payment;
  if that path is unavailable the bot falls back to `wrap → approve → swap`.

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

### Intent states and the “unknown” case

`created → quoted → signed → submitted → confirmed`, plus `failed`, `dry-run`
and `unknown`.

- A transaction that **landed but whose confirmation was lost** is written back
  as `confirmed` — it never stays in `submitted`.
- If the fill state cannot be determined (RPC timeout after broadcast), the
  intent is parked as `unknown`. An unknown intent is **not** retried (that is
  what causes double-buys) but it also does not lock the token forever: it is
  excluded from the open-intent count and reclaimed after
  `defaults.staleIntentMs`.
- Intents left behind by a crashed process are reclaimed on the next run:
  unsent ones (`created`/`quoted`/`signed`) become `failed`, sent ones become
  `unknown`.

## 7. Security notes

- **Dry-run by default.** `live` requires `--live`, `PUMPBOT_MODE=live` or
  `"mode": "live"` in the config file.
- **`--live` and `--dry-run` never combine.** Asking for both is a usage error
  (exit code 1) instead of a silent choice; the same goes for a `--live` run
  whose live mode only comes from the config file — `manage` warns about that
  case before it broadcasts.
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
npm test        # 117 unit tests (node:test)
```

Coverage: decimal/slippage maths, base58, encrypted keystore (round-trip, wrong
password, tampered ciphertext, no plaintext on disk), logger redaction,
ledger semantics (idempotency, fills, side-aware duplicate guard, open-intent
count, stale-intent reclaim, namespaces), config loading/validation, the
executor's retry/duplicate behaviour (same-trade-twice, landed-but-unconfirmed,
retry-until-max, dry-run, fail-closed balance, unknown-fill parking), the
policy gate (buy cap on the resolved amount, allow/deny lists), the EVM adapter
(simulation inputs, slippage floor, approve/unwrap plan, revert detection,
nonce sequence, deadline, dry-run vs. live `prepare()`) and the Solana adapter
(best venue wins, per-venue failure reporting, RPC failover, deadline), the
market data client (404 vs. error, transport-failure reporting, native price
conversion), the entry filters
(liquidity, holder concentration, developer wallet, pool age — pass / fail /
unknown), the scanner, the position manager (entry price from fills,
take-profit / stop-loss, no-price protection, dry run) and the CLI contract
(argument parsing, `--live` / `--dry-run` conflict, exit codes).

## 10. Project layout

```
src/
  cli.ts                 CLI entry point (interactive loop, buy/sell/scan/manage/status/wallet/config)
  config.ts              config model, defaults, env overrides, validation
  db.ts                  SQLite ledger (intents / attempts / fills, namespaced)
  logger.ts              structured logger with secret redaction
  types.ts               shared types
  security/keystore.ts   scrypt + AES-256-GCM keystore
  chains/
    adapter.ts           ChainAdapter interface
    evm/                 chain registry, EVM adapter (V2/V3 routers), wallet
    solana/              Solana adapter (curve / PumpSwap / Jupiter), wallet
    market/
      marketData.ts      market data client (DexScreener-compatible), token metrics, native price
      holders.ts         holder data source, concentration analysis (Solana)
  engine/
    executor.ts          idempotency, duplicate guard, retry loop, fill detection
    router.ts            chain detection, policy gate, entry filters, trade orchestration
    scan.ts              candidate discovery and the entry filters
    manage.ts            take-profit / stop-loss position manager
  bench/                 mock RPC, fixtures, benchmark harness
  util/                  decimal maths, base58, CLI argument parsing, exit codes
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
- **The market data source is a third-party index, not the chain.** Liquidity,
  price and pool age come from a DexScreener-compatible API. It is a *view* of
  the market, not ground truth: a token can be filtered out because the index
  has no pair for it yet, and the index can lag behind the chain. Point
  `market.apiUrl` at your own data source if you need something else.
- **Holder concentration is Solana-only.** There is no EVM holder indexer
  wired in, so `maxTopHolderBps` / `maxDevWalletBps` on an EVM chain always
  evaluate to `unknown`. Because unknown checks are a refusal, enabling them
  on an EVM chain **blocks every EVM buy**. Keep them `0` for EVM chains.
- **The top-holder figure is a lower bound.** Solana's
  `getTokenLargestAccounts` returns *token accounts*, not owner wallets, so
  several accounts of the same wallet look like several holders. Pool and
  curve accounts are excluded (via the DexScreener pair address and the pump
  bonding-curve PDA), but an incomplete exclusion inflates the reported
  concentration.
- **`scan` depends on a "recent token profiles" endpoint.** The candidate list
  comes from the market provider's latest-token-profiles feed and is filtered
  by chain only — the provider decides the order, not the bot. It is a
  discovery feed, not a guaranteed "newly created" list.
- **The market data paths are verified against the live API only on Solana.**
  The Solana side was exercised end to end through an HTTP proxy (real token
  metrics, real prices, a real dry-run buy quote and a real `manage` take-profit
  decision); the EVM side is still stub-only. Note that the provider answers the
  `/latest/dex/...` endpoints with a `{ schemaVersion, pairs: [...] }` envelope
  while `/tokens/v1/...` returns a bare array — both shapes are accepted, because
  reading only one of them silently turns every price into "unknown". Run
  `pumpbot scan --chain solana` and `pumpbot manage --take-profit 3000
  --stop-loss 2000` on your own machine before trusting the live numbers.
- **Dry-run EVM selling depends on `stateDiff` support.** The dry-run path
  probes the token allowance with a state-override `eth_call`, which needs a
  geth ≥ 1.11 style node. Public BSC endpoints often do not support it; the V2
  router path falls back to the `getAmountsOut` view instead, but V3 has no
  equivalent view, so a dry-run V3 sell can still fail to price on such nodes.
- **Live EVM behaviour is only asserted against stubs.** The EVM tests use a
  fake provider: the real semantics of `exactInputSingle` being payable and
  the WETH-approval requirement were *not* verified against a node. Run a
  small `--live` round-trip on your own machine before trusting it with
  meaningful size.
