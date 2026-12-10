/**
 * Client-side signing + broadcast for real x/marketplace escrow actions
 * (create / release / open dispute). Same offline-signing pattern as
 * mallcoinTx.ts: the chain RPC is localhost-only, so we build and sign the
 * tx fully offline using account_number/sequence fetched from the backend,
 * then hand the signed txBytes to the backend's broadcast relay.
 *
 * Authorization (enforced on-chain, see x/marketplace/keeper/escrow.go):
 *  - CreateEscrow and OpenDispute must be signed by the buyer.
 *  - ReleaseFunds must be signed by the buyer (confirming receipt) and, on an
 *    escrow bound to a listing, only after the seller has recorded delivery or
 *    completion — the chain withholds the money until then.
 *  - MarkFulfilled, CollectAfterWindow and RefundBuyer are the seller's side;
 *    ClaimRefund is the buyer's remedy when the seller never fulfills.
 *  - Listing codes are minted by the chain (MsgRegisterListing); nothing here
 *    can choose one.
 */
import { DirectSecp256k1HdWallet, encodePubkey, makeAuthInfoBytes, makeSignDoc } from '@cosmjs/proto-signing';
import { calculateFee, GasPrice } from '@cosmjs/stargate';
import { toBase64, fromBase64 } from '@cosmjs/encoding';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { SignMode } from 'cosmjs-types/cosmos/tx/signing/v1beta1/signing';
import { api } from './api';
import { chain } from './config';
import { estimateGas } from './gasEstimation';
import { broadcastWithRetry } from './broadcastWithRetry';
import { waitForConfirmation } from './txConfirmation';
import {
  MSG_CREATE_ESCROW,
  MSG_RELEASE_FUNDS,
  MSG_OPEN_DISPUTE,
  MSG_REGISTER_LISTING,
  MSG_UPDATE_LISTING,
  MSG_RETIRE_LISTING,
  MSG_MARK_FULFILLED,
  MSG_COLLECT_AFTER_WINDOW,
  MSG_CLAIM_REFUND,
  createMarketplaceRegistry,
  type MsgCreateEscrowValue,
  type MsgReleaseFundsValue,
  type MsgOpenDisputeValue,
  type MsgRegisterListingValue,
  type MsgUpdateListingValue,
  type MsgRetireListingValue,
  type MsgMarkFulfilledValue,
  type MsgCollectAfterWindowValue,
  type MsgClaimRefundValue,
} from './marketplaceProto';

const PLACEHOLDER_GAS_LIMIT = 0;

export class MarketplaceTxError extends Error {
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
    throw new MarketplaceTxError(res.error || 'Failed to fetch account info from the chain');
  }
  if (res.data.notFound) {
    throw new MarketplaceTxError(
      'This account has no on-chain history yet — it needs a small stake balance for gas first.',
      'NO_ON_CHAIN_HISTORY'
    );
  }
  return { accountNumber: res.data.accountNumber, sequence: res.data.sequence };
}

async function signAndBroadcast(opts: {
  mnemonic: string;
  fromAddress: string;
  typeUrl: string;
  value: unknown;
}): Promise<string> {
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(opts.mnemonic, { prefix: chain.addressPrefix });
  const [account] = await wallet.getAccounts();
  if (account.address !== opts.fromAddress) {
    throw new MarketplaceTxError('The stored recovery phrase does not match this wallet\'s address.');
  }

  const { accountNumber, sequence } = await fetchAccountInfo(opts.fromAddress);

  const registry = createMarketplaceRegistry();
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

  try {
    const data = await broadcastWithRetry('/api/marketplace/escrow/broadcast', { txBytes });
    return data.txHash;
  } catch (err) {
    throw new MarketplaceTxError(err instanceof Error ? err.message : 'Escrow transaction failed during broadcast');
  }
}

function decodeEventAttr(value: string): string {
  try {
    const decoded = atob(value);
    // Proto3 JSON renders `bytes` fields as base64; plain event attributes
    // from newer SDK REST responses may already be plain strings. If the
    // "decoded" text contains control characters it almost certainly
    // wasn't base64 to begin with — fall back to the raw value.
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0e-\x1f]/.test(decoded)) return value;
    return decoded;
  } catch {
    return value;
  }
}

function findEventAttr(
  events: Array<{ type: string; attributes: Array<{ key: string; value: string }> }>,
  eventType: string,
  attrKey: string
): string | undefined {
  for (const ev of events) {
    if (ev.type !== eventType) continue;
    for (const attr of ev.attributes || []) {
      if (decodeEventAttr(attr.key) === attrKey) return decodeEventAttr(attr.value);
    }
  }
  return undefined;
}

export interface CreateEscrowResult {
  txHash: string;
  escrowId: string;
  /** The chain-minted code the payment is bound to, when it is a purchase. */
  listingId?: string;
  sku?: string;
}

/**
 * Signs, broadcasts, and confirms a MsgCreateEscrow — locks buyer funds for real.
 * Passing `listingId` makes the escrow gated: the chain then refuses to pay the
 * seller until they record delivery (goods) or completion (a service).
 */
export async function createEscrow(opts: {
  mnemonic: string;
  buyer: string;
  seller: string;
  amount: string;
  denom: string;
  description: string;
  disputeWindowSeconds: number;
  listingId?: string;
  confirmWindowSeconds?: number;
  refundWindowSeconds?: number;
  requireFulfillment?: boolean;
}): Promise<CreateEscrowResult> {
  const value: MsgCreateEscrowValue = {
    buyer: opts.buyer,
    seller: opts.seller,
    amount: opts.amount,
    denom: opts.denom,
    description: opts.description,
    disputeWindowSeconds: String(opts.disputeWindowSeconds),
    listingId: opts.listingId ?? '',
    confirmWindowSeconds: String(opts.confirmWindowSeconds ?? 0),
    refundWindowSeconds: String(opts.refundWindowSeconds ?? 0),
    requireFulfillment: opts.requireFulfillment ?? Boolean(opts.listingId),
  };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.buyer, typeUrl: MSG_CREATE_ESCROW, value });
  const confirmation = await waitForConfirmation(txHash);
  const events = confirmation.events || [];
  const escrowId = findEventAttr(events, 'escrow_created', 'escrow_id');
  if (!escrowId) {
    throw new MarketplaceTxError('Escrow was created but its id could not be read back from the chain.');
  }
  return {
    txHash,
    escrowId,
    listingId: findEventAttr(events, 'escrow_bound_to_listing', 'listing_id'),
    sku: findEventAttr(events, 'escrow_bound_to_listing', 'sku'),
  };
}

/** Signs and broadcasts a MsgReleaseFunds — buyer confirms receipt, releasing funds to the seller. */
export async function releaseFunds(opts: { mnemonic: string; buyer: string; escrowId: string }): Promise<{ txHash: string }> {
  const value: MsgReleaseFundsValue = { escrowId: opts.escrowId, releaseBy: opts.buyer };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.buyer, typeUrl: MSG_RELEASE_FUNDS, value });
  await waitForConfirmation(txHash);
  return { txHash };
}

/** Signs and broadcasts a MsgOpenDispute — starts the escrow's dispute window. */
export async function openDispute(opts: { mnemonic: string; buyer: string; escrowId: string }): Promise<{ txHash: string }> {
  const value: MsgOpenDisputeValue = { escrowId: opts.escrowId, opener: opts.buyer };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.buyer, typeUrl: MSG_OPEN_DISPUTE, value });
  await waitForConfirmation(txHash);
  return { txHash };
}

export interface RegisterListingResult {
  txHash: string;
  listingId: string;
  sku: string;
}

/**
 * Signs and broadcasts a MsgRegisterListing. The codes come back from the chain's
 * own event log rather than from this client — a seller cannot propose, guess or
 * reserve one, which is what makes the code trustworthy on a receipt.
 */
export async function registerListing(opts: {
  mnemonic: string;
  seller: string;
  kind: number;
  category: string;
  title: string;
  contentHash?: string;
}): Promise<RegisterListingResult> {
  const value: MsgRegisterListingValue = {
    seller: opts.seller,
    kind: opts.kind,
    category: opts.category,
    title: opts.title,
    contentHash: opts.contentHash ?? '',
  };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.seller, typeUrl: MSG_REGISTER_LISTING, value });
  const confirmation = await waitForConfirmation(txHash);
  const events = confirmation.events || [];
  const listingId = findEventAttr(events, 'listing_registered', 'listing_id');
  const sku = findEventAttr(events, 'listing_registered', 'sku');
  if (!listingId || !sku) {
    throw new MarketplaceTxError('The listing was registered but its chain code could not be read back.');
  }
  return { txHash, listingId, sku };
}

/** Re-anchors a listing's catalog copy. The code and category are immutable on-chain. */
export async function updateListing(opts: {
  mnemonic: string;
  seller: string;
  listingId: string;
  title?: string;
  contentHash?: string;
}): Promise<{ txHash: string }> {
  const value: MsgUpdateListingValue = {
    updater: opts.seller,
    listingId: opts.listingId,
    title: opts.title ?? '',
    contentHash: opts.contentHash ?? '',
  };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.seller, typeUrl: MSG_UPDATE_LISTING, value });
  await waitForConfirmation(txHash);
  return { txHash };
}

/** Withdraws a listing from sale; its code stays reserved forever. */
export async function retireListing(opts: {
  mnemonic: string;
  seller: string;
  listingId: string;
}): Promise<{ txHash: string }> {
  const value: MsgRetireListingValue = { signer: opts.seller, listingId: opts.listingId };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.seller, typeUrl: MSG_RETIRE_LISTING, value });
  await waitForConfirmation(txHash);
  return { txHash };
}

/**
 * The seller's delivery/completion record. Until this lands, a gated escrow
 * cannot pay out — this call is the unlock.
 */
export async function markFulfilled(opts: {
  mnemonic: string;
  seller: string;
  escrowId: string;
  note: string;
}): Promise<{ txHash: string; confirmDeadline: number }> {
  const value: MsgMarkFulfilledValue = { escrowId: opts.escrowId, seller: opts.seller, note: opts.note };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.seller, typeUrl: MSG_MARK_FULFILLED, value });
  const confirmation = await waitForConfirmation(txHash);
  const deadline = findEventAttr(confirmation.events || [], 'escrow_fulfilled', 'confirm_deadline');
  return { txHash, confirmDeadline: Number(deadline ?? 0) };
}

/** Seller collects a gated payment once the buyer's confirmation window has closed untouched. */
export async function collectAfterWindow(opts: {
  mnemonic: string;
  seller: string;
  escrowId: string;
}): Promise<{ txHash: string }> {
  const value: MsgCollectAfterWindowValue = { escrowId: opts.escrowId, seller: opts.seller };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.seller, typeUrl: MSG_COLLECT_AFTER_WINDOW, value });
  await waitForConfirmation(txHash);
  return { txHash };
}

/** Buyer reclaims funds the seller never delivered, once the refund deadline has passed. */
export async function claimRefund(opts: {
  mnemonic: string;
  buyer: string;
  escrowId: string;
}): Promise<{ txHash: string }> {
  const value: MsgClaimRefundValue = { escrowId: opts.escrowId, buyer: opts.buyer };
  const txHash = await signAndBroadcast({ mnemonic: opts.mnemonic, fromAddress: opts.buyer, typeUrl: MSG_CLAIM_REFUND, value });
  await waitForConfirmation(txHash);
  return { txHash };
}
