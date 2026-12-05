/* eslint-env node */

// Factory mocks, same reason as burnTxBuilder.test.js: mlcoinProto requires
// @cosmjs/proto-signing for Registry, and Jest cannot parse the ESM-only
// transitive dependency @cosmjs/crypto pulls in for argon2. The stand-in
// Registry below keeps the behaviour under test — "is this type URL registered,
// and does its encoder produce the chain's wire format" — which is about OUR
// encoder, not about @cosmjs internals.
jest.mock('@cosmjs/proto-signing', () => ({
  Registry: class Registry {
    constructor(types) {
      this.types = new Map(types);
    }
    encode(typeUrl, message) {
      const creator = this.types.get(typeUrl);
      if (!creator) throw new Error(`Cannot find message data for type '${typeUrl}'`);
      return creator.encode(creator.create(message)).finish();
    }
  },
  DirectSecp256k1HdWallet: { fromMnemonic: jest.fn() },
}));
jest.mock('@cosmjs/stargate', () => ({ defaultRegistryTypes: [] }));

const { MSG_BURN_MALLCOIN, encodeMsgBurnMallcoin, createMlcoinRegistry } = require('../services/mlcoinProto');

describe('mlcoinProto MsgBurnMallcoin', () => {
  test('uses the type URL x/mlcoin actually registers', () => {
    // A one-character difference here is the whole silent-failure bug: the
    // chain has MsgBurnMallcoin, and the backend used to sign MsgBurn.
    expect(MSG_BURN_MALLCOIN).toBe('/marketplace.mlcoin.v1.MsgBurnMallcoin');
  });

  // Wire format must match proto/marketplace/mlcoin/v1/tx.proto:
  //   creator = 1 (string), amount = 2 (uint64), memo = 3 (string)
  test('encodes the fields the chain expects, in the chain\'s numbering', () => {
    const bytes = encodeMsgBurnMallcoin({
      creator: 'a',
      amount: 300,
      memo: 'm',
    });
    // 0a 01 61            field 1, LEN, "a"
    // 10 ac 02            field 2, varint 300
    // 1a 01 6d            field 3, LEN, "m"
    expect(Buffer.from(bytes).toString('hex')).toBe('0a016110ac021a016d');
  });

  test('omits empty optional fields instead of encoding zero-length strings', () => {
    const bytes = encodeMsgBurnMallcoin({ creator: 'a', amount: 1, memo: '' });
    expect(Buffer.from(bytes).toString('hex')).toBe('0a01611001');
  });

  test('accepts a bigint/base-unit string for amount', () => {
    const viaString = encodeMsgBurnMallcoin({ creator: 'a', amount: '300' });
    const viaNumber = encodeMsgBurnMallcoin({ creator: 'a', amount: 300 });
    expect(Buffer.from(viaString).toString('hex')).toBe(Buffer.from(viaNumber).toString('hex'));
  });

  test('registers the burn type so @cosmjs can sign it', () => {
    const registry = createMlcoinRegistry();
    // Registry.encode throws for an unregistered type URL — that throw is
    // exactly what made the old MsgBurn impossible to sign, so asserting it
    // here is asserting the bug cannot come back unnoticed.
    expect(Buffer.from(
      registry.encode(MSG_BURN_MALLCOIN, { creator: 'a', amount: 300, memo: '' })
    ).toString('hex')).toBe('0a016110ac02');
    expect(() => registry.encode('/marketplace.mlcoin.v1.MsgBurn', { creator: 'a' })).toThrow();
  });
});
