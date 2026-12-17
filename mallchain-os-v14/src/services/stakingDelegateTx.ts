/**
 * Client-side signing + broadcast for real Cosmos SDK x/staking MsgDelegate
 * / MsgUndelegate — separate from stakingTx.ts, which is this platform's
 * unrelated custom MLCNS reward-pool staking (x/mlcoin). Real delegation is
 * what actually gives an address weight in x/gov proposal tallies.
 */
import { DirectSecp256k1HdWallet, encodePubkey, makeAuthInfoBytes, makeSignDoc, Registry } from '@cosmjs/proto-signing';
import { calculateFee, GasPrice, defaultRegistryTypes } from '@cosmjs/stargate';
import { toBase64, fromBase64 } from '@cosmjs/encoding';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { SignMode } from 'cosmjs-types/cosmos/tx/signing/v1beta1/signing';
import { MsgBeginRedelegate, MsgDelegate, MsgUndelegate } from 'cosmjs-types/cosmos/staking/v1beta1/tx';
import { api } from './api';
import { chain } from './config';
import { estimateGas } from './gasEstimation';
import { broadcastWithRetry } from './broadcastWithRetry';
import { waitForConfirmation } from './txConfirmation';

const PLACEHOLDER_GAS_LIMIT = 0;

export class DelegateTxError extends Error {}

async function fetchAccountInfo(address: string): Promise<{ accountNumber: number; sequence: number }> {
  const res = await api.get<{ success: boolean; accountNumber: number; sequence: number; notFound?: boolean }>(
    `/api/send/account/${address}`
  );
  if (!res.ok || !res.data) throw new DelegateTxError(res.error || 'Failed to fetch account info from the chain');
  if (res.data.notFound) throw new DelegateTxError('This account has no on-chain history yet.');
  return { accountNumber: res.data.accountNumber, sequence: res.data.sequence };
}

async function signAndBroadcast(opts: {
  mnemonic: string;
  fromAddress: string;
  typeUrl: string;
  value: unknown;
}): Promise<{ txHash: string }> {
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(opts.mnemonic, { prefix: chain.addressPrefix });
  const [account] = await wallet.getAccounts();
  if (account.address !== opts.fromAddress) {
    throw new DelegateTxError("The stored recovery phrase does not match this wallet's address.");
  }

  const { accountNumber, sequence } = await fetchAccountInfo(opts.fromAddress);

  const registry = new Registry(defaultRegistryTypes);
  const bodyBytes = registry.encodeTxBody({
    messages: [{ typeUrl: opts.typeUrl, value: opts.value }],
    memo: '',
  });

  const pubkey = encodePubkey({ type: 'tendermint/PubKeySecp256k1', value: toBase64(account.pubkey) });

  // Build unsigned tx with placeholder fee for simulation
  const placeholderFee = calculateFee(PLACEHOLDER_GAS_LIMIT, GasPrice.fromString(chain.gasPrice));
  const placeholderAuthInfoBytes = makeAuthInfoBytes(
    [{ pubkey, sequence: BigInt(sequence) }],
    placeholderFee.amount,
    Number(placeholderFee.gas),
    undefined,
    undefined,
    SignMode.SIGN_MODE_DIRECT
  );

  const placeholderTxRaw = TxRaw.encode({
    bodyBytes,
    authInfoBytes: placeholderAuthInfoBytes,
    signatures: [new Uint8Array()],
  }).finish();

  // Estimate gas via backend simulation
  const gasLimit = await estimateGas(toBase64(placeholderTxRaw));

  // Rebuild with estimated gas
  const fee = calculateFee(gasLimit, GasPrice.fromString(chain.gasPrice));
  const authInfoBytes = makeAuthInfoBytes(
    [{ pubkey, sequence: BigInt(sequence) }],
    fee.amount,
    Number(fee.gas),
    undefined,
    undefined,
    SignMode.SIGN_MODE_DIRECT
  );

  const signDoc = makeSignDoc(bodyBytes, authInfoBytes, chain.chainId, accountNumber);
  const { signed, signature } = await wallet.signDirect(opts.fromAddress, signDoc);

  const txRawBytes = TxRaw.encode({
    bodyBytes: signed.bodyBytes,
    authInfoBytes: signed.authInfoBytes,
    signatures: [fromBase64(signature.signature)],
  }).finish();

  const txBytes = toBase64(txRawBytes);

  let data;
  try {
    data = await broadcastWithRetry('/api/staking/broadcast', { txBytes });
  } catch (err) {
    throw new DelegateTxError(err instanceof Error ? err.message : 'Transaction failed during broadcast');
  }
  await waitForConfirmation(data.txHash);
  return { txHash: data.txHash };
}

/** Signs and broadcasts a real MsgDelegate — bonds `amount` (base denom units) to a validator. */
export async function delegate(opts: {
  mnemonic: string;
  fromAddress: string;
  validatorAddress: string;
  amount: string;
  denom: string;
}): Promise<{ txHash: string }> {
  return signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.fromAddress,
    typeUrl: '/cosmos.staking.v1beta1.MsgDelegate',
    value: MsgDelegate.fromPartial({
      delegatorAddress: opts.fromAddress,
      validatorAddress: opts.validatorAddress,
      amount: { denom: opts.denom, amount: opts.amount },
    }),
  });
}

/** Signs and broadcasts a real MsgUndelegate — begins unbonding `amount` from a validator. */
export async function undelegate(opts: {
  mnemonic: string;
  fromAddress: string;
  validatorAddress: string;
  amount: string;
  denom: string;
}): Promise<{ txHash: string }> {
  return signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.fromAddress,
    typeUrl: '/cosmos.staking.v1beta1.MsgUndelegate',
    value: MsgUndelegate.fromPartial({
      delegatorAddress: opts.fromAddress,
      validatorAddress: opts.validatorAddress,
      amount: { denom: opts.denom, amount: opts.amount },
    }),
  });
}

/** Signs and broadcasts a real MsgBeginRedelegate — moves `amount` from one validator to another. */
export async function redelegate(opts: {
  mnemonic: string;
  fromAddress: string;
  validatorSrcAddress: string;
  validatorDstAddress: string;
  amount: string;
  denom: string;
}): Promise<{ txHash: string }> {
  if (opts.validatorSrcAddress === opts.validatorDstAddress) {
    throw new DelegateTxError('The source and destination validators are the same.');
  }
  return signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.fromAddress,
    typeUrl: '/cosmos.staking.v1beta1.MsgBeginRedelegate',
    value: MsgBeginRedelegate.fromPartial({
      delegatorAddress: opts.fromAddress,
      validatorSrcAddress: opts.validatorSrcAddress,
      validatorDstAddress: opts.validatorDstAddress,
      amount: { denom: opts.denom, amount: opts.amount },
    }),
  });
}
