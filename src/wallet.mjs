// The wallet's flows. Each one takes a set of viem clients, so the same code
// runs over the mixnet (the app) or directly (the report's baseline only).
import { createPublicClient, http, erc20Abi, formatUnits, formatEther, formatGwei } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { NETWORKS, BEP20 } from './chains.mjs';

export function makeClients(fetchFn) {
  const out = {};
  for (const [key, n] of Object.entries(NETWORKS)) {
    out[key] = createPublicClient({
      chain: n.chain,
      transport: http(n.rpc, { fetchFn, timeout: 90_000, retryCount: 0, batch: { wait: 0 } }),
    });
  }
  return out;
}

// Flow 1: BNB balance and BEP-20 balances, one Multicall3 call for all tokens.
export async function portfolio(c, address) {
  const calls = BEP20.flatMap((token) => [
    { address: token, abi: erc20Abi, functionName: 'symbol' },
    { address: token, abi: erc20Abi, functionName: 'decimals' },
    { address: token, abi: erc20Abi, functionName: 'balanceOf', args: [address] },
  ]);
  const [bnb, res] = await Promise.all([
    c.bsc.getBalance({ address }),
    c.bsc.multicall({ contracts: calls, allowFailure: false }),
  ]);
  const tokens = BEP20.map((token, i) => ({
    token,
    symbol: res[i * 3],
    balance: formatUnits(res[i * 3 + 2], res[i * 3 + 1]),
  }));
  return { bnb: formatEther(bnb), tokens };
}

// Flow 2: chain head and gas price.
export async function networkStatus(c) {
  const [block, gas] = await Promise.all([c.bsc.getBlock(), c.bsc.getGasPrice()]);
  return { block: Number(block.number), timestamp: Number(block.timestamp), gasPriceGwei: formatGwei(gas) };
}

// Flow 3: account facts - how many transactions it has sent, and whether it is a contract.
export async function accountFacts(c, address) {
  const [nonce, code] = await Promise.all([
    c.bsc.getTransactionCount({ address }),
    c.bsc.getCode({ address }),
  ]);
  return { transactionsSent: nonce, isContract: Boolean(code && code !== '0x') };
}

// Flow 4: the same address on opBNB, the BNB Chain layer 2.
export async function opbnbBalance(c, address) {
  const [bal, block] = await Promise.all([c.opbnb.getBalance({ address }), c.opbnb.getBlockNumber()]);
  return { bnb: formatEther(bal), block: Number(block) };
}

// Flow 5: relay a signed transaction on BSC testnet. The key is made in memory for
// this one call and never stored. It holds no funds, so the node is expected to
// reject the transaction; the point is that the signed payload leaves through the mixnet.
export async function relaySignedTx(c) {
  const account = privateKeyToAccount(generatePrivateKey());
  const gasPrice = await c.bscTestnet.getGasPrice();
  const serialized = await account.signTransaction({
    chainId: 97, nonce: 0, to: '0x000000000000000000000000000000000000dEaD', value: 1n, gas: 21000n, gasPrice, type: 'legacy',
  });
  try {
    const hash = await c.bscTestnet.sendRawTransaction({ serializedTransaction: serialized });
    return { accepted: true, hash };
  } catch (e) {
    return { accepted: false, nodeAnswer: String(e?.details ?? e?.shortMessage ?? e?.message ?? e).slice(0, 120) };
  }
}

export const FLOWS = [
  { id: 'portfolio', title: 'Portfolio: BNB + BEP-20 balances (Multicall3)', network: 'bsc', run: (c, a) => portfolio(c, a) },
  { id: 'network', title: 'Chain head and gas price', network: 'bsc', run: (c) => networkStatus(c) },
  { id: 'account', title: 'Account facts: nonce and code', network: 'bsc', run: (c, a) => accountFacts(c, a) },
  { id: 'opbnb', title: 'opBNB balance and head', network: 'opbnb', run: (c, a) => opbnbBalance(c, a) },
  { id: 'relay', title: 'Relay a signed transaction (BSC testnet)', network: 'bscTestnet', run: (c) => relaySignedTx(c) },
];
