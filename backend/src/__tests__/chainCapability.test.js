const { TxRaw, TxBody, AuthInfo } = require('cosmjs-types/cosmos/tx/v1beta1/tx');
const { msgTypeUrls, nonExecutableMessages, rejectNonExecutableTx } = require('../services/chainCapability');

function signedTxBytes(typeUrls) {
  const body = TxBody.encode(
    TxBody.fromPartial({
      messages: typeUrls.map((typeUrl) => ({ typeUrl, value: Uint8Array.from([0x0a, 0x01, 0x20]) })),
      memo: 'test',
    })
  ).finish();
  const authInfo = AuthInfo.encode(
    AuthInfo.fromPartial({ signerInfos: [], fee: { amount: [], gasLimit: 200000n } })
  ).finish();
  return Buffer.from(TxRaw.encode({ bodyBytes: body, authInfoBytes: authInfo, signatures: [new Uint8Array(64)] }).finish()).toString('base64');
}

describe('chain capability gate', () => {
  it('reads message type URLs out of a signed tx', () => {
    const txBytes = signedTxBytes(['/cosmos.bank.v1beta1.MsgSend', '/marketplace.mlcoin.v1.MsgTransferMallcoin']);
    expect(msgTypeUrls(txBytes)).toEqual(['/cosmos.bank.v1beta1.MsgSend', '/marketplace.mlcoin.v1.MsgTransferMallcoin']);
    expect(nonExecutableMessages(txBytes)).toBeNull();
  });

  it.each([
    ['/marketplace.dex.v1.MsgSwap'],
    ['/marketplace.dex.v1.MsgCreatePool'],
    ['/marketplace.marketplace.v1.MsgCreateEscrow'],
    ['/marketplace.crosschain.v1.MsgInitiateBridgeTransfer'],
  ])('blocks %s, which the chain aborts after charging gas', (typeUrl) => {
    expect(nonExecutableMessages(signedTxBytes([typeUrl]))).toEqual({ blocked: [typeUrl] });
  });

  it('blocks a mixed tx on the strength of one non-executable message', () => {
    const txBytes = signedTxBytes(['/cosmos.bank.v1beta1.MsgSend', '/marketplace.dex.v1.MsgAddLiquidity']);
    expect(nonExecutableMessages(txBytes)).toEqual({ blocked: ['/marketplace.dex.v1.MsgAddLiquidity'] });
  });

  it('answers 501 without calling next for blocked transactions', () => {
    const req = { body: { txBytes: signedTxBytes(['/marketplace.marketplace.v1.MsgReleaseFunds']) } };
    const res = { statusCode: null, payload: null, status(c) { this.statusCode = c; return this; }, json(b) { this.payload = b; return this; } };
    const next = jest.fn();

    rejectNonExecutableTx(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(501);
    expect(res.payload.error).toBe('chain_capability_unavailable');
    expect(res.payload.messages).toEqual(['/marketplace.marketplace.v1.MsgReleaseFunds']);
  });

  it.each([
    ['txBytes'],
    ['tx_bytes'],
    ['tx'],
  ])('reads the signed payload from the %s body field too', (field) => {
    const req = { body: { [field]: signedTxBytes(['/marketplace.dex.v1.MsgSwap']) } };
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();

    rejectNonExecutableTx(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(501);
  });

  it('passes through executable, absent, and unreadable payloads', () => {
    const next = jest.fn();
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };

    rejectNonExecutableTx({ body: { txBytes: signedTxBytes(['/marketplace.mlcoin.v1.MsgStake']) } }, res, next);
    rejectNonExecutableTx({ body: {} }, res, next);
    rejectNonExecutableTx({ body: { txBytes: 'not-a-protobuf-tx' } }, res, next);

    expect(next).toHaveBeenCalledTimes(3);
    expect(res.json).not.toHaveBeenCalled();
  });
});
