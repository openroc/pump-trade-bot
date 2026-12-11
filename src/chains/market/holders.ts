/**
 * Holder concentration and developer-wallet analysis.
 *
 * The entry filters of a pump.fun style bot need to know who holds a token.
 * Two numbers matter:
 *
 *   - **Concentration** — how much of the supply sits on the largest wallets.
 *     A token where one address holds 40 % of the supply can be dumped on the
 *     market at any moment.
 *   - **Developer wallet** — the address that created the coin usually keeps
 *     a chunk of the supply and can sell it whenever it wants.
 *
 * Both are read from the chain (Solana RPC), not from an indexer, so the
 * numbers are as fresh as the RPC allows.
 *
 * Everything here is deliberately expressed through a tiny `HolderSource`
 * interface: the analysis logic is pure and can be tested without a node.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import { OnlinePumpSdk, bondingCurvePda } from '@pump-fun/pump-sdk';

export interface HolderEntry {
  /** Token account address (Solana) or wallet address (EVM). */
  address: string;
  /** Raw token amount. */
  amount: bigint;
}

export interface HolderSource {
  /** The largest token accounts of a mint, ordered by amount descending. */
  largestAccounts(mint: string): Promise<HolderEntry[]>;
  /** Total supply of the token, in raw units. */
  supply(mint: string): Promise<bigint>;
  /** Token amount held by an owner (all of their token accounts). */
  balanceOfOwner?(owner: string, mint: string): Promise<bigint>;
  /** The address that created the coin, when it can be determined. */
  creatorOf?(mint: string): Promise<string | undefined>;
}

export interface HolderSnapshot extends HolderEntry {
  /** Share of the total supply, in basis points. */
  shareBps: number;
}

export interface DevWallet {
  address: string;
  amount: bigint;
  shareBps: number;
}

export interface HolderAnalysis {
  /** Total supply, when it could be read. */
  supply?: bigint;
  /** Largest non-excluded holders. */
  holders: HolderSnapshot[];
  /** Share of the largest holder, in bps. */
  top1ShareBps?: number;
  /** Combined share of the five largest holders, in bps. */
  top5ShareBps?: number;
  /** The developer / creator wallet, when it could be determined. */
  devWallet?: DevWallet;
  /** Addresses that were ignored (pools, curve accounts). */
  excluded: string[];
  /** Set when the analysis could not be completed. */
  error?: string;
}

export interface HolderAnalyzer {
  analyze(params: { chain: string; address: string; exclude?: string[] }): Promise<HolderAnalysis>;
}

const BPS = 10_000n;

/**
 * Pure analysis: given the raw holder data, compute the concentration.
 *
 * `exclude` holds addresses that are *not* holders in the economic sense —
 * the pool itself and the bonding curve. Counting them would make every
 * liquid token look like a concentrated scam.
 */
export async function analyzeHolders(
  source: HolderSource,
  params: { address: string; exclude?: string[] },
): Promise<HolderAnalysis> {
  const excluded = new Set((params.exclude ?? []).map((a) => a.toLowerCase()));
  let supply: bigint;
  let accounts: HolderEntry[];
  try {
    supply = await source.supply(params.address);
    accounts = await source.largestAccounts(params.address);
  } catch (err) {
    return {
      holders: [],
      excluded: [...excluded],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (supply <= 0n) {
    return { holders: [], excluded: [...excluded], error: 'supply is zero or unknown' };
  }

  const holders: HolderSnapshot[] = accounts
    .filter((a) => !excluded.has(a.address.toLowerCase()))
    .slice(0, 20)
    .map((a) => ({ ...a, shareBps: Number((a.amount * BPS) / supply) }));

  const analysis: HolderAnalysis = {
    supply,
    holders,
    excluded: [...excluded],
  };
  if (holders.length) {
    analysis.top1ShareBps = holders[0].shareBps;
    analysis.top5ShareBps = holders.slice(0, 5).reduce((sum, h) => sum + h.shareBps, 0);
  }

  if (source.creatorOf) {
    try {
      const creator = await source.creatorOf(params.address);
      if (creator && !excluded.has(creator.toLowerCase()) && source.balanceOfOwner) {
        const amount = await source.balanceOfOwner(creator, params.address);
        analysis.devWallet = {
          address: creator,
          amount,
          shareBps: Number((amount * BPS) / supply),
        };
      }
    } catch {
      // A token that is not a pump.fun coin has no curve and therefore no
      // creator to read. That is not an error: the dev-wallet check simply
      // stays "unknown".
    }
  }
  return analysis;
}

/** Solana-backed holder source. */
export class SolanaHolderSource implements HolderSource {
  private connection: Connection;
  private sdk: OnlinePumpSdk;

  constructor(connection: Connection) {
    this.connection = connection;
    this.sdk = new OnlinePumpSdk(connection);
  }

  async largestAccounts(mint: string): Promise<HolderEntry[]> {
    const key = new PublicKey(mint);
    const res = await this.connection.getTokenLargestAccounts(key);
    return res.value.map((v) => ({ address: v.address.toBase58(), amount: BigInt(String(v.amount)) }));
  }

  async supply(mint: string): Promise<bigint> {
    const res = await this.connection.getTokenSupply(new PublicKey(mint));
    return BigInt(String(res.value.amount));
  }

  async balanceOfOwner(owner: string, mint: string): Promise<bigint> {
    const accounts = await this.connection.getTokenAccountsByOwner(new PublicKey(owner), {
      mint: new PublicKey(mint),
    });
    let total = 0n;
    for (const acc of accounts.value) {
      const info = acc.account.data as {
        parsed?: { info?: { tokenAmount?: { amount?: string } } };
      };
      const amount = info?.parsed?.info?.tokenAmount?.amount;
      if (amount) total += BigInt(amount);
    }
    return total;
  }

  async creatorOf(mint: string): Promise<string | undefined> {
    const curve = await this.sdk.fetchBondingCurve(new PublicKey(mint));
    const creator = (curve as { creator?: PublicKey }).creator;
    return creator ? creator.toBase58() : undefined;
  }
}

/**
 * The bonding-curve PDA of a mint.
 *
 * The curve holds a large part of the supply, but it is the pool — not a
 * holder — so it must not count towards the concentration.
 */
export function curveAddress(mint: string): string | undefined {
  try {
    return bondingCurvePda(new PublicKey(mint)).toBase58();
  } catch {
    return undefined;
  }
}

/** Holder analyzer that works for Solana and reports "unknown" elsewhere. */
export class ChainHolderAnalyzer implements HolderAnalyzer {
  private sources = new Map<string, HolderSource>();

  constructor(sources: Record<string, HolderSource>) {
    for (const [chain, source] of Object.entries(sources)) this.sources.set(chain, source);
  }

  async analyze(params: {
    chain: string;
    address: string;
    exclude?: string[];
  }): Promise<HolderAnalysis> {
    const source = this.sources.get(params.chain);
    if (!source) {
      return {
        holders: [],
        excluded: params.exclude ?? [],
        error: `holder data is not available for chain "${params.chain}"`,
      };
    }
    return analyzeHolders(source, params);
  }
}
