// The wallet's flows. Each one takes a set of viem clients, so the same code
// runs over the mixnet (the app) or directly (the report's baseline only).
import { createPublicClient, http, erc20Abi, formatUnits, formatEther, formatGwei, parseEther } from 'viem';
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

// Flow 5: a price quote from PancakeSwap, the largest DEX on BNB Chain. A quote says
// what you are about to trade, so it is the request a wallet most wants to hide.
const PANCAKE_V2_ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
export const routerAbi = [{ type: 'function', name: 'getAmountsOut', stateMutability: 'view',
  inputs: [{ name: 'amountIn', type: 'uint256' }, { name: 'path', type: 'address[]' }], outputs: [{ name: 'amounts', type: 'uint256[]' }] }];
export async function swapQuote(c) {
  const [WBNB, USDT, CAKE] = [BEP20[2], BEP20[0], BEP20[3]];
  const res = await c.bsc.multicall({ allowFailure: false, contracts: [
    { address: PANCAKE_V2_ROUTER, abi: routerAbi, functionName: 'getAmountsOut', args: [parseEther('1'), [WBNB, USDT]] },
    { address: PANCAKE_V2_ROUTER, abi: routerAbi, functionName: 'getAmountsOut', args: [parseEther('1'), [WBNB, CAKE]] },
  ] });
  return { dex: 'PancakeSwap V2', oneBnbInUsdt: formatUnits(res[0][1], 18), oneBnbInCake: formatUnits(res[1][1], 18) };
}

// Flow 6: relay a signed transaction on BSC testnet. The key is made in memory for
// this one call and never stored. It holds no funds, so the node is expected to
// reject the transaction; the point is that the signed payload leaves through the mixnet.
export async function relaySignedTx(c) {
  // With NYMWATCH_TESTNET_KEY set to a funded BSC testnet key, this sends a real
  // 0-value transfer to itself and waits until it is mined. The key is read from the
  // environment, used to sign locally, and never sent anywhere.
  const funded = process.env.NYMWATCH_TESTNET_KEY;
  let account;
  // A malformed key must not end up in an error message or a report.
  try { account = privateKeyToAccount(funded ? (funded.startsWith('0x') ? funded : `0x${funded}`) : generatePrivateKey()); }
  catch { throw new Error('NYMWATCH_TESTNET_KEY is not a valid private key (the value is not shown)'); }
  const gasPrice = await c.bscTestnet.getGasPrice();
  const nonce = funded ? await c.bscTestnet.getTransactionCount({ address: account.address, blockTag: 'pending' }) : 0;
  const serialized = await account.signTransaction({
    chainId: 97, nonce, to: funded ? account.address : '0x000000000000000000000000000000000000dEaD', value: funded ? 0n : 1n, gas: 21000n, gasPrice, type: 'legacy',
  });
  try {
    const hash = await c.bscTestnet.sendRawTransaction({ serializedTransaction: serialized });
    if (!funded) return { accepted: true, hash };
    const receipt = await c.bscTestnet.waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: 4_000 });
    return { accepted: true, mined: receipt.status === 'success', hash, block: Number(receipt.blockNumber), explorer: `https://testnet.bscscan.com/tx/${hash}` };
  } catch (e) {
    // Only an answer from the node counts as "delivered and rejected". A failure to
    // reach the node (tunnel, timeout, HTTP) is a failure of the flow and is thrown.
    const rpcError = e?.walk?.((x) => x?.name === 'RpcRequestError' || typeof x?.code === 'number');
    if (!rpcError || String(e?.message ?? '').includes('nymwatch')) throw e;
    return { accepted: false, nodeAnswer: String(rpcError.details ?? rpcError.shortMessage ?? rpcError.message).slice(0, 120) };
  }
}

export const FLOWS = [
  { id: 'portfolio', title: 'Portfolio: BNB + BEP-20 balances (Multicall3)', network: 'bsc', run: (c, a) => portfolio(c, a) },
  { id: 'network', title: 'Chain head and gas price', network: 'bsc', run: (c) => networkStatus(c) },
  { id: 'account', title: 'Account facts: nonce and code', network: 'bsc', run: (c, a) => accountFacts(c, a) },
  { id: 'opbnb', title: 'opBNB balance and head', network: 'opbnb', run: (c, a) => opbnbBalance(c, a) },
  { id: 'quote', title: 'PancakeSwap quote: 1 BNB in USDT and CAKE', network: 'bsc', run: (c) => swapQuote(c) },
  { id: 'relay', title: 'Relay a signed transaction (BSC testnet)', network: 'bscTestnet', run: (c) => relaySignedTx(c) },
];
