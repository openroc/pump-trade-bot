/**
 * Local mock RPC servers.
 *
 * A single HTTP server emulates the JSON-RPC surface the bot uses:
 *   - Solana: getLatestBlockhash, sendRawTransaction, getSignatureStatuses,
 *     getAccountInfo, getBalance, getTokenAccountsByOwner,
 *     getParsedAccountInfo, getMinimumBalanceForRentExemption
 *   - EVM: eth_chainId, eth_call, eth_estimateGas, eth_getBalance,
 *     eth_getTransactionCount, eth_gasPrice, eth_maxPriorityFeePerGas,
 *     eth_sendRawTransaction, eth_getTransactionReceipt, eth_getCode
 *
 * Artificial latency is configurable so the benchmark can model a real RPC
 * (e.g. 60 ms round trip) instead of measuring loopback-only timings.
 */
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { keccak256 } from 'ethers';

export interface MockRpcOptions {
  /** Added latency to every request, in ms. */
  latencyMs?: number;
  /** Jitter added on top of the latency, in ms (uniform). */
  jitterMs?: number;
  /** EVM chain id reported by the mock. */
  chainId?: number;
  /** Amount out returned by the mock router's `exactInputSingle`. */
  mockAmountOut?: bigint;
  port?: number;
}

export interface MockRpcHandle {
  url: string;
  port: number;
  /** Every request the mock received, for assertions. */
  calls: Array<{ method: string; at: number }>;
  close(): Promise<void>;
}

export async function startMockRpc(opts: MockRpcOptions = {}): Promise<MockRpcHandle> {
  const latencyMs = opts.latencyMs ?? 0;
  const jitterMs = opts.jitterMs ?? 0;
  const chainId = opts.chainId ?? 56;
  const amountOut = opts.mockAmountOut ?? 1_000_000n;
  const calls: Array<{ method: string; at: number }> = [];

  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const delay = latencyMs + (jitterMs ? Math.random() * jitterMs : 0);
      const respond = () => {
        let payload: any;
        try {
          payload = JSON.parse(body || '{}');
        } catch {
          payload = {};
        }
        const result = handle(payload);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      };
      if (delay > 0) setTimeout(respond, delay);
      else respond();
    });
  });

  function handle(payload: any): unknown {
    const method = payload.method as string;
    calls.push({ method, at: Date.now() });
    const id = payload.id ?? null;
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    const err = (message: string) => ({ jsonrpc: '2.0', id, error: { code: -32000, message } });

    switch (method) {
      /* ---------------- Solana ---------------- */
      case 'getLatestBlockhash':
        return ok({
          context: { slot: 1000 },
          value: {
            // 32 zero bytes in base58 - a syntactically valid blockhash.
            blockhash: '11111111111111111111111111111111',
            lastValidBlockHeight: 2000,
          },
        });
      case 'getBlockHeight':
        return ok(2000);
      case 'getBalance':
        return ok({ context: { slot: 1000 }, value: 5_000_000_000 });
      case 'sendRawTransaction': {
        const body = JSON.stringify(payload.params ?? '');
        const sig = createHash('sha256').update(body).digest('base64').slice(0, 88);
        return ok(sig);
      }
      // web3.js prefights a transaction with `sendTransaction` before
      // broadcasting it; the mock accepts it and returns a signature.
      case 'sendTransaction': {
        const body = JSON.stringify(payload.params ?? '');
        const sig = createHash('sha256').update(body).digest('base64').slice(0, 88);
        return ok(sig);
      }
      case 'simulateTransaction':
        return ok({ context: { slot: 1000 }, value: { err: null, logs: [] } });
      case 'getSignatureStatuses':
        return ok({
          context: { slot: 1001 },
          value: [{ slot: 1001, confirmations: 1, err: null, confirmationStatus: 'confirmed' }],
        });
      case 'getAccountInfo':
        return ok({ context: { slot: 1000 }, value: null });
      case 'getTokenAccountsByOwner':
        return ok({ context: { slot: 1000 }, value: [] });
      case 'getParsedAccountInfo':
        return ok({ context: { slot: 1000 }, value: null });
      case 'getMinimumBalanceForRentExemption':
        return ok(890880);
      case 'getLatestBlockhashBatch':
        return ok({ context: { slot: 1000 }, value: [] });

      /* ---------------- EVM ---------------- */
      case 'eth_chainId':
        return ok('0x' + chainId.toString(16));
      case 'net_version':
        return ok(String(chainId));
      case 'eth_blockNumber':
        return ok('0x1');
      case 'eth_getBalance':
        return ok('0x' + (10n ** 18n).toString(16));
      case 'eth_getTransactionCount':
        return ok('0x0');
      case 'eth_gasPrice':
        return ok('0x3b9aca00'); // 1 gwei
      case 'eth_maxPriorityFeePerGas':
        return ok('0x3b9aca00');
      case 'eth_estimateGas':
        return ok('0x5208'); // 21000
      case 'eth_getCode':
        return ok('0x');
      case 'eth_call': {
        const data = String(payload.params?.[0]?.data ?? '');
        // Uniswap-V3 `exactInputSingle` returns the amount out (uint256).
        if (data.startsWith('0x414bf389') || data.startsWith('0x38ed1739')) {
          return ok('0x' + amountOut.toString(16).padStart(64, '0'));
        }
        // Uniswap-V2 `swapExactETHForTokens` returns uint256[] amounts.
        if (data.startsWith('0x7ff36ab5')) {
          const word = (v: bigint) => v.toString(16).padStart(64, '0');
          return ok('0x' + '20'.padStart(64, '0') + '02'.padStart(64, '0') + word(amountOut) + word(amountOut));
        }
        // ERC20 balanceOf / allowance.
        if (data.startsWith('0x70a08231') || data.startsWith('0xdd62ed3e')) {
          return ok('0x' + (10n ** 21n).toString(16).padStart(64, '0'));
        }
        return ok('0x');
      }
      case 'eth_sendRawTransaction': {
        // The hash must be the keccak256 of the raw transaction, exactly like a
        // real node returns it (ethers verifies this).
        const raw = String(payload.params?.[0] ?? '');
        const bytes = raw.startsWith('0x') ? Buffer.from(raw.slice(2), 'hex') : Buffer.from(raw);
        return ok(keccak256(bytes));
      }
      case 'eth_getTransactionReceipt':
        return ok({
          transactionHash: '0x' + 'ab'.repeat(32),
          blockNumber: '0x1',
          blockHash: '0x' + 'cd'.repeat(32),
          transactionIndex: '0x0',
          from: '0x' + '11'.repeat(20),
          to: '0x' + '22'.repeat(20),
          cumulativeGasUsed: '0x5208',
          gasUsed: '0x5208',
          effectiveGasPrice: '0x3b9aca00',
          contractAddress: null,
          logs: [],
          logsBloom: '0x' + '00'.repeat(256),
          status: '0x1',
          type: '0x2',
          effectiveGasPriceWei: undefined,
        });
      case 'eth_feeHistory':
        return ok({
          oldestBlock: '0x1',
          baseFeePerGas: ['0x3b9aca00'],
          gasUsedRatio: [0.5],
          reward: [['0x3b9aca00']],
        });
      case 'eth_getBlockByNumber':
        return ok({
          number: '0x1',
          hash: '0x' + 'cd'.repeat(32),
          parentHash: '0x' + 'ef'.repeat(32),
          nonce: '0x0000000000000000',
          timestamp: '0x' + Date.now().toString(16),
          gasLimit: '0x1c9c380',
          gasUsed: '0x5208',
          baseFeePerGas: '0x3b9aca00',
          difficulty: '0x0',
          totalDifficulty: '0x0',
          miner: '0x' + '11'.repeat(20),
          extraData: '0x',
          mixHash: '0x' + '00'.repeat(32),
          nonce2: undefined,
          sha3Uncles: '0x' + '00'.repeat(32),
          logsBloom: '0x' + '00'.repeat(256),
          stateRoot: '0x' + '00'.repeat(32),
          transactionsRoot: '0x' + '00'.repeat(32),
          receiptsRoot: '0x' + '00'.repeat(32),
          size: '0x0',
          uncles: [],
          transactions: [],
        });
      default:
        return err(`mock rpc: unhandled method ${method}`);
    }
  }

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    calls,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
