import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  MSG_CLAIM_REFUND,
  MSG_COLLECT_AFTER_WINDOW,
  MSG_CREATE_ESCROW,
  MSG_MARK_FULFILLED,
  MSG_OPEN_DISPUTE,
  MSG_REFUND_BUYER,
  MSG_REGISTER_LISTING,
  MSG_RELEASE_FUNDS,
  MSG_RETIRE_LISTING,
  MSG_UPDATE_LISTING,
  createMarketplaceRegistry,
} from '../../services/marketplaceProto';

/**
 * These encoders hand-roll protobuf bytes instead of using generated code, so
 * the one thing that must not silently drift is the field *numbers*: a wrong
 * number still encodes cleanly and the chain reads a different field (or none).
 * Rather than trusting a copy of the numbers, every expectation here is read
 * back out of proto/marketplace/marketplace/v1/tx.proto at test time.
 */
const TX_PROTO = resolve(dirname(__dirname), '../../../proto/marketplace/marketplace/v1/tx.proto');

interface DecodedField {
  number: number;
  text: string;
  num: bigint;
}

function readVarint(bytes: Uint8Array, offset: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  let i = offset;
  for (;;) {
    const byte = bytes[i];
    if (byte === undefined) throw new Error('truncated varint');
    value |= BigInt(byte & 0x7f) << shift;
    i++;
    if ((byte & 0x80) === 0) return [value, i];
    shift += 7n;
  }
}

function decodeFields(bytes: Uint8Array): DecodedField[] {
  const fields: DecodedField[] = [];
  let i = 0;
  while (i < bytes.length) {
    const [key, afterKey] = readVarint(bytes, i);
    i = afterKey;
    const number = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 2) {
      const [len, afterLen] = readVarint(bytes, i);
      i = afterLen;
      const slice = bytes.slice(i, i + Number(len));
      fields.push({ number, text: new TextDecoder().decode(slice), num: 0n });
      i += Number(len);
    } else if (wire === 0) {
      const [value, afterValue] = readVarint(bytes, i);
      i = afterValue;
      fields.push({ number, text: '', num: value });
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return fields;
}

/** Reads `string buyer = 1;` inside `message MsgCreateEscrow {}` as buyer -> 1. */
function protoFields(messageName: string): Map<string, number> {
  const source = readFileSync(TX_PROTO, 'utf8');
  const start = source.indexOf(`message ${messageName} {`);
  if (start < 0) throw new Error(`${messageName} is not in tx.proto`);
  const body = source.slice(start, source.indexOf('\n}', start));
  const fields = new Map<string, number>();
  for (const line of body.split('\n')) {
    const match = line.match(/^\s*[A-Za-z0-9_.]+\s+([a-z0-9_]+)\s*=\s*(\d+)/);
    if (match) fields.set(match[1], Number(match[2]));
  }
  expect(fields.size, `${messageName} declares no fields`).toBeGreaterThan(0);
  return fields;
}

const toSnake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const BUYER = 'mall1qypsamplebuyeraddress';
const SELLER = 'mall1qypsamplebuyeraddresx';
const LISTING_ID = 'MLCL-000042-RY';

/** typeUrl -> [proto message name, sample value per camelCase field] */
const CASES: Record<string, [string, Record<string, string | number>]> = {
  [MSG_CREATE_ESCROW]: [
    'MsgCreateEscrow',
    {
      buyer: BUYER,
      seller: SELLER,
      amount: '2500000',
      denom: 'stake',
      description: 'Two bags of cement',
      disputeWindowSeconds: 3600,
      listingId: LISTING_ID,
      confirmWindowSeconds: 604800,
      refundWindowSeconds: 2592000,
      requireFulfillment: 1,
    },
  ],
  [MSG_RELEASE_FUNDS]: ['MsgReleaseFunds', { escrowId: 'escrow-1', releaseBy: BUYER }],
  [MSG_REFUND_BUYER]: ['MsgRefundBuyer', { escrowId: 'escrow-1', requestedBy: SELLER }],
  [MSG_OPEN_DISPUTE]: ['MsgOpenDispute', { escrowId: 'escrow-1', opener: BUYER }],
  [MSG_REGISTER_LISTING]: [
    'MsgRegisterListing',
    { seller: SELLER, kind: 2, category: 'cleaning', title: 'Two-room deep clean', contentHash: 'a'.repeat(64) },
  ],
  [MSG_UPDATE_LISTING]: [
    'MsgUpdateListing',
    { updater: SELLER, listingId: LISTING_ID, title: 'Three-room deep clean', contentHash: 'b'.repeat(64) },
  ],
  [MSG_RETIRE_LISTING]: ['MsgRetireListing', { signer: SELLER, listingId: LISTING_ID }],
  [MSG_MARK_FULFILLED]: ['MsgMarkFulfilled', { escrowId: 'escrow-1', seller: SELLER, note: 'Courier delivered' }],
  [MSG_COLLECT_AFTER_WINDOW]: ['MsgCollectAfterWindow', { escrowId: 'escrow-1', seller: SELLER }],
  [MSG_CLAIM_REFUND]: ['MsgClaimRefund', { escrowId: 'escrow-1', buyer: BUYER }],
};

const registry = createMarketplaceRegistry();

describe('marketplace protobuf encoders', () => {
  it('names its type urls after the proto package and message', () => {
    for (const [typeUrl, [messageName]] of Object.entries(CASES)) {
      expect(typeUrl).toBe(`/marketplace.marketplace.v1.${messageName}`);
      expect(registry.lookupType(typeUrl), `${typeUrl} is not in the registry`).toBeTruthy();
    }
  });

  it.each(Object.entries(CASES))('encodes %s with the numbers declared in tx.proto', (typeUrl, [messageName, sample]) => {
    const fields = protoFields(messageName);
    // registry.encode is exactly what signing calls.
    const decoded = decodeFields(registry.encode({ typeUrl, value: sample }));
    const numbers = new Set(decoded.map((f) => f.number));

    for (const [camel, value] of Object.entries(sample)) {
      const fieldNumber = fields.get(toSnake(camel));
      expect(fieldNumber, `tx.proto has no ${toSnake(camel)} on ${messageName}`).toBeDefined();
      expect(numbers, `${camel} was not encoded`).toContain(fieldNumber);

      const field = decoded.find((f) => f.number === fieldNumber)!;
      if (typeof value === 'string') {
        expect(field.text, `${camel} carries the wrong value`).toBe(value);
      } else {
        expect(field.num, `${camel} carries the wrong value`).toBe(BigInt(value));
      }
    }

    // Nothing may be written to a field the proto doesn't declare.
    for (const field of decoded) {
      expect([...fields.values()], `field ${field.number} is not declared on ${messageName}`).toContain(field.number);
    }
  });
});
