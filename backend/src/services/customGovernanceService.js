// Client for the chain's custom x/governance module (marketplace.governance.v1).
//
// The live chain routes governance through x/governance, not cosmos x/gov: the
// module's Query gRPC service is live on the node's gRPC port (h2c) but its
// HTTP gateway only exposes /tmp/marketplace/governance/v1/params, so every
// other query answers 501 over REST. This talks to the gRPC service directly
// with Node's built-in http2 and a hand-rolled protobuf codec — no new
// dependency, no chain change.
const http2 = require('http2');
const { config } = require('../config');

const SERVICE = '/marketplace.governance.v1.Query';
const DEFAULT_TIMEOUT_MS = Number(process.env.CHAIN_GRPC_TIMEOUT_MS || 4000);

const STATUS_NAMES = [
  'PROPOSAL_STATUS_UNSPECIFIED',
  'PROPOSAL_STATUS_DEPOSIT_PERIOD',
  'PROPOSAL_STATUS_VOTING_PERIOD',
  'PROPOSAL_STATUS_PASSED',
  'PROPOSAL_STATUS_REJECTED',
  'PROPOSAL_STATUS_FAILED',
];

const VOTE_OPTION_NAMES = [
  'VOTE_OPTION_UNSPECIFIED',
  'VOTE_OPTION_YES',
  'VOTE_OPTION_ABSTAIN',
  'VOTE_OPTION_NO',
  'VOTE_OPTION_NO_WITH_VETO',
];

// ---------------------------------------------------------------- encoding
function encodeVarint(value) {
  let cur = typeof value === 'bigint' ? value : BigInt(value);
  const out = [];
  while (cur > 0x7fn) {
    out.push(Number((cur & 0x7fn) | 0x80n));
    cur >>= 7n;
  }
  out.push(Number(cur));
  return Buffer.from(out);
}

function fieldVarint(fieldNo, value) {
  if (value === undefined || value === null || value === 0 || value === 0n || value === false) {
    return Buffer.alloc(0);
  }
  return Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(value)]);
}

function fieldString(fieldNo, value) {
  if (!value) return Buffer.alloc(0);
  const b = Buffer.from(String(value), 'utf8');
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(b.length), b]);
}

function encodeProposalRequest(id) {
  return fieldVarint(1, id);
}

function encodeProposalsRequest({ status = 0, voter = '', depositor = '' } = {}) {
  return Buffer.concat([
    fieldVarint(1, status),
    fieldString(2, voter),
    fieldString(3, depositor),
  ]);
}

function encodeVoteRequest(proposalId, voter) {
  return Buffer.concat([fieldVarint(1, proposalId), fieldString(2, voter)]);
}

function encodeProposalIdRequest(proposalId) {
  return fieldVarint(1, proposalId);
}

// ----------------------------------------------------------------- decoding
function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, offset: pos };
    shift += 7n;
    if (shift > 70n) throw new Error('protobuf varint too long');
  }
  throw new Error('truncated protobuf varint');
}

function parseFields(buf) {
  const fields = [];
  let offset = 0;
  while (offset < buf.length) {
    const tag = readVarint(buf, offset);
    offset = tag.offset;
    const fieldNo = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 0) {
      const v = readVarint(buf, offset);
      offset = v.offset;
      fields.push({ fieldNo, wireType, value: v.value });
    } else if (wireType === 2) {
      const len = readVarint(buf, offset);
      offset = len.offset;
      const length = Number(len.value);
      if (offset + length > buf.length) throw new Error('truncated protobuf message');
      fields.push({ fieldNo, wireType, value: buf.subarray(offset, offset + length) });
      offset += length;
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) throw new Error('truncated protobuf fixed64');
      fields.push({ fieldNo, wireType, value: buf.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) throw new Error('truncated protobuf fixed32');
      fields.push({ fieldNo, wireType, value: buf.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

function decodeTimestamp(buf) {
  if (!buf || buf.length === 0) return null;
  let seconds = 0n;
  let nanos = 0;
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1) seconds = f.value;
    if (f.fieldNo === 2) nanos = Number(f.value);
  }
  if (seconds === 0n && nanos === 0) return null;
  return new Date(Number(seconds) * 1000 + Math.floor(nanos / 1e6)).toISOString();
}

function decodeDuration(buf) {
  if (!buf || buf.length === 0) return null;
  let seconds = 0n;
  let nanos = 0;
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1) seconds = f.value;
    if (f.fieldNo === 2) nanos = Number(f.value);
  }
  if (nanos === 0) return `${seconds}s`;
  return `${(Number(seconds) + nanos / 1e9).toString()}s`;
}

function decodeCoin(buf) {
  let denom = '';
  let amount = '';
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1) denom = f.value.toString('utf8');
    if (f.fieldNo === 2) amount = f.value.toString('utf8');
  }
  return { denom, amount };
}

// cosmossdk.io/math.LegacyDec serializes on the gRPC wire as the raw
// 18-decimal atomics integer ("500000000000000000"), where the REST gateway
// (protojson) renders "0.500000000000000000". Normalize to the decimal form
// the rest of the API/UI already speaks.
function formatLegacyDec(raw) {
  if (raw === undefined || raw === null) return raw;
  const s = String(raw);
  if (s === '' || s.includes('.')) return s;
  if (!/^-?\d+$/.test(s)) return s;
  const neg = s.startsWith('-');
  const digits = (neg ? s.slice(1) : s).padStart(19, '0');
  const intPart = digits.slice(0, digits.length - 18);
  const fracPart = digits.slice(-18);
  return `${neg ? '-' : ''}${intPart}.${fracPart}`;
}

function decodeTallyResult(buf) {
  const tally = {
    yes_count: '0',
    abstain_count: '0',
    no_count: '0',
    no_with_veto_count: '0',
  };
  if (!buf) return tally;
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1) tally.yes_count = f.value.toString('utf8');
    if (f.fieldNo === 2) tally.abstain_count = f.value.toString('utf8');
    if (f.fieldNo === 3) tally.no_count = f.value.toString('utf8');
    if (f.fieldNo === 4) tally.no_with_veto_count = f.value.toString('utf8');
  }
  return tally;
}

function decodeAny(buf) {
  let typeUrl = '';
  let value = '';
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1) typeUrl = f.value.toString('utf8');
    if (f.fieldNo === 2) value = f.value.toString('base64');
  }
  return { type_url: typeUrl, value };
}

function decodeProposal(buf) {
  const proposal = {
    id: '0',
    messages: [],
    status: 'PROPOSAL_STATUS_UNSPECIFIED',
    final_tally_result: decodeTallyResult(null),
    submit_time: null,
    deposit_end_time: null,
    total_deposit: [],
    voting_start_time: null,
    voting_end_time: null,
    metadata: '',
    title: '',
    summary: '',
    proposer: '',
    expedited: false,
  };
  for (const f of parseFields(buf)) {
    switch (f.fieldNo) {
      case 1:
        proposal.id = f.value.toString();
        break;
      case 2:
        proposal.messages.push(decodeAny(f.value));
        break;
      case 3:
        proposal.status = STATUS_NAMES[Number(f.value)] || 'PROPOSAL_STATUS_UNSPECIFIED';
        break;
      case 4:
        proposal.final_tally_result = decodeTallyResult(f.value);
        break;
      case 5:
        proposal.submit_time = decodeTimestamp(f.value);
        break;
      case 6:
        proposal.deposit_end_time = decodeTimestamp(f.value);
        break;
      case 7:
        proposal.total_deposit.push(decodeCoin(f.value));
        break;
      case 8:
        proposal.voting_start_time = decodeTimestamp(f.value);
        break;
      case 9:
        proposal.voting_end_time = decodeTimestamp(f.value);
        break;
      case 10:
        proposal.metadata = f.value.toString('utf8');
        break;
      case 11:
        proposal.title = f.value.toString('utf8');
        break;
      case 12:
        proposal.summary = f.value.toString('utf8');
        break;
      case 13:
        proposal.proposer = f.value.toString('utf8');
        break;
      case 14:
        proposal.expedited = f.value !== 0n;
        break;
      default:
        break;
    }
  }
  return proposal;
}

function decodeWeightedVoteOption(buf) {
  let option = 'VOTE_OPTION_UNSPECIFIED';
  let weight = '';
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1) option = VOTE_OPTION_NAMES[Number(f.value)] || option;
    if (f.fieldNo === 2) weight = formatLegacyDec(f.value.toString('utf8'));
  }
  return { option, weight };
}

function decodeVote(buf) {
  const vote = { proposal_id: '0', voter: '', options: [], metadata: '' };
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1) vote.proposal_id = f.value.toString();
    if (f.fieldNo === 2) vote.voter = f.value.toString('utf8');
    if (f.fieldNo === 3) vote.options.push(decodeWeightedVoteOption(f.value));
    if (f.fieldNo === 4) vote.metadata = f.value.toString('utf8');
  }
  return vote;
}

function decodeParams(buf) {
  const params = {
    min_deposit: [],
    voting_period: null,
    threshold: '',
    veto_threshold: '',
    quorum: '',
  };
  if (!buf) return params;
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1) params.min_deposit.push(decodeCoin(f.value));
    if (f.fieldNo === 2) params.voting_period = decodeDuration(f.value);
    if (f.fieldNo === 3) params.threshold = formatLegacyDec(f.value.toString('utf8'));
    if (f.fieldNo === 4) params.veto_threshold = formatLegacyDec(f.value.toString('utf8'));
    if (f.fieldNo === 5) params.quorum = formatLegacyDec(f.value.toString('utf8'));
  }
  return params;
}

function decodePagination(buf) {
  const pagination = {};
  if (!buf) return pagination;
  for (const f of parseFields(buf)) {
    if (f.fieldNo === 1 && f.value.length) pagination.next_key = f.value.toString('base64');
    if (f.fieldNo === 2) pagination.total = f.value.toString();
  }
  return pagination;
}

function firstField(buf, fieldNo) {
  return parseFields(buf).find((f) => f.fieldNo === fieldNo) || null;
}

// ----------------------------------------------------------------- transport
function grpcUnary(methodPath, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const endpoint = String(config.chain.grpc || 'http://127.0.0.1:9099').replace(/\/$/, '');
    const url = /^https?:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`;
    const client = http2.connect(url);
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.close(); } catch { /* already closed */ }
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => {
      const err = new Error(`governance gRPC timeout after ${timeoutMs}ms`);
      err.code = 'GRPC_TIMEOUT';
      finish(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    client.on('error', (err) => finish(err));

    const req = client.request({
      ':method': 'POST',
      ':path': `${SERVICE}/${methodPath}`,
      'content-type': 'application/grpc',
      te: 'trailers',
    });
    let headers = {};
    let trailers = {};
    const chunks = [];
    req.on('response', (h) => { headers = h; });
    req.on('trailers', (t) => { trailers = t; });
    req.on('data', (c) => chunks.push(c));
    req.on('error', (err) => finish(err));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const status = trailers['grpc-status'] ?? headers['grpc-status'] ?? '0';
      const message = trailers['grpc-message'] ?? headers['grpc-message'] ?? '';
      if (String(status) !== '0') {
        const err = new Error(message || `gRPC status ${status}`);
        err.code = 'GRPC_STATUS';
        err.grpcStatus = Number(status);
        return finish(err);
      }
      const parts = [];
      let offset = 0;
      while (offset + 5 <= body.length) {
        const length = body.readUInt32BE(offset + 1);
        const start = offset + 5;
        if (start + length > body.length) break;
        parts.push(body.subarray(start, start + length));
        offset = start + length;
      }
      finish(null, Buffer.concat(parts));
    });

    const frame = Buffer.alloc(5 + payload.length);
    frame[0] = 0;
    frame.writeUInt32BE(payload.length, 1);
    Buffer.from(payload).copy(frame, 5);
    req.end(frame);
  });
}

function statusToEnum(status) {
  if (status === undefined || status === null || status === '') return 0;
  if (typeof status === 'number') return status;
  const raw = String(status).trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const key = raw.toLowerCase();
  const map = {
    deposit: 1,
    deposit_period: 1,
    proposal_status_deposit_period: 1,
    active: 2,
    voting: 2,
    voting_period: 2,
    proposal_status_voting_period: 2,
    passed: 3,
    proposal_status_passed: 3,
    rejected: 4,
    proposal_status_rejected: 4,
    failed: 5,
    proposal_status_failed: 5,
  };
  return map[key] || 0;
}

function createCustomGovernanceClient(transport = grpcUnary) {
  async function call(method, payload) {
    return transport(method, payload);
  }

  async function getProposal(id) {
    try {
      const res = await call('Proposal', encodeProposalRequest(id));
      const field = firstField(res, 1);
      return field ? decodeProposal(field.value) : null;
    } catch (e) {
      if (e.grpcStatus === 5) return null;
      throw e;
    }
  }

  async function listProposals({ status, voter = '', depositor = '' } = {}) {
    const res = await call('Proposals', encodeProposalsRequest({
      status: statusToEnum(status),
      voter,
      depositor,
    }));
    const proposals = [];
    let pagination = {};
    for (const f of parseFields(res)) {
      if (f.fieldNo === 1) proposals.push(decodeProposal(f.value));
      if (f.fieldNo === 2) pagination = decodePagination(f.value);
    }
    return { proposals, pagination };
  }

  async function getTally(proposalId) {
    try {
      const res = await call('TallyResult', encodeProposalIdRequest(proposalId));
      const field = firstField(res, 1);
      return field ? decodeTallyResult(field.value) : null;
    } catch (e) {
      if (e.grpcStatus === 5) return null;
      throw e;
    }
  }

  async function getVote(proposalId, voter) {
    try {
      const res = await call('Vote', encodeVoteRequest(proposalId, voter));
      const field = firstField(res, 1);
      return field ? decodeVote(field.value) : null;
    } catch (e) {
      if (e.grpcStatus === 5) return null;
      throw e;
    }
  }

  async function getParams() {
    const res = await call('Params', Buffer.alloc(0));
    const field = firstField(res, 1);
    return field ? decodeParams(field.value) : null;
  }

  return { getProposal, listProposals, getTally, getVote, getParams };
}

const defaultClient = createCustomGovernanceClient();

module.exports = {
  ...defaultClient,
  createCustomGovernanceClient,
  grpcUnary,
  statusToEnum,
  encodeProposalRequest,
  encodeProposalsRequest,
  encodeVoteRequest,
  encodeProposalIdRequest,
  decodeProposal,
  decodeTallyResult,
  decodeVote,
  decodeParams,
  decodeTimestamp,
  decodeDuration,
  formatLegacyDec,
  STATUS_NAMES,
  VOTE_OPTION_NAMES,
};
