/**
 * Client-side signing + broadcast for real MALL (MLCNS) transfers.
 *
 * The chain's RPC (26657) is intentionally bound to localhost only (see
 * blockchain_working/config/config.toml), so the browser can never reach it
 * directly — SigningStargateClient.connectWithSigner() is not an option here.
 * Instead we build and sign the transaction fully offline (DirectSecp256k1HdWallet
 * never needs a network connection to sign) using account_number/sequence fetched
 * from the backend's GET /api/send/account/:address, then hand the signed
 * txBytes to the backend's POST /api/send/mallcoins, which just broadcasts them.
 */
import { DirectSecp256k1HdWallet, encodePubkey, makeAuthInfoBytes, makeSignDoc } from '@cosmjs/proto-signing';
import { calculateFee, GasPrice } from '@cosmjs/stargate';
import { toBase64, fromBase64 } from '@cosmjs/encoding';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { SignMode } from 'cosmjs-types/cosmos/tx/signing/v1beta1/signing';
import { api, RateLimitError } from './api';
import { chain } from './config';
import { estimateGas } from './gasEstimation';
import { broadcastWithRetry, TransferHeldError } from './broadcastWithRetry';
export { TransferHeldError };
import { TxVerificationRequiredError } from './txGate';
import { waitForConfirmation, TxConfirmationError } from './txConfirmation';
import { MSG_TRANSFER_MALLCOIN, createMlcoinRegistry } from './mlcoinProto';
import { ReceiveAmountMismatchError } from './receiveApi';

const MLCNS_DECIMALS = 6;
const PLACEHOLDER_GAS_LIMIT = 0;

export class MallcoinTxError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

interface AccountInfo {
  accountNumber: number;
  sequence: number;
}

async function fetchAccountInfo(address: string): Promise<AccountInfo> {
  const res = await api.get<{ success: boolean; accountNumber: number; sequence: number; notFound?: boolean }>(
    `/api/send/account/${address}`
  );
  if (!res.ok || !res.data) {
    throw new MallcoinTxError(res.error || 'Failed to fetch account info from the chain');
  }
  if (res.data.notFound) {
    throw new MallcoinTxError(
      'This account has no on-chain history yet — it needs a small stake balance for gas before it can send.',
      'NO_ON_CHAIN_HISTORY'
    );
  }
  return { accountNumber: res.data.accountNumber, sequence: res.data.sequence };
}

export interface BatchRecipientInput {
  toAddress: string;
  amountMlcns: number;
}

/** Derives the signing wallet from a stored mnemonic and signs one MsgTransferMallcoin (or one message per recipient for a batch), fully offline. */
export async function buildSignedTxBytes(opts: {
  mnemonic: string;
  fromAddress: string;
  toAddress?: string;
  amountMlcns?: number;
  recipients?: BatchRecipientInput[];
  memo?: string;
  /** Sponsor address whose on-chain fee allowance pays the gas fee (x/feegrant). */
  feeGranter?: string;
}): Promise<string> {
  const recipients: BatchRecipientInput[] = opts.recipients?.length
    ? opts.recipients
    : opts.toAddress !== undefined && opts.amountMlcns !== undefined
      ? [{ toAddress: opts.toAddress, amountMlcns: opts.amountMlcns }]
      : [];
  if (!recipients.length) {
    throw new MallcoinTxError('At least one recipient is required.');
  }
  if (recipients.some((r) => !r.toAddress || !Number.isFinite(r.amountMlcns) || r.amountMlcns <= 0)) {
    throw new MallcoinTxError('Every recipient needs a valid address and a positive amount.');
  }
  if (recipients.some((r) => r.toAddress.trim().toLowerCase() === opts.fromAddress.trim().toLowerCase())) {
    throw new MallcoinTxError('You cannot send to your own wallet address.');
  }

  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(opts.mnemonic, { prefix: chain.addressPrefix });
  const [account] = await wallet.getAccounts();
  if (account.address !== opts.fromAddress) {
    throw new MallcoinTxError('The stored recovery phrase does not match this wallet\'s address.');
  }

  const { accountNumber, sequence } = await fetchAccountInfo(opts.fromAddress);

  const registry = createMlcoinRegistry();
  const bodyBytes = registry.encodeTxBody({
    messages: recipients.map((recipient) => ({
      typeUrl: MSG_TRANSFER_MALLCOIN,
      value: {
        creator: opts.fromAddress,
        to: recipient.toAddress,
        amount: Math.floor(recipient.amountMlcns * 10 ** MLCNS_DECIMALS).toString(),
      },
    })),
    memo: opts.memo || '',
  });

  const pubkey = encodePubkey({ type: 'tendermint/PubKeySecp256k1', value: toBase64(account.pubkey) });

  // Build unsigned tx with placeholder fee for simulation
  const placeholderFee = calculateFee(PLACEHOLDER_GAS_LIMIT, GasPrice.fromString(chain.gasPrice));
  const placeholderAuthInfoBytes = makeAuthInfoBytes(
    [{ pubkey, sequence: BigInt(sequence) }],
    placeholderFee.amount,
    Number(placeholderFee.gas),
    opts.feeGranter,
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
    opts.feeGranter,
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

  return toBase64(txRawBytes);
}

export interface SendMallcoinResult {
  txHash: string;
  from: string;
  to: string;
  amount: number;
  /** False when the tx was broadcast but confirmation polling timed out — funds may still have landed; the caller must present this as "pending", never as a failure. Omitted (treated as confirmed) by legacy callers/mocks. */
  confirmed?: boolean;
  /** Block height the tx was included at (only when confirmed). */
  height?: string;
  /** Node-reported inclusion timestamp (only when confirmed). */
  timestamp?: string;
}

/** Signs and broadcasts a real MALL transfer. Throws MallcoinTxError with a user-facing message on failure, or RateLimitError when the backend answers 429. */
export async function sendMallcoinTransfer(opts: {
  mnemonic: string;
  fromAddress: string;
  toAddress: string;
  amountMlcns: number;
  memo?: string;
  feeGranter?: string;
}): Promise<SendMallcoinResult> {
  const txBytes = await buildSignedTxBytes(opts);

  let data;
  try {
    data = await broadcastWithRetry('/api/send/mallcoins', {
      from: opts.fromAddress,
      to: opts.toAddress,
      amount: opts.amountMlcns,
      txBytes,
    });
  } catch (err) {
    // Rate limiting is actionable state (cool-down window), not a send
    // failure — keep it typed so the caller can gate the PIN UI on it.
    if (err instanceof RateLimitError) throw err;
    // A mid-flight 403 is likewise not a failed send: the identity behind this
    // wallet is not verified. Keep it typed so the surface shows the KYC notice
    // instead of a failure the user cannot act on.
    if (err instanceof TxVerificationRequiredError) throw err;
    // Stated-amount mismatch is likewise structured state for the UI —
    // keep the expected figure instead of flattening to a generic error.
    if (err instanceof ReceiveAmountMismatchError) throw err;
    // Cooling-off hold: the server stored the signed tx off-chain (202).
    if (err instanceof TransferHeldError) throw err;
    throw new MallcoinTxError(err instanceof Error ? err.message : 'Transaction failed during broadcast');
  }

  // Confirmation polling: an honest timeout does NOT mean the transfer
  // failed — the broadcast already settled into CheckTx. Return it as
  // confirmed:false so the Sent step can say exactly that instead of
  // throwing a failure the user can't act on.
  let confirmed = true;
  let height: string | undefined;
  let timestamp: string | undefined;
  try {
    const confirmation = await waitForConfirmation(data.txHash);
    height = confirmation.height;
    timestamp = confirmation.timestamp;
  } catch (err) {
    if (err instanceof TxConfirmationError && err.kind === 'timeout') {
      confirmed = false;
    } else {
      throw err;
    }
  }

  return {
    txHash: data.txHash,
    from: opts.fromAddress,
    to: opts.toAddress,
    amount: opts.amountMlcns,
    confirmed,
    height,
    timestamp,
  };
}

export interface SendMallcoinBatchResult {
  txHash: string;
  from: string;
  amount: number;
  recipients: { to: string; amount: number }[];
  confirmed?: boolean;
  height?: string;
  timestamp?: string;
}

/** Signs and broadcasts one transaction containing a transfer to each recipient. */
export async function sendMallcoinBatch(opts: {
  mnemonic: string;
  fromAddress: string;
  recipients: BatchRecipientInput[];
  memo?: string;
  feeGranter?: string;
}): Promise<SendMallcoinBatchResult> {
  if (!opts.recipients.length) {
    throw new MallcoinTxError('At least one recipient is required.');
  }
  const txBytes = await buildSignedTxBytes(opts);

  let data;
  try {
    data = await broadcastWithRetry('/api/send/mallcoins', {
      from: opts.fromAddress,
      recipients: opts.recipients.map((r) => ({ to: r.toAddress, amount: r.amountMlcns })),
      txBytes,
    });
  } catch (err) {
    if (err instanceof RateLimitError) throw err;
    if (err instanceof TxVerificationRequiredError) throw err;
    if (err instanceof ReceiveAmountMismatchError) throw err;
    if (err instanceof TransferHeldError) throw err;
    throw new MallcoinTxError(err instanceof Error ? err.message : 'Transaction failed during broadcast');
  }

  let confirmed = true;
  let height: string | undefined;
  let timestamp: string | undefined;
  try {
    const confirmation = await waitForConfirmation(data.txHash);
    height = confirmation.height;
    timestamp = confirmation.timestamp;
  } catch (err) {
    if (err instanceof TxConfirmationError && err.kind === 'timeout') {
      confirmed = false;
    } else {
      throw err;
    }
  }

  return {
    txHash: data.txHash,
    from: opts.fromAddress,
    amount: opts.recipients.reduce((sum, r) => sum + r.amountMlcns, 0),
    recipients: opts.recipients.map((r) => ({ to: r.toAddress, amount: r.amountMlcns })),
    confirmed,
    height,
    timestamp,
  };
}
