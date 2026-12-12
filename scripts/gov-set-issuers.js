#!/usr/bin/env node
/**
 * gov-set-issuers.js — turn badge and Mallpoints issuance back on.
 *
 * Both modules gate issuance on a parameter that is currently UNSET on
 * mallchain-1 (read straight from the store: /store/badge/key["p_badge"] and
 * /store/mallpoints/key["p_mallpoints_params"] both return empty). The keepers
 * treat an empty issuer as "nobody":
 *   x/badge/keeper/msg_server_issue_badge.go:31  params.BadgeIssuer == "" || msg.Creator != params.BadgeIssuer
 *   x/mallpoints/keeper/msg_server_award_points.go:47  same shape
 * so every MsgIssueBadge / MsgAwardPoints fails on-chain regardless of who signs.
 *
 * The only way to set those parameters on a running chain is a MsgUpdateParams
 * whose authority equals the keeper authority — authtypes.NewModuleAddress("gov")
 * (x/badge/types/keys.go:15, x/mallpoints/types/keys.go:15), an account with no
 * private key. That message therefore has to travel inside an x/governance
 * proposal: ExecuteProposal runs it through the msg router without re-checking
 * signatures (x/governance/keeper/proposal_execution.go:20-68).
 *
 * DRY RUN BY DEFAULT. Nothing is signed or broadcast unless --execute is given,
 * and submitting costs a 1,000-stake deposit that is burned if the proposal
 * fails to reach quorum (ExecuteTreasuryTransfer). Requires owner authorization.
 *
 *   node scripts/gov-set-issuers.js                # show the plan
 *   node scripts/gov-set-issuers.js --simulate     # sign + simulate the exact submit tx, nothing broadcast
 *   node scripts/gov-set-issuers.js --execute      # submit + vote YES
 *
 * Signing key vs issuer are independent on purpose: the proposal can only pass
 * if the signer holds voting power (the validator-owner key, mall130ec9…),
 * while the ISSUER named inside MsgUpdateParams must be the wallet the backend
 * actually signs issuance txs from (OPERATOR_MNEMONIC → mall13ajr9…).
 *
 * The validator-owner key is a RAW HEX key, not a seed phrase: it is the
 * commented-out FAUCET_PRIVATE_KEY_HEX line in backend/.env (verified to
 * derive to mall130ec9f903l5ylmztxzwzawpywy2s43xrfwfplu). Pass it without
 * printing it:
 *
 *   SIGNER_PRIVATE_KEY_HEX="$(grep -oP '^#\s*FAUCET_PRIVATE_KEY_HEX=\K.*' backend/.env)" \
 *   ISSUER_ADDRESS=mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2 \
 *   node scripts/gov-set-issuers.js --execute
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DirectSecp256k1HdWallet, DirectSecp256k1Wallet, Registry } = require('@cosmjs/proto-signing');
const { SigningStargateClient, GasPrice, defaultRegistryTypes } = require('@cosmjs/stargate');

const ROOT = path.resolve(__dirname, '..');
for (const envFile of [path.join(ROOT, 'backend/.env'), path.join(ROOT, '.env')]) {
  if (!fs.existsSync(envFile)) continue;
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"|"$/g, '');
  }
}

const CHAIN_ID = process.env.CHAIN_ID || 'mallchain-1';
const PREFIX = process.env.CHAIN_PREFIX || 'mall';
const DENOM = process.env.CHAIN_BASE_DENOM || 'stake';
const REST = (process.env.CHAIN_REST || 'http://localhost:1317').replace(/\/$/, '');
const RPC = (process.env.CHAIN_RPC || 'http://localhost:26657').replace(/\/$/, '');
const GAS_PRICE = process.env.GAS_PRICE || `0.01${DENOM}`;
const GAS_LIMIT = 500000;
const MIN_DEPOSIT = 1000; // x/governance/types/params_ext.go DefaultParams()
const VOTING_PERIOD_DAYS = 7; // DefaultVotingPeriodDays
const VOTE_YES = 1; // governance.v1.VoteOption.VOTE_OPTION_YES

const MSG_UPDATE_PARAMS_BADGE = '/marketplace.badge.v1.MsgUpdateParams';
const MSG_UPDATE_PARAMS_POINTS = '/marketplace.mallpoints.v1.MsgUpdateParams';
const MSG_SUBMIT_PROPOSAL = '/marketplace.governance.v1.MsgSubmitProposal';
const MSG_VOTE = '/marketplace.governance.v1.MsgVote';

// ---------------------------------------------------------------- protobuf
// Field numbers copied from proto/marketplace/{badge,mallpoints,governance}/v1
// and the generated structs (x/badge/types/tx.pb.go:37-39,
// x/governance/types/tx.pb.go:40-55, :137-146). Same hand-rolled approach as
// backend/src/services/badgeProto.js, for the same reason: none of these are
// in @cosmjs/stargate's default registry.
function varint(value) {
  let cur = typeof value === 'bigint' ? value : BigInt(value);
  const out = [];
  while (cur > 0x7fn) {
    out.push(Number((cur & 0x7fn) | 0x80n));
    cur >>= 7n;
  }
  out.push(Number(cur));
  return Uint8Array.from(out);
}
function bytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const a of arrays) { out.set(a, o); o += a.length; }
  return out;
}
function str(no, value) {
  if (!value) return new Uint8Array();
  const b = Buffer.from(String(value), 'utf8');
  return bytes(varint((no << 3) | 2), varint(b.length), b);
}
function raw(no, buf) {
  if (!buf) return new Uint8Array();
  return bytes(varint((no << 3) | 2), varint(buf.length), buf);
}
function uvarint(no, value) {
  if (!value) return new Uint8Array();
  return bytes(varint((no << 3) | 0), varint(value));
}
// google.protobuf.Any (gogo types.Any, same shape): type_url = 1, value = 2.
function any(typeUrl, value) {
  return { typeUrl, value: bytes(raw(1, Buffer.from(typeUrl, 'utf8')), raw(2, value)) };
}
function coin(denom, amount) {
  return bytes(str(1, denom), str(2, String(amount)));
}
function msgUpdateParams(authority, issuerFieldNo, issuer) {
  return bytes(str(1, authority), raw(2, str(issuerFieldNo, issuer)));
}
function msgSubmitProposal(p) {
  const parts = [
    str(1, p.proposer),
    str(2, p.metadata),
    str(3, p.title),
    str(4, p.summary),
    ...p.messages.map((m) => raw(5, any(m.typeUrl, m.value).value)),
  ];
  if (p.deposit) parts.push(raw(6, coin(DENOM, p.deposit)));
  parts.push(uvarint(7, p.expedited ? 1 : 0));
  return bytes(...parts);
}
function msgVote(v) {
  return bytes(uvarint(1, v.proposalId), str(2, v.voter), uvarint(3, v.option), str(4, v.metadata || ''));
}

// Registry shims: cosmjs calls Type.fromPartial(value) then Type.encode(msg).finish().
const asType = (encode) => ({
  create: (base = {}) => base,
  encode: (message) => ({ finish: () => Buffer.from(encode(message)) }),
  fromPartial: (object = {}) => object,
});

// ------------------------------------------------------------------ bech32
// BIP-173, validated against the live chain: moduleAddr('treasury') reproduces
// mall1vmafl8f3s6uuzwnxkqz0eza47v6ecn0tznkrak, the account holding the trapped
// 470,835 mlcoin.
const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(v) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const x of v) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ x;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i];
  }
  return chk;
}
function toWords(data) {
  let bits = 0, acc = 0; const out = [];
  for (const byte of data) {
    acc = (acc << 8) | byte; bits += 8;
    while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}
function bech32(hrp, data) {
  const words = toWords(data);
  const hrpExp = [];
  for (let i = 0; i < hrp.length; i++) hrpExp.push(hrp.charCodeAt(i) >> 5);
  hrpExp.push(0);
  for (let i = 0; i < hrp.length; i++) hrpExp.push(hrp.charCodeAt(i) & 31);
  const mod = polymod(hrpExp.concat(words, [0, 0, 0, 0, 0, 0])) ^ 1;
  const chk = [];
  for (let i = 0; i < 6; i++) chk.push((mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${words.concat(chk).map((w) => B32[w]).join('')}`;
}
const moduleAddr = (name) => bech32(PREFIX, Array.from(crypto.createHash('sha256').update(name).digest().subarray(0, 20)));

async function jsonFetch(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
  return r.json();
}

async function main() {
  const execute = process.argv.includes('--execute');
  const govAuthority = moduleAddr('gov');
  let wallet;
  if (process.env.SIGNER_MNEMONIC) {
    wallet = await DirectSecp256k1HdWallet.fromMnemonic(process.env.SIGNER_MNEMONIC, { prefix: PREFIX });
  } else if ((process.env.SIGNER_PRIVATE_KEY_HEX || '').trim()) {
    wallet = await DirectSecp256k1Wallet.fromKey(Buffer.from(process.env.SIGNER_PRIVATE_KEY_HEX.trim(), 'hex'), PREFIX);
  } else if (process.env.OPERATOR_MNEMONIC) {
    wallet = await DirectSecp256k1HdWallet.fromMnemonic(process.env.OPERATOR_MNEMONIC, { prefix: PREFIX });
  } else {
    throw new Error('no signer: set SIGNER_MNEMONIC or SIGNER_PRIVATE_KEY_HEX (or OPERATOR_MNEMONIC in backend/.env)');
  }
  const [account] = await wallet.getAccounts();
  const operator = account.address;
  const issuerAddress = process.env.ISSUER_ADDRESS || operator;

  // The backend signs issuance txs from OPERATOR_MNEMONIC. If the signer is
  // not that wallet and ISSUER_ADDRESS was not given, naming the signer as
  // issuer would hand issuance to the wrong key (e.g. the validator-owner).
  let backendIssuer = '';
  if (process.env.OPERATOR_MNEMONIC) {
    const opWallet = await DirectSecp256k1HdWallet.fromMnemonic(process.env.OPERATOR_MNEMONIC, { prefix: PREFIX });
    backendIssuer = (await opWallet.getAccounts())[0].address;
  }
  if (!process.env.ISSUER_ADDRESS && backendIssuer && issuerAddress !== backendIssuer) {
    const hint = execute ? '\nBLOCKED' : '\nWARNING';
    console.log(`${hint}: signer ${operator} is not the backend issuance wallet (${backendIssuer}) and ISSUER_ADDRESS is unset. `
      + 'The proposal would name the signer as issuer, so the backend could not sign issuance. '
      + 'Re-run with ISSUER_ADDRESS=' + backendIssuer + (execute ? ' or abort.' : '.'));
    if (execute) return;
  }

  const [opBank, opDelg, params] = await Promise.all([
    jsonFetch(`${REST}/cosmos/bank/v1beta1/balances/${operator}`).catch(() => ({ balances: [] })),
    jsonFetch(`${REST}/cosmos/staking/v1beta1/delegations/${operator}`).catch(() => ({ delegation_responses: [] })),
    (async () => {
      const probe = async (store, key) => {
        const r = await fetch(RPC, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'abci_query', params: { path: `/store/${store}/key`, data: Buffer.from(key).toString('hex'), prove: false } }),
        });
        const j = await r.json();
        const value = j?.result?.response?.value;
        return value ? Buffer.from(value, 'base64').toString('utf8') : '';
      };
      return { badge: await probe('badge', 'p_badge'), points: await probe('mallpoints', 'p_mallpoints_params') };
    })(),
  ]);

  const stake = (opBank.balances || []).find((c) => c.denom === DENOM)?.amount || '0';
  const ownShares = (opDelg.delegation_responses || []).reduce((n, d) => n + BigInt(d.balance?.amount || 0), 0n);
  const messages = [
    { typeUrl: MSG_UPDATE_PARAMS_BADGE, value: msgUpdateParams(govAuthority, 1, issuerAddress) },
    { typeUrl: MSG_UPDATE_PARAMS_POINTS, value: msgUpdateParams(govAuthority, 1, issuerAddress) },
  ];

  console.log(`chain             ${CHAIN_ID} (${REST})`);
  console.log(`signer            ${operator}  (${stake} ${DENOM} available, ${ownShares} delegated)`);
  console.log(`issuer named      ${issuerAddress}`);
  console.log(`proposal authority ${govAuthority}  (module account "gov", keyless)`);
  console.log(`params now        badge="${params.badge}"  mallpoints="${params.points}"`);
  console.log(`params after      badge_issuer=${issuerAddress}, points_issuer=${issuerAddress}`);
  console.log(`deposit           ${MIN_DEPOSIT} ${DENOM} (min per DefaultParams; burned if the proposal fails)`);
  console.log(`voting            ${VOTING_PERIOD_DAYS} d, quorum 0.334, threshold 0.5`);

  if (params.badge.includes(issuerAddress) && params.points.includes(issuerAddress)) {
    console.log('\nAlready set to this issuer — nothing to submit.');
    return;
  }

  const submit = {
    proposer: operator,
    metadata: 'Enable badge and Mallpoints issuance by naming the backend issuance wallet as issuer.',
    title: 'Set badge_issuer and points_issuer',
    summary: `Both params are unset, so x/badge and x/mallpoints reject every issuance. This proposal names ${issuerAddress} as issuer for both — the wallet the backend signs issuance txs from (OPERATOR_MNEMONIC).`,
    messages,
    deposit: MIN_DEPOSIT,
    expedited: false,
  };

  if (process.argv.includes('--simulate')) {
    const registry = new Registry([
      ...defaultRegistryTypes,
      [MSG_SUBMIT_PROPOSAL, asType(msgSubmitProposal)],
      [MSG_VOTE, asType(msgVote)],
    ]);
    const client = await SigningStargateClient.connectWithSigner(RPC, wallet, {
      registry,
      gasPrice: GasPrice.fromString(GAS_PRICE),
    });
    const res = await client.simulate(operator, [{ typeUrl: MSG_SUBMIT_PROPOSAL, value: submit }], 'enable-badge-and-points-issuance');
    console.log(`\nSIMULATE OK — gas used ${res.gasInfo?.gasUsed ?? '?'} of ${res.gasInfo?.gasWanted ?? '?'} wanted. Nothing broadcast, no deposit locked.`);
    console.log(ownShares > 0n
      ? `Signer holds 100% of voting power, so --execute submits AND votes YES in one run.`
      : 'The YES vote still needs the validator-owner key (mall130ec9f903l5ylmztxzwzawpywy2s43xrfwfplu): it holds 100% of voting power.');
    return;
  }

  if (BigInt(stake) <= BigInt(MIN_DEPOSIT)) {
    console.log(`\nBLOCKED: operator holds ${stake} ${DENOM}, needs > ${MIN_DEPOSIT} for the deposit plus gas. Fund it first.`);
    return;
  }
  if (ownShares === 0n) {
    console.log('\nBLOCKED: this proposer has no delegated stake, so its YES carries no voting power and the proposal will fail '
      + 'at the tally (the deposit is burned). mallchain-1 has one bonded validator whose self-delegation is 100% of the vote, '
      + 'so the signer must be the validator-owner key (mall130ec9f903l5ylmztxzwzawpywy2s43xrfwfplu), not the backend issuance wallet. '
      + 'Ready-to-sign command: SIGNER_PRIVATE_KEY_HEX="$(grep -oP \'^#\\s*FAUCET_PRIVATE_KEY_HEX=\\K.*\' backend/.env)" '
      + 'ISSUER_ADDRESS=' + issuerAddress + ' node scripts/gov-set-issuers.js --execute');
    return;
  }
  if (!execute) {
    console.log('\nDry run. Re-run with --execute to submit the proposal and vote YES (owner authorization required).');
    return;
  }

  const registry = new Registry([
    ...defaultRegistryTypes,
    [MSG_SUBMIT_PROPOSAL, asType(msgSubmitProposal)],
    [MSG_VOTE, asType(msgVote)],
  ]);
  const client = await SigningStargateClient.connectWithSigner(RPC, wallet, {
    registry,
    gasPrice: GasPrice.fromString(GAS_PRICE),
  });

  console.log('\nsubmitting MsgSubmitProposal…');
  const res = await client.signAndBroadcast(operator, [{ typeUrl: MSG_SUBMIT_PROPOSAL, value: submit }], {
    amount: [{ denom: DENOM, amount: String(Math.ceil(GAS_LIMIT * Number(GAS_PRICE.replace(/[a-z]+/, '')))) }],
    gas: String(GAS_LIMIT),
  }, 'enable-badge-and-points-issuance');
  if (res.code !== 0) throw new Error(`submit failed: ${res.rawLog}`);
  console.log(`submitted, tx ${res.transactionHash}`);

  const events = (res.events || []).flatMap((e) => e.attributes || []);
  const proposalId = events.find((a) => a.key === 'proposal_id')?.value;
  console.log(`proposal_id ${proposalId ?? 'unknown (read it from the proposal events)'}`);
  if (!proposalId) {
    console.log('Vote manually once known: node scripts/gov-set-issuers.js is not needed for that — use /api/governance/vote.');
    return;
  }

  console.log('voting YES…');
  const vote = await client.signAndBroadcast(operator, [{
    typeUrl: MSG_VOTE,
    value: { proposalId: BigInt(proposalId), voter: operator, option: VOTE_YES, metadata: '' },
  }], {
    amount: [{ denom: DENOM, amount: String(Math.ceil(GAS_LIMIT * Number(GAS_PRICE.replace(/[a-z]+/, '')))) }],
    gas: String(GAS_LIMIT),
  }, '');
  console.log(vote.code === 0 ? `voted, tx ${vote.transactionHash}` : `vote failed: ${vote.rawLog}`);
  const when = new Date(Date.now() + VOTING_PERIOD_DAYS * 86400_000).toISOString();
  console.log(`params take effect when the proposal executes, ~${when}`);
}

main().catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
