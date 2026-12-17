/**
 * Client-side signing + broadcast for Cosmos SDK governance messages
 * (MsgVote, MsgVoteWeighted, MsgSubmitProposal) — same offline signing shape
 * as mallcoinTx.ts/stakingTx.ts.
 *
 * This chain's live governance module is the in-house
 * marketplace.governance.v1 (x/governance), not cosmos.gov.v1: proposals
 * submitted through the custom module are what /api/governance serves.
 * cosmos.gov.v1 messages remain supported for chains that use the stock
 * module, selected through the `module` option.
 */
import { DirectSecp256k1HdWallet, encodePubkey, makeAuthInfoBytes, makeSignDoc, Registry } from '@cosmjs/proto-signing';
import type { GeneratedType } from '@cosmjs/proto-signing';
import { calculateFee, GasPrice, defaultRegistryTypes } from '@cosmjs/stargate';
import { toBase64, fromBase64 } from '@cosmjs/encoding';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { SignMode } from 'cosmjs-types/cosmos/tx/signing/v1beta1/signing';
import { MsgVote, MsgSubmitProposal, MsgVoteWeighted } from 'cosmjs-types/cosmos/gov/v1/tx';
import { api } from './api';
import { chain } from './config';
import { estimateGas } from './gasEstimation';
import { broadcastWithRetry } from './broadcastWithRetry';
import { waitForConfirmation } from './txConfirmation';

const PLACEHOLDER_GAS_LIMIT = 0;

export type VoteOption = 'VOTE_OPTION_YES' | 'VOTE_OPTION_ABSTAIN' | 'VOTE_OPTION_NO' | 'VOTE_OPTION_NO_WITH_VETO';
export type GovModule = 'custom' | 'cosmos';

const VOTE_OPTION_NUMBER: Record<VoteOption, number> = {
  VOTE_OPTION_YES: 1,
  VOTE_OPTION_ABSTAIN: 2,
  VOTE_OPTION_NO: 3,
  VOTE_OPTION_NO_WITH_VETO: 4,
};

export const CUSTOM_MSG_VOTE = '/marketplace.governance.v1.MsgVote';
export const CUSTOM_MSG_VOTE_WEIGHTED = '/marketplace.governance.v1.MsgVoteWeighted';
export const CUSTOM_MSG_SUBMIT_PROPOSAL = '/marketplace.governance.v1.MsgSubmitProposal';

export class GovernanceTxError extends Error {}

const ONE_DEC = 10n ** 18n;

const utf8 = new TextEncoder();

function concatBytes(...parts: Array<Uint8Array | null>): Uint8Array {
  const present = parts.filter((p): p is Uint8Array => p != null && p.length > 0);
  let total = 0;
  for (const p of present) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of present) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function varint(value: bigint): Uint8Array {
  let cur = value < 0n ? 0n : value;
  const bytes: number[] = [];
  while (cur > 0x7fn) {
    bytes.push(Number((cur & 0x7fn) | 0x80n));
    cur >>= 7n;
  }
  bytes.push(Number(cur));
  return Uint8Array.from(bytes);
}

function fieldVarint(fieldNo: number, value: bigint): Uint8Array | null {
  if (value === 0n) return null;
  return concatBytes(varint(BigInt((fieldNo << 3) | 0)), varint(value));
}

function fieldString(fieldNo: number, value: string): Uint8Array | null {
  if (!value) return null;
  const bytes = utf8.encode(value);
  return concatBytes(varint(BigInt((fieldNo << 3) | 2)), varint(BigInt(bytes.length)), bytes);
}

function fieldMessage(fieldNo: number, bytes: Uint8Array): Uint8Array {
  return concatBytes(varint(BigInt((fieldNo << 3) | 2)), varint(BigInt(bytes.length)), bytes);
}

/**
 * LegacyDec on the binary protobuf wire is its raw 18-decimal atomics string
 * (e.g. 0.5 → "500000000000000000"), not the protojson "0.5" form.
 */
export function decimalToAtomics(weight: string): string {
  const s = String(weight).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) {
    throw new GovernanceTxError(`Invalid vote weight: ${weight}`);
  }
  const [whole, frac = ''] = s.split('.');
  if (frac.length > 18) {
    throw new GovernanceTxError(`Vote weight has more than 18 decimals: ${weight}`);
  }
  const padded = (frac + '0'.repeat(18)).slice(0, 18);
  return (BigInt(whole) * ONE_DEC + BigInt(padded || '0')).toString();
}

export function encodeCustomMsgVote(msg: {
  proposalId: string | bigint;
  voter: string;
  option: number;
  metadata?: string;
}): Uint8Array {
  return concatBytes(
    fieldVarint(1, BigInt(msg.proposalId)),
    fieldString(2, msg.voter),
    fieldVarint(3, BigInt(msg.option)),
    fieldString(4, msg.metadata ?? '')
  );
}

export function encodeCustomMsgVoteWeighted(msg: {
  proposalId: string | bigint;
  voter: string;
  options: Array<{ option: number; weight: string }>;
  metadata?: string;
}): Uint8Array {
  const parts: Array<Uint8Array | null> = [
    fieldVarint(1, BigInt(msg.proposalId)),
    fieldString(2, msg.voter),
  ];
  for (const opt of msg.options) {
    parts.push(
      fieldMessage(
        3,
        concatBytes(
          fieldVarint(1, BigInt(opt.option)),
          fieldString(2, decimalToAtomics(opt.weight))
        )
      )
    );
  }
  parts.push(fieldString(4, msg.metadata ?? ''));
  return concatBytes(...parts);
}

export function encodeCustomMsgSubmitProposal(msg: {
  proposer: string;
  metadata?: string;
  title: string;
  summary: string;
  initialDeposit?: Array<{ denom: string; amount: string }>;
  expedited?: boolean;
}): Uint8Array {
  const parts: Array<Uint8Array | null> = [
    fieldString(1, msg.proposer),
    fieldString(2, msg.metadata ?? ''),
    fieldString(3, msg.title),
    fieldString(4, msg.summary),
  ];
  for (const coin of msg.initialDeposit ?? []) {
    parts.push(fieldMessage(6, concatBytes(fieldString(1, coin.denom), fieldString(2, coin.amount))));
  }
  if (msg.expedited) parts.push(fieldVarint(7, 1n));
  return concatBytes(...parts);
}

function asGeneratedType<T>(encode: (message: T) => Uint8Array): GeneratedType {
  const identity = (base: T) => base;
  return {
    create: identity,
    fromPartial: identity,
    encode(message: T) {
      return { finish: () => encode(message) };
    },
    decode() {
      throw new Error('Decoding governance messages is not supported in this client helper');
    },
  } as unknown as GeneratedType;
}

const CUSTOM_GOV_TYPES: Array<[string, GeneratedType]> = [
  [CUSTOM_MSG_VOTE, asGeneratedType(encodeCustomMsgVote)],
  [CUSTOM_MSG_VOTE_WEIGHTED, asGeneratedType(encodeCustomMsgVoteWeighted)],
  [CUSTOM_MSG_SUBMIT_PROPOSAL, asGeneratedType(encodeCustomMsgSubmitProposal)],
];

function createRegistry(): Registry {
  return new Registry([...defaultRegistryTypes, ...CUSTOM_GOV_TYPES]);
}

async function fetchAccountInfo(address: string): Promise<{ accountNumber: number; sequence: number }> {
  const res = await api.get<{ success: boolean; accountNumber: number; sequence: number; notFound?: boolean }>(
    `/api/send/account/${address}`
  );
  if (!res.ok || !res.data) throw new GovernanceTxError(res.error || 'Failed to fetch account info from the chain');
  if (res.data.notFound) throw new GovernanceTxError('This account has no on-chain history yet.');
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
    throw new GovernanceTxError("The stored recovery phrase does not match this wallet's address.");
  }

  const { accountNumber, sequence } = await fetchAccountInfo(opts.fromAddress);

  const registry = createRegistry();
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
    data = await broadcastWithRetry('/api/governance/broadcast', { txBytes });
  } catch (err) {
    throw new GovernanceTxError(err instanceof Error ? err.message : 'Transaction failed during broadcast');
  }
  await waitForConfirmation(data.txHash);
  return { txHash: data.txHash };
}

/** Signs and broadcasts a real MsgVote for the given proposal. */
export async function castVote(opts: {
  mnemonic: string;
  fromAddress: string;
  proposalId: string;
  option: VoteOption;
  module?: GovModule;
}): Promise<{ txHash: string }> {
  const module = opts.module ?? 'custom';
  if (module === 'cosmos') {
    return signAndBroadcast({
      mnemonic: opts.mnemonic,
      fromAddress: opts.fromAddress,
      typeUrl: '/cosmos.gov.v1.MsgVote',
      value: MsgVote.fromPartial({
        proposalId: BigInt(opts.proposalId),
        voter: opts.fromAddress,
        option: VOTE_OPTION_NUMBER[opts.option],
        metadata: '',
      }),
    });
  }
  return signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.fromAddress,
    typeUrl: CUSTOM_MSG_VOTE,
    value: {
      proposalId: opts.proposalId,
      voter: opts.fromAddress,
      option: VOTE_OPTION_NUMBER[opts.option],
      metadata: '',
    },
  });
}

/**
 * Signs and broadcasts a weighted (split) vote. Weights are decimal fractions
 * of one vote (e.g. "0.6"), must each be in (0, 1], options unique, and the
 * total exactly 1 — matching the chain's MsgVoteWeighted validation.
 */
export async function castWeightedVote(opts: {
  mnemonic: string;
  fromAddress: string;
  proposalId: string;
  options: Array<{ option: VoteOption; weight: string }>;
  metadata?: string;
  module?: GovModule;
}): Promise<{ txHash: string }> {
  if (!opts.options.length) throw new GovernanceTxError('Select at least one vote option.');
  const seen = new Set<string>();
  let total = 0n;
  for (const opt of opts.options) {
    if (!(opt.option in VOTE_OPTION_NUMBER)) throw new GovernanceTxError('Invalid vote option.');
    if (seen.has(opt.option)) throw new GovernanceTxError('Vote options must be unique.');
    seen.add(opt.option);
    const atomics = BigInt(decimalToAtomics(opt.weight));
    if (atomics <= 0n || atomics > ONE_DEC) {
      throw new GovernanceTxError('Each option weight must be greater than 0 and at most 1.');
    }
    total += atomics;
  }
  if (total !== ONE_DEC) throw new GovernanceTxError('Vote weights must add up to exactly 100%.');

  const metadata = opts.metadata ?? '';
  const module = opts.module ?? 'custom';
  if (module === 'cosmos') {
    return signAndBroadcast({
      mnemonic: opts.mnemonic,
      fromAddress: opts.fromAddress,
      typeUrl: '/cosmos.gov.v1.MsgVoteWeighted',
      value: MsgVoteWeighted.fromPartial({
        proposalId: BigInt(opts.proposalId),
        voter: opts.fromAddress,
        options: opts.options.map((o) => ({
          option: VOTE_OPTION_NUMBER[o.option],
          weight: decimalToAtomics(o.weight),
        })),
        metadata,
      }),
    });
  }
  return signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.fromAddress,
    typeUrl: CUSTOM_MSG_VOTE_WEIGHTED,
    value: {
      proposalId: opts.proposalId,
      voter: opts.fromAddress,
      options: opts.options.map((o) => ({
        option: VOTE_OPTION_NUMBER[o.option],
        weight: o.weight,
      })),
      metadata,
    },
  });
}

/** Signs and broadcasts a MsgSubmitProposal (a signal/text proposal — no executable messages). */
export async function submitProposal(opts: {
  mnemonic: string;
  fromAddress: string;
  title: string;
  summary: string;
  initialDepositAmount: string; // base denom units (e.g. "10000000" = 10 STAKE)
  denom: string;
  module?: GovModule;
}): Promise<{ txHash: string }> {
  // A signal/text proposal (no executable messages) carries non-empty metadata:
  // the chain uses it to distinguish a deliberate signal proposal.
  const metadata = `signal-proposal:${opts.title.slice(0, 60)}`;
  const module = opts.module ?? 'custom';
  if (module === 'cosmos') {
    return signAndBroadcast({
      mnemonic: opts.mnemonic,
      fromAddress: opts.fromAddress,
      typeUrl: '/cosmos.gov.v1.MsgSubmitProposal',
      value: MsgSubmitProposal.fromPartial({
        messages: [],
        initialDeposit: [{ denom: opts.denom, amount: opts.initialDepositAmount }],
        proposer: opts.fromAddress,
        metadata,
        title: opts.title,
        summary: opts.summary,
        expedited: false,
      }),
    });
  }
  return signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.fromAddress,
    typeUrl: CUSTOM_MSG_SUBMIT_PROPOSAL,
    value: {
      proposer: opts.fromAddress,
      metadata,
      title: opts.title,
      summary: opts.summary,
      initialDeposit: [{ denom: opts.denom, amount: opts.initialDepositAmount }],
      expedited: false,
    },
  });
}
