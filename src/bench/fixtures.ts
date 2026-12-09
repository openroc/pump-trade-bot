/**
 * Synthetic pump program state for offline benchmarking and tests.
 *
 * These are plain JS objects matching the official SDK's decoded shapes
 * (`Global`, `FeeConfig`, `BondingCurve` from @pump-fun/pump-sdk). They are
 * used to drive the SDK's *real* quote math and instruction builders without
 * needing a live RPC. The values mirror a fresh pump coin: 1B supply, 800M
 * virtual tokens, 30 SOL virtual quote reserves, 1% LP fee.
 */
import { PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import { NATIVE_MINT } from '@solana/spl-token';

export interface SyntheticState {
  global: {
    initialized: boolean;
    authority: PublicKey;
    feeRecipient: PublicKey;
    initialVirtualTokenReserves: BN;
    initialVirtualSolReserves: BN;
    initialRealTokenReserves: BN;
    tokenTotalSupply: BN;
    feeBasisPoints: BN;
    withdrawAuthority: PublicKey;
    enableMigrate: boolean;
    poolMigrationFee: BN;
    creatorFeeBasisPoints: BN;
    feeRecipients: PublicKey[];
    setCreatorAuthority: PublicKey;
    adminSetCreatorAuthority: PublicKey;
    createV2Enabled: boolean;
    whitelistPda: PublicKey;
    reservedFeeRecipient: PublicKey;
    mayhemModeEnabled: boolean;
    reservedFeeRecipients: PublicKey[];
    isCashbackEnabled: boolean;
    buybackFeeRecipients: PublicKey[];
    buybackBasisPoints: BN;
    initialVirtualQuoteReserves: BN;
    whitelistedQuoteMints: PublicKey[];
    creatorFeeConfigurable: boolean;
    maxConfigurableCreatorFeeBps: BN;
    holderRewardClaimAuthority: PublicKey;
    isHolderRewardEnabled: boolean;
    maxCurveDepth: number;
  };
  feeConfig: {
    admin: PublicKey;
    flatFees: { lpFeeBps: BN; protocolFeeBps: BN; creatorFeeBps: BN };
    feeTiers: Array<{
      marketCapLamportsThreshold: BN;
      fees: { lpFeeBps: BN; protocolFeeBps: BN; creatorFeeBps: BN };
    }>;
    stableFeeTiers: Array<{
      marketCapLamportsThreshold: BN;
      fees: { lpFeeBps: BN; protocolFeeBps: BN; creatorFeeBps: BN };
    }>;
    exoticFlatFees: { lpFeeBps: BN; protocolFeeBps: BN; creatorFeeBps: BN };
  };
  bondingCurve: {
    virtualTokenReserves: BN;
    virtualQuoteReserves: BN;
    realTokenReserves: BN;
    realQuoteReserves: BN;
    tokenTotalSupply: BN;
    complete: boolean;
    creator: PublicKey;
    isMayhemMode: boolean;
    isCashbackCoin: boolean;
    quoteMint: PublicKey;
    creatorFeeBps: BN;
    canEditCreatorFee: boolean;
    isHolderReward: boolean;
    creatorFee: BN;
    protocolFees: BN;
    depth: number;
    initialVirtualQuoteReserves: BN;
    postCompleteBaseOut: BN;
    postCompleteQuoteIn: BN;
  };
}

const ZERO = PublicKey.default;

export function syntheticState(creator = new PublicKey(Buffer.alloc(32, 7))): SyntheticState {
  const oneBillion = new BN('1000000000');
  const fees = { lpFeeBps: new BN(100), protocolFeeBps: new BN(0), creatorFeeBps: new BN(0) };
  return {
    global: {
      initialized: true,
      authority: ZERO,
      feeRecipient: new PublicKey(Buffer.alloc(32, 9)),
      initialVirtualTokenReserves: new BN('800000000'),
      initialVirtualSolReserves: new BN('30000000000'),
      initialRealTokenReserves: new BN('0'),
      tokenTotalSupply: oneBillion,
      feeBasisPoints: new BN(100),
      withdrawAuthority: ZERO,
      enableMigrate: true,
      poolMigrationFee: new BN('30000000000'),
      creatorFeeBasisPoints: new BN(0),
      feeRecipients: [],
      setCreatorAuthority: ZERO,
      adminSetCreatorAuthority: ZERO,
      createV2Enabled: true,
      whitelistPda: ZERO,
      reservedFeeRecipient: ZERO,
      mayhemModeEnabled: false,
      reservedFeeRecipients: [],
      isCashbackEnabled: false,
      buybackFeeRecipients: [],
      buybackBasisPoints: new BN(0),
      initialVirtualQuoteReserves: new BN('30000000000'),
      whitelistedQuoteMints: [],
      creatorFeeConfigurable: true,
      maxConfigurableCreatorFeeBps: new BN(1000),
      holderRewardClaimAuthority: ZERO,
      isHolderRewardEnabled: true,
      maxCurveDepth: 0,
    },
    feeConfig: {
      admin: ZERO,
      flatFees: fees,
      feeTiers: [
        {
          marketCapLamportsThreshold: new BN('100000000000000'),
          fees: { lpFeeBps: new BN(100), protocolFeeBps: new BN(0), creatorFeeBps: new BN(0) },
        },
        {
          marketCapLamportsThreshold: new BN('1000000000000000'),
          fees: { lpFeeBps: new BN(50), protocolFeeBps: new BN(0), creatorFeeBps: new BN(0) },
        },
      ],
      stableFeeTiers: [],
      exoticFlatFees: { lpFeeBps: new BN(0), protocolFeeBps: new BN(0), creatorFeeBps: new BN(0) },
    },
    bondingCurve: {
      virtualTokenReserves: new BN('800000000'),
      virtualQuoteReserves: new BN('30000000000'),
      realTokenReserves: new BN('200000000'),
      realQuoteReserves: new BN('10000000000'),
      tokenTotalSupply: oneBillion,
      complete: false,
      creator,
      isMayhemMode: false,
      isCashbackCoin: false,
      quoteMint: PublicKey.default,
      creatorFeeBps: new BN(0),
      canEditCreatorFee: false,
      isHolderReward: false,
      creatorFee: new BN(0),
      protocolFees: new BN(0),
      depth: 0,
      initialVirtualQuoteReserves: new BN('30000000000'),
      postCompleteBaseOut: new BN(0),
      postCompleteQuoteIn: new BN(0),
    },
  };
}

export const WSOL = NATIVE_MINT;

/**
 * Synthetic PumpSwap (AMM) state: a canonical pool with 1M base tokens and
 * 100 SOL of quote liquidity. Shapes mirror the official pump-swap-sdk types
 * (`GlobalConfig`, `FeeConfig`, `Pool`, `RawMint`).
 */
export interface SyntheticAmmState {
  globalConfig: {
    admin: PublicKey;
    lpFeeBasisPoints: BN;
    protocolFeeBasisPoints: BN;
    disableFlags: number;
    protocolFeeRecipients: PublicKey[];
    coinCreatorFeeBasisPoints: BN;
    adminSetCoinCreatorAuthority: PublicKey;
    whitelistPda: PublicKey;
    reservedFeeRecipient: PublicKey;
    mayhemModeEnabled: boolean;
    reservedFeeRecipients: PublicKey[];
    isCashbackEnabled: boolean;
    buybackFeeRecipients: PublicKey[];
    buybackBasisPoints: BN;
    boostAuthority: PublicKey;
    boostEnabled: boolean;
    creatorFeeConfigurable: boolean;
    maxConfigurableCreatorFeeBps: BN;
  };
  feeConfig: {
    admin: PublicKey;
    flatFees: { lpFeeBps: BN; protocolFeeBps: BN; creatorFeeBps: BN };
    feeTiers: Array<{
      marketCapLamportsThreshold: BN;
      fees: { lpFeeBps: BN; protocolFeeBps: BN; creatorFeeBps: BN };
    }>;
    stableFeeTiers: Array<{
      marketCapLamportsThreshold: BN;
      fees: { lpFeeBps: BN; protocolFeeBps: BN; creatorFeeBps: BN };
    }>;
    exoticFlatFees: { lpFeeBps: BN; protocolFeeBps: BN; creatorFeeBps: BN };
  };
  pool: {
    poolBump: number;
    index: number;
    creator: PublicKey;
    baseMint: PublicKey;
    quoteMint: PublicKey;
    lpMint: PublicKey;
    poolBaseTokenAccount: PublicKey;
    poolQuoteTokenAccount: PublicKey;
    lpSupply: BN;
    coinCreator: PublicKey;
    isMayhemMode: boolean;
    isCashbackCoin: boolean;
    virtualQuoteReserves: BN;
    creatorFeeBps: BN;
    canEditCreatorFee: boolean;
    isHolderReward: boolean;
    protocolFees: BN;
    creatorFees: BN;
  };
  baseMintAccount: {
    mintAuthorityOption: number;
    mintAuthority: PublicKey;
    supply: bigint;
    decimals: number;
    isInitialized: boolean;
    freezeAuthorityOption: number;
    freezeAuthority: PublicKey;
  };
  poolBaseAmount: BN;
  poolQuoteAmount: BN;
}

export function syntheticAmmState(
  baseMint = new PublicKey(Buffer.alloc(32, 11)),
  creator = new PublicKey(Buffer.alloc(32, 7)),
): SyntheticAmmState {
  const fees = { lpFeeBps: new BN(100), protocolFeeBps: new BN(0), creatorFeeBps: new BN(0) };
  return {
    globalConfig: {
      admin: ZERO,
      lpFeeBasisPoints: new BN(100),
      protocolFeeBasisPoints: new BN(0),
      disableFlags: 0,
      protocolFeeRecipients: [],
      coinCreatorFeeBasisPoints: new BN(0),
      adminSetCoinCreatorAuthority: ZERO,
      whitelistPda: ZERO,
      reservedFeeRecipient: ZERO,
      mayhemModeEnabled: false,
      reservedFeeRecipients: [],
      isCashbackEnabled: false,
      buybackFeeRecipients: [],
      buybackBasisPoints: new BN(0),
      boostAuthority: ZERO,
      boostEnabled: false,
      creatorFeeConfigurable: true,
      maxConfigurableCreatorFeeBps: new BN(1000),
    },
    feeConfig: {
      admin: ZERO,
      flatFees: fees,
      feeTiers: [
        {
          marketCapLamportsThreshold: new BN('100000000000000'),
          fees: { lpFeeBps: new BN(100), protocolFeeBps: new BN(0), creatorFeeBps: new BN(0) },
        },
      ],
      stableFeeTiers: [],
      exoticFlatFees: { lpFeeBps: new BN(0), protocolFeeBps: new BN(0), creatorFeeBps: new BN(0) },
    },
    pool: {
      poolBump: 255,
      index: 0,
      creator,
      baseMint,
      quoteMint: NATIVE_MINT,
      lpMint: new PublicKey(Buffer.alloc(32, 12)),
      poolBaseTokenAccount: new PublicKey(Buffer.alloc(32, 13)),
      poolQuoteTokenAccount: new PublicKey(Buffer.alloc(32, 14)),
      lpSupply: new BN('1000000000000'),
      coinCreator: creator,
      isMayhemMode: false,
      isCashbackCoin: false,
      virtualQuoteReserves: new BN('30000000000'),
      creatorFeeBps: new BN(0),
      canEditCreatorFee: false,
      isHolderReward: false,
      protocolFees: new BN(0),
      creatorFees: new BN(0),
    },
    baseMintAccount: {
      mintAuthorityOption: 0,
      mintAuthority: ZERO,
      supply: 1_000_000_000_000n,
      decimals: 6,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: ZERO,
    },
    poolBaseAmount: new BN('1000000000000'),
    poolQuoteAmount: new BN('100000000000'),
  };
}
