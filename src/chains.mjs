// The BNB Chain networks the wallet reads. Public endpoints from the BNB Chain docs.
import { bsc, bscTestnet, opBNB } from 'viem/chains';

export const NETWORKS = {
  bsc: { chain: bsc, rpc: 'https://bsc-dataseed.bnbchain.org', label: 'BNB Smart Chain mainnet (56)' },
  bscTestnet: { chain: bscTestnet, rpc: 'https://bsc-testnet-dataseed.bnbchain.org', label: 'BNB Smart Chain testnet (97)' },
  opbnb: { chain: opBNB, rpc: 'https://opbnb-mainnet-rpc.bnbchain.org', label: 'opBNB mainnet (204)' },
};

// BEP-20 tokens shown in the portfolio. Symbols and decimals are read on-chain.
export const BEP20 = [
  '0x55d398326f99059fF775485246999027B3197955',
  '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
  '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',
];
