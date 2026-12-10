/**
 * Minimal protobuf encoders for the x/marketplace listing and escrow messages,
 * mirrored from proto/marketplace/marketplace/v1/tx.proto (field numbers must
 * stay in sync). Same hand-rolled-varint approach as mlcoinProto.ts — these are
 * flat messages with no nested/repeated fields, so a full protobuf runtime isn't
 * needed.
 */
import { Registry, type GeneratedType } from '@cosmjs/proto-signing';
import { defaultRegistryTypes } from '@cosmjs/stargate';

function encodeVarint(value: number | bigint): Uint8Array {
  let current = typeof value === 'bigint' ? value : BigInt(value);
  const bytes: number[] = [];
  while (current > 0x7fn) {
    bytes.push(Number((current & 0x7fn) | 0x80n));
    current >>= 7n;
  }
  bytes.push(Number(current));
  return Uint8Array.from(bytes);
}

function utf8ToBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const array of arrays) total += array.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const array of arrays) {
    out.set(array, offset);
    offset += array.length;
  }
  return out;
}

function encodeStringField(fieldNumber: number, value: string): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const bytes = utf8ToBytes(value);
  return concatBytes(tag, encodeVarint(bytes.length), bytes);
}

function encodeUint64Field(fieldNumber: number, value: number | string | bigint): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 0);
  return concatBytes(tag, encodeVarint(typeof value === 'string' ? BigInt(value) : value));
}

export const MSG_CREATE_ESCROW = '/marketplace.marketplace.v1.MsgCreateEscrow';
export const MSG_RELEASE_FUNDS = '/marketplace.marketplace.v1.MsgReleaseFunds';
export const MSG_REFUND_BUYER = '/marketplace.marketplace.v1.MsgRefundBuyer';
export const MSG_OPEN_DISPUTE = '/marketplace.marketplace.v1.MsgOpenDispute';
export const MSG_REGISTER_LISTING = '/marketplace.marketplace.v1.MsgRegisterListing';
export const MSG_UPDATE_LISTING = '/marketplace.marketplace.v1.MsgUpdateListing';
export const MSG_RETIRE_LISTING = '/marketplace.marketplace.v1.MsgRetireListing';
export const MSG_MARK_FULFILLED = '/marketplace.marketplace.v1.MsgMarkFulfilled';
export const MSG_COLLECT_AFTER_WINDOW = '/marketplace.marketplace.v1.MsgCollectAfterWindow';
export const MSG_CLAIM_REFUND = '/marketplace.marketplace.v1.MsgClaimRefund';

/** Mirrors proto ListingKind. 0 is invalid on-chain: there is no kind letter. */
export const LISTING_KIND = {
  product: 1,
  service: 2,
} as const;

export type ListingKindValue = (typeof LISTING_KIND)[keyof typeof LISTING_KIND];

export interface MsgCreateEscrowValue {
  buyer: string;
  seller: string;
  amount: string;
  denom: string;
  description: string;
  disputeWindowSeconds: string;
  /** Chain-minted listing code (MLCL-……). Binding it gates payment on delivery. */
  listingId: string;
  confirmWindowSeconds: string;
  refundWindowSeconds: string;
  requireFulfillment: boolean;
}

export interface MsgReleaseFundsValue {
  escrowId: string;
  releaseBy: string;
}

export interface MsgRefundBuyerValue {
  escrowId: string;
  requestedBy: string;
}

export interface MsgOpenDisputeValue {
  escrowId: string;
  opener: string;
}

export interface MsgRegisterListingValue {
  seller: string;
  kind: number;
  category: string;
  title: string;
  contentHash: string;
}

export interface MsgUpdateListingValue {
  updater: string;
  listingId: string;
  title: string;
  contentHash: string;
}

export interface MsgRetireListingValue {
  signer: string;
  listingId: string;
}

export interface MsgMarkFulfilledValue {
  escrowId: string;
  seller: string;
  note: string;
}

export interface MsgCollectAfterWindowValue {
  escrowId: string;
  seller: string;
}

export interface MsgClaimRefundValue {
  escrowId: string;
  buyer: string;
}

function encodeMsgCreateEscrow(msg: Partial<MsgCreateEscrowValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.buyer) parts.push(encodeStringField(1, msg.buyer));
  if (msg.seller) parts.push(encodeStringField(2, msg.seller));
  if (msg.amount) parts.push(encodeStringField(3, msg.amount));
  if (msg.denom) parts.push(encodeStringField(4, msg.denom));
  if (msg.description) parts.push(encodeStringField(5, msg.description));
  if (msg.disputeWindowSeconds) parts.push(encodeUint64Field(6, msg.disputeWindowSeconds));
  if (msg.listingId) parts.push(encodeStringField(7, msg.listingId));
  if (msg.confirmWindowSeconds) parts.push(encodeUint64Field(8, msg.confirmWindowSeconds));
  if (msg.refundWindowSeconds) parts.push(encodeUint64Field(9, msg.refundWindowSeconds));
  if (msg.requireFulfillment) parts.push(encodeUint64Field(10, 1));
  return concatBytes(...parts);
}

function encodeMsgReleaseFunds(msg: Partial<MsgReleaseFundsValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.escrowId) parts.push(encodeStringField(1, msg.escrowId));
  if (msg.releaseBy) parts.push(encodeStringField(2, msg.releaseBy));
  return concatBytes(...parts);
}

function encodeMsgRefundBuyer(msg: Partial<MsgRefundBuyerValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.escrowId) parts.push(encodeStringField(1, msg.escrowId));
  if (msg.requestedBy) parts.push(encodeStringField(2, msg.requestedBy));
  return concatBytes(...parts);
}

function encodeMsgOpenDispute(msg: Partial<MsgOpenDisputeValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.escrowId) parts.push(encodeStringField(1, msg.escrowId));
  if (msg.opener) parts.push(encodeStringField(2, msg.opener));
  return concatBytes(...parts);
}

function encodeMsgRegisterListing(msg: Partial<MsgRegisterListingValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.seller) parts.push(encodeStringField(1, msg.seller));
  if (msg.kind) parts.push(encodeUint64Field(2, msg.kind));
  if (msg.category) parts.push(encodeStringField(3, msg.category));
  if (msg.title) parts.push(encodeStringField(4, msg.title));
  if (msg.contentHash) parts.push(encodeStringField(5, msg.contentHash));
  return concatBytes(...parts);
}

function encodeMsgUpdateListing(msg: Partial<MsgUpdateListingValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.updater) parts.push(encodeStringField(1, msg.updater));
  if (msg.listingId) parts.push(encodeStringField(2, msg.listingId));
  if (msg.title) parts.push(encodeStringField(3, msg.title));
  if (msg.contentHash) parts.push(encodeStringField(4, msg.contentHash));
  return concatBytes(...parts);
}

function encodeMsgRetireListing(msg: Partial<MsgRetireListingValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.signer) parts.push(encodeStringField(1, msg.signer));
  if (msg.listingId) parts.push(encodeStringField(2, msg.listingId));
  return concatBytes(...parts);
}

function encodeMsgMarkFulfilled(msg: Partial<MsgMarkFulfilledValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.escrowId) parts.push(encodeStringField(1, msg.escrowId));
  if (msg.seller) parts.push(encodeStringField(2, msg.seller));
  if (msg.note) parts.push(encodeStringField(3, msg.note));
  return concatBytes(...parts);
}

function encodeMsgCollectAfterWindow(msg: Partial<MsgCollectAfterWindowValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.escrowId) parts.push(encodeStringField(1, msg.escrowId));
  if (msg.seller) parts.push(encodeStringField(2, msg.seller));
  return concatBytes(...parts);
}

function encodeMsgClaimRefund(msg: Partial<MsgClaimRefundValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.escrowId) parts.push(encodeStringField(1, msg.escrowId));
  if (msg.buyer) parts.push(encodeStringField(2, msg.buyer));
  return concatBytes(...parts);
}

function makeType<T extends object>(defaults: T, encodeFn: (msg: Partial<T>) => Uint8Array) {
  return {
    create(base: Partial<T> = {}): T {
      return { ...defaults, ...base };
    },
    encode(message: T) {
      return { finish: () => encodeFn(message) };
    },
    fromPartial(object: Partial<T> = {}): T {
      return { ...defaults, ...object };
    },
    decode(): T {
      throw new Error('decode is not implemented in this client helper');
    },
  };
}

const MsgCreateEscrowType = makeType<MsgCreateEscrowValue>(
  {
    buyer: '',
    seller: '',
    amount: '0',
    denom: '',
    description: '',
    disputeWindowSeconds: '0',
    listingId: '',
    confirmWindowSeconds: '0',
    refundWindowSeconds: '0',
    requireFulfillment: false,
  },
  encodeMsgCreateEscrow
);
const MsgReleaseFundsType = makeType<MsgReleaseFundsValue>({ escrowId: '', releaseBy: '' }, encodeMsgReleaseFunds);
const MsgRefundBuyerType = makeType<MsgRefundBuyerValue>({ escrowId: '', requestedBy: '' }, encodeMsgRefundBuyer);
const MsgOpenDisputeType = makeType<MsgOpenDisputeValue>({ escrowId: '', opener: '' }, encodeMsgOpenDispute);
const MsgRegisterListingType = makeType<MsgRegisterListingValue>(
  { seller: '', kind: 0, category: '', title: '', contentHash: '' },
  encodeMsgRegisterListing
);
const MsgUpdateListingType = makeType<MsgUpdateListingValue>(
  { updater: '', listingId: '', title: '', contentHash: '' },
  encodeMsgUpdateListing
);
const MsgRetireListingType = makeType<MsgRetireListingValue>({ signer: '', listingId: '' }, encodeMsgRetireListing);
const MsgMarkFulfilledType = makeType<MsgMarkFulfilledValue>(
  { escrowId: '', seller: '', note: '' },
  encodeMsgMarkFulfilled
);
const MsgCollectAfterWindowType = makeType<MsgCollectAfterWindowValue>(
  { escrowId: '', seller: '' },
  encodeMsgCollectAfterWindow
);
const MsgClaimRefundType = makeType<MsgClaimRefundValue>({ escrowId: '', buyer: '' }, encodeMsgClaimRefund);

export function createMarketplaceRegistry(): Registry {
  return new Registry([
    ...defaultRegistryTypes,
    [MSG_CREATE_ESCROW, MsgCreateEscrowType as unknown as GeneratedType],
    [MSG_RELEASE_FUNDS, MsgReleaseFundsType as unknown as GeneratedType],
    [MSG_REFUND_BUYER, MsgRefundBuyerType as unknown as GeneratedType],
    [MSG_OPEN_DISPUTE, MsgOpenDisputeType as unknown as GeneratedType],
    [MSG_REGISTER_LISTING, MsgRegisterListingType as unknown as GeneratedType],
    [MSG_UPDATE_LISTING, MsgUpdateListingType as unknown as GeneratedType],
    [MSG_RETIRE_LISTING, MsgRetireListingType as unknown as GeneratedType],
    [MSG_MARK_FULFILLED, MsgMarkFulfilledType as unknown as GeneratedType],
    [MSG_COLLECT_AFTER_WINDOW, MsgCollectAfterWindowType as unknown as GeneratedType],
    [MSG_CLAIM_REFUND, MsgClaimRefundType as unknown as GeneratedType],
  ]);
}
