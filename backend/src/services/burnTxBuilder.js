/* eslint-env node */
/* global require, module, process, Uint8Array */
const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
const { SigningStargateClient, GasPrice, calculateFee } = require('@cosmjs/stargate');
const { TxRaw } = require('cosmjs-types/cosmos/tx/v1beta1/tx');
const { Console } = require('console');
const { stdout, stderr } = require('process');
const console = new Console(stdout, stderr);
const { config } = require('../config');
const { toBaseUnits, MLCNS_DECIMALS } = require('./mallcoinService');
const { MSG_BURN_MALLCOIN, createMlcoinRegistry } = require('./mlcoinProto');

const CHAIN_RPC = config.chain.rpc;

async function getAddressFromMnemonic(mnemonic) {
  try {
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, {
      prefix: config.chain.prefix,
    });
    const accounts = await wallet.getAccounts();
    return accounts[0]?.address;
  } catch (err) {
    console.error('[BurnTx] Failed to derive address (invalid mnemonic)');
    throw err;
  }
}

/**
 * Broadcast a signed tx through the REST route and wait for its executed
 * result, exactly as mallcoinTxBuilder/badgeTxBuilder/eduTxBuilder do.
 *
 * This replaces `client.signAndBroadcast`, and the reason is not stylistic:
 * cosmjs's signAndBroadcast broadcasts via CometBFT RPC and then polls the
 * SDK's GetTx route (`/cosmos/tx/v1beta1/txs/{hash}`) to decide success. On
 * this chain GetTx panics with a nil-pointer error for the custom x/mlcoin
 * message types — which is why every other tx builder here signs and then
 * broadcasts by hand (see the note in mallcoinTxBuilder.pollTxConfirmation).
 * Had the burn kept using signAndBroadcast, a burn that EXECUTED on-chain
 * could still have thrown here, and the settlement would then have written
 * "BURN DID NOT EXECUTE … coins still held" for coins that were really
 * destroyed. That is the same ledger lie as the original silent failure, only
 * mirrored: the books would overstate the treasury instead of understating it.
 *
 * @returns {Promise<{txHash: string, height: number, gasUsed: number, gasWanted: number, events: Array}>}
 * @throws when CheckTx or DeliverTx reports a non-zero code.
 */
async function broadcastSignedTx(txRaw) {
  const CHAIN_REST = config.chain.rest.replace(/\/$/, '');
  const txBytes = TxRaw.encode(txRaw).finish();
  const response = await fetch(`${CHAIN_REST}/cosmos/tx/v1beta1/txs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tx_bytes: Buffer.from(txBytes).toString('base64'),
      mode: 'BROADCAST_MODE_SYNC',
    }),
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.message || data?.error || 'Burn broadcast failed');
  }

  const sync = data.tx_response || {};
  if (sync.code && Number(sync.code) !== 0) {
    const err = new Error(`Burn rejected before inclusion: code ${sync.code} - ${sync.raw_log || ''}`);
    err.code = sync.code;
    err.rawLog = sync.raw_log;
    throw err;
  }

  // BROADCAST_MODE_SYNC only means CheckTx passed; the balance and
  // emission-state checks run at DeliverTx, so the tx is not confirmed until
  // CometBFT reports it in a block. Poll the RPC directly because GetTx on
  // this node cannot decode these messages.
  const confirmed = await pollTxConfirmation(sync.txhash);
  if (confirmed.code && Number(confirmed.code) !== 0) {
    const err = new Error(`Burn failed: code ${confirmed.code} - ${confirmed.log || ''}`);
    err.code = confirmed.code;
    err.rawLog = confirmed.log;
    throw err;
  }

  return {
    txHash: sync.txhash,
    height: Number(confirmed.height || 0),
    gasUsed: Number(confirmed.gas_used || 0),
    // The executed result is the authority: the CheckTx response that REST
    // returns for BROADCAST_MODE_SYNC carries gas_wanted as the string "0",
    // which is truthy, so reading it first reported every burn as wanting no
    // gas at all.
    gasWanted: Number(confirmed.gas_wanted || sync.gas_wanted || 0),
    events: confirmed.events || [],
  };
}

/**
 * Poll CometBFT's `/tx?hash=` until the burn is in a block, returning its
 * executed (DeliverTx) result. Same route and rationale as
 * mallcoinTxBuilder.pollTxConfirmation.
 */
async function pollTxConfirmation(txHash, { timeoutMs = 30000, intervalMs = 1000 } = {}) {
  const rpc = CHAIN_RPC.replace(/\/$/, '');
  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${rpc}/tx?hash=0x${txHash}`);
      const data = await response.json();
      if (data.result?.tx_result) {
        return { height: Number(data.result.height || 0), ...data.result.tx_result };
      }
      lastError = data.error?.data || data.error?.message;
    } catch (e) {
      lastError = e.message;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(
    `Timed out waiting for burn tx ${txHash} to be confirmed on-chain` +
      (lastError ? `: ${lastError}` : '')
  );
}

/**
 * Burn the burn share of a sale on-chain with MsgBurnMallcoin.
 *
 * Three things this function used to get wrong, all of which made the
 * cash-out burn a silent no-op:
 *
 *  1. It signed `/marketplace.mlcoin.v1.MsgBurn`, a message type the chain has
 *     never defined (proto/marketplace/mlcoin/v1/tx.proto had no burn RPC at
 *     all), so every attempt was rejected at decode time. The x/mlcoin module
 *     now implements MsgBurnMallcoin, which burns from the SIGNER's own
 *     ledger balance — the treasury/operator wallet that just received the
 *     holder's MLCNS by MsgTransferMallcoin in the same settlement.
 *  2. It put a whole-coin display figure (e.g. 500) into the message, while
 *     WalletBalance is denominated in base units (10^MLCNS_DECIMALS per coin).
 *     A 500-MLCNS burn would have destroyed 0.0005 MLCNS. `burnAmountMlcns` is
 *     still display units; the conversion happens here, at the one place that
 *     knows the chain's scale.
 *  3. The fee was built from `Number(config.chain.gasPrice)`, i.e.
 *     Number('0.01stake') = NaN, in the burn coin's own denom — so even a
 *     valid message would have carried an unpayable fee. It also treated a
 *     broadcast as success without waiting for DeliverTx, where the balance
 *     check actually runs.
 *
 * @param {object} opts
 * @param {string} opts.mnemonic          signer (operator/treasury) mnemonic
 * @param {number} opts.burnAmountMlcns   amount in MLCNS display units
 * @param {string} [opts.memo]            recorded as the on-chain tx description
 * @returns {Promise<{success: boolean, txHash: string, height: number, gasUsed: number,
 *                    gasWanted: number, amountMlcns: number, amountBaseUnits: number,
 *                    burnedTotal: number|null}>}
 * @throws when the mnemonic is missing, the amount is not positive, or the
 *         chain rejects the burn — callers must NOT treat a throw as
 *         "burn skipped, carry on describing it as burned".
 */
async function burnCoinsOnChain({ mnemonic, burnAmountMlcns, memo = '' }) {
  if (!mnemonic) {
    throw new Error('Mnemonic required for burn transaction');
  }

  const displayAmount = Number(burnAmountMlcns);
  if (!Number.isFinite(displayAmount) || displayAmount <= 0) {
    throw new Error('Burn amount must be positive');
  }

  const amountBaseUnits = toBaseUnits(displayAmount);
  if (!Number.isFinite(amountBaseUnits) || amountBaseUnits <= 0) {
    throw new Error(`Burn amount rounds to zero base units (${displayAmount} MLCNS)`);
  }

  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, {
    prefix: config.chain.prefix,
  });
  const accounts = await wallet.getAccounts();
  const signerAddress = accounts[0].address;

  const client = await SigningStargateClient.connectWithSigner(CHAIN_RPC, wallet, {
    registry: createMlcoinRegistry(),
    gasPrice: GasPrice.fromString(config.chain.gasPrice),
  });

  const burnMsg = {
    typeUrl: MSG_BURN_MALLCOIN,
    value: {
      creator: signerAddress,
      amount: amountBaseUnits,
      memo: memo || 'mallcoin burn',
    },
  };

  console.log(
    `[BurnTx] Burning ${displayAmount} MLCNS (${amountBaseUnits} base units, ` +
      `10^${MLCNS_DECIMALS} scale) from ${signerAddress}`
  );

  // Simulate to estimate gas, then add 30% margin; fall back to a fixed
  // limit if simulation is unavailable so a flaky node can't make the burn
  // silently impossible. 1.3x and the cap mirror mallcoinTxBuilder, where an
  // earlier 1.15x margin actually cost a real transfer an out-of-gas failure.
  const gasPrice = GasPrice.fromString(config.chain.gasPrice);
  let gasEstimate;
  try {
    const simulated = await client.simulate(signerAddress, [burnMsg], burnMsg.value.memo);
    gasEstimate = Math.ceil(simulated * 1.3);
  } catch (simErr) {
    console.warn(
      '[BurnTx] Gas simulation unavailable, using fixed limit:',
      simErr?.message || simErr
    );
    gasEstimate = 200000;
  }
  const fee = calculateFee(gasEstimate, gasPrice);

  const signed = await client.sign(signerAddress, [burnMsg], fee, memo || 'mallcoin burn transaction');
  const result = await broadcastSignedTx(signed);

  // The handler returns the module's cumulative burned_total, and emits it as
  // an event attribute. Reading it from the confirmed transaction (rather than
  // re-querying later) means the treasury ledger and the chain agree on one
  // number, taken from the same block.
  let burnedTotal = null;
  const attr = (result.events || [])
    .flatMap((e) => e.attributes || [])
    .find((a) => a && a.key === 'burned_total');
  if (attr) burnedTotal = Number(attr.value);
  if (burnedTotal === null) {
    console.warn(
      '[BurnTx] Burn confirmed but the tx carried no burned_total attribute — ' +
        'the treasury ledger will record the burn without a post-burn total.'
    );
  }

  console.log(`[BurnTx] Burn successful: ${result.txHash}`);

  return {
    success: true,
    txHash: result.txHash,
    height: result.height,
    gasUsed: result.gasUsed,
    gasWanted: result.gasWanted,
    amountMlcns: displayAmount,
    amountBaseUnits,
    burnedTotal,
  };
}

module.exports = {
  burnCoinsOnChain,
  getAddressFromMnemonic,
  broadcastSignedTx,
  pollTxConfirmation,
};
