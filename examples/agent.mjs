// An ordinary BNB Chain agent. Nothing in this file knows about Nym: it is plain
// viem with its http transport (with a longer timeout than viem's 10 s default,
// because the first request through a mixnet takes about that long). Run it both ways:
//
//   node examples/agent.mjs                              (direct: the RPC sees your IP)
//   node --import ./src/register.mjs examples/agent.mjs  (mixnet: it sees a mixnet exit)
//
// It prices 1 BNB on PancakeSwap, reads a balance, and then makes the kind of
// mistake real code makes: a second library call that does not use fetch.
import https from 'node:https';
import { createPublicClient, http, formatUnits, formatEther, parseEther } from 'viem';
import { bsc } from 'viem/chains';

const client = createPublicClient({ chain: bsc, transport: http('https://bsc-dataseed.bnbchain.org', { retryCount: 0, timeout: 90_000 }) });
const ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E'; // PancakeSwap V2 router
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const abi = [{ type: 'function', name: 'getAmountsOut', stateMutability: 'view', inputs: [{ name: 'amountIn', type: 'uint256' }, { name: 'path', type: 'address[]' }], outputs: [{ name: 'amounts', type: 'uint256[]' }] }];

const who = (await (await fetch('https://api.ipify.org?format=json')).json()).ip;
console.log(`the outside world sees this agent as: ${process.env.NYMWATCH_ACTIVE === '1' || process.env.NYMWATCH_SHOW_IP === '1' ? who : '(your own IP; set NYMWATCH_SHOW_IP=1 to print it)'}`);

const [, usdt] = await client.readContract({ address: ROUTER, abi, functionName: 'getAmountsOut', args: [parseEther('1'), [WBNB, USDT]] });
console.log(`PancakeSwap: 1 BNB = ${Number(formatUnits(usdt, 18)).toFixed(2)} USDT`);
const bal = await client.getBalance({ address: '0x8894E0a0c962CB723c1976a4421c95949bE2D4E3' });
console.log(`balance: ${Number(formatEther(bal)).toFixed(4)} BNB`);

// The mistake: a helper that talks to the network with node:https instead of fetch.
await new Promise((resolve) => {
  https.get('https://api.ipify.org', (res) => { res.resume(); console.log('side channel: reached the internet directly'); resolve(); })
    .on('error', (e) => { console.log(`side channel: ${e.code === 'ENYMWATCH_CLEARNET_BLOCKED' ? 'refused by nymwatch' : e.message}`); resolve(); });
});
