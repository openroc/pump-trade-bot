/**
 * EVM chain registry.
 *
 * Addresses below are the widely published canonical deployments for each
 * chain. They are configuration, not constants of the protocol: verify them
 * against the chain's own docs before running with real funds, and override
 * them in `pumpbot.config.json` if your deployment differs.
 *
 * Pump.fun's own EVM deployment (BNB Chain) uses a Uniswap-V3-style CLMM.
 * Its router address is intentionally left empty here because it cannot be
 * verified offline — set `chains.evm.bsc.routers[].address` to the router
 * published by pump.fun for your region, or add a second router entry.
 */
import type { EvmChainConfig } from '../../config.js';

export const EVM_CHAIN_KEYS = ['bsc', 'base', 'ethereum', 'arbitrum', 'polygon', 'avalanche'] as const;

export const EVM_CHAINS: Record<string, EvmChainConfig> = {
  bsc: {
    chainId: 56,
    rpcUrls: ['https://bsc-dataseed.bnbchain.org'],
    nativeSymbol: 'BNB',
    nativeDecimals: 18,
    wrappedNative: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
    routers: [
      // PancakeSwap V3 (Uniswap V3 ABI family).
      { kind: 'uniswap-v3', address: '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4', feeTiers: [100, 500, 2500] },
      // PancakeSwap V2.
      { kind: 'uniswap-v2', address: '0x10ED43C718714eb63d5aA57B78B54704E256024E' },
    ],
  },
  base: {
    chainId: 8453,
    rpcUrls: ['https://mainnet.base.org'],
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    wrappedNative: '0x4200000000000000000000000000000000000006',
    routers: [
      { kind: 'uniswap-v3', address: '0x2626664c2603336E57B271c5C0b26F421741e481', feeTiers: [100, 500, 3000] },
    ],
  },
  ethereum: {
    chainId: 1,
    rpcUrls: ['https://ethereum-rpc.publicnode.com'],
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    wrappedNative: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    routers: [
      { kind: 'uniswap-v3', address: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', feeTiers: [100, 500, 3000] },
      { kind: 'uniswap-v2', address: '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D' },
    ],
  },
  arbitrum: {
    chainId: 42161,
    rpcUrls: ['https://arb1.arbitrum.io/rpc'],
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    wrappedNative: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    routers: [
      { kind: 'uniswap-v3', address: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', feeTiers: [100, 500, 3000] },
      { kind: 'uniswap-v2', address: '0x1b81D678ffB9C0263b24A97847620c99D213eb14' },
    ],
  },
  polygon: {
    chainId: 137,
    rpcUrls: ['https://polygon-rpc.com'],
    nativeSymbol: 'POL',
    nativeDecimals: 18,
    wrappedNative: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619',
    routers: [
      { kind: 'uniswap-v3', address: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', feeTiers: [100, 500, 3000] },
      { kind: 'uniswap-v2', address: '0x1b81D678ffB9C0263b24A97847620c99D213eb14' },
    ],
  },
  avalanche: {
    chainId: 43114,
    rpcUrls: ['https://api.avax.network/ext/bc/C/rpc'],
    nativeSymbol: 'AVAX',
    nativeDecimals: 18,
    wrappedNative: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7',
    routers: [
      // Trader Joe V2.1 (Uniswap V3 ABI family) and Pangolin V2.
      { kind: 'uniswap-v3', address: '0x60aE616a2155Ee3d9A68541Ba4544862310933d4', feeTiers: [100, 500, 3000] },
      { kind: 'uniswap-v2', address: '0xE54Ca86531e17Ef3616d22Ca28b0D458b6C89106' },
    ],
  },
};

export function evmChainConfig(key: string): EvmChainConfig {
  const c = EVM_CHAINS[key];
  if (!c) throw new Error(`unknown EVM chain "${key}". Known: ${Object.keys(EVM_CHAINS).join(', ')}`);
  return c;
}
