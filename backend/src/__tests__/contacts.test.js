const request = require('supertest');
const express = require('express');
const { bech32 } = require('bech32');

const docs = [];
let mockNextId = 1;

jest.mock('../models/Contact', () => {
  const matches = (doc, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === 'userId' || key === '_id') return String(doc[key]) === String(value);
    return doc[key] === value;
  });
  return {
    find: jest.fn((filter) => {
      let result = docs.filter((doc) => matches(doc, filter));
      const chain = {
        sort: () => chain,
        limit: (max) => { result = result.slice(0, max); return Promise.resolve(result); },
        select: (projection) => projection === '+label +address' ? chain : Promise.resolve(result.map((doc) => ({ ...doc, label: undefined, address: undefined }))),
        then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
      };
      return chain;
    }),
    countDocuments: jest.fn((filter) => Promise.resolve(docs.filter((doc) => matches(doc, filter)).length)),
    create: jest.fn(async (input) => {
      if (docs.some((doc) => doc.userId === input.userId && doc.addressIndex === input.addressIndex)) {
        const error = new Error('duplicate'); error.code = 11000; throw error;
      }
      const doc = { ...input, _id: String(mockNextId++).padStart(24, '0'), createdAt: new Date(), updatedAt: new Date() };
      docs.push(doc); return doc;
    }),
    findOneAndUpdate: jest.fn((filter, update) => {
      const doc = docs.find((entry) => matches(entry, filter));
      if (!doc) return { select: () => Promise.resolve(null) };
      if (docs.some((entry) => entry !== doc && entry.userId === doc.userId && entry.addressIndex === update.addressIndex)) {
        const error = new Error('duplicate'); error.code = 11000; throw error;
      }
      Object.assign(doc, update);
      const chain = {
        select: (projection) => projection === '+label +address' ? chain : Promise.resolve({ ...doc, label: undefined, address: undefined }),
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      };
      return chain;
    }),
    deleteOne: jest.fn(async (filter) => {
      const index = docs.findIndex((doc) => matches(doc, filter));
      if (index >= 0) docs.splice(index, 1);
      return { deletedCount: index >= 0 ? 1 : 0 };
    }),
    bulkWrite: jest.fn(async (operations) => {
      for (const operation of operations) {
        const { filter, update } = operation.updateOne;
        if (!docs.some((doc) => matches(doc, filter))) docs.push({ ...update.$setOnInsert, _id: String(mockNextId++).padStart(24, '0') });
      }
    }),
  };
});

jest.mock('../middleware/auth', () => (req, _res, next) => {
  req.user = { _id: req.headers['x-test-user'] || 'user1' };
  next();
});

jest.mock('../models/UserSettings', () => ({
  find: jest.fn(),
}));

jest.mock('../models/user', () => ({
  findById: jest.fn(),
}));

const Contact = require('../models/Contact');
const UserSettings = require('../models/UserSettings');
const User = require('../models/user');
const routes = require('../routes/contacts');
const { decryptField } = require('../utils/fieldEncryption');

function settingsLookup(rows) {
  return {
    select: () => ({
      limit: () => ({
        lean: () => Promise.resolve(rows),
      }),
    }),
  };
}

function address(byte) {
  return bech32.encode('mall', bech32.toWords(Buffer.alloc(20, byte)));
}
const ALICE = address(1);
const BOB = address(2);

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/contacts', routes);
  return instance;
}

describe('private contacts API', () => {
  beforeEach(() => {
    docs.length = 0;
    mockNextId = 1;
    jest.clearAllMocks();
  });

  test('CRUD works and storage contains ciphertext, not labels or addresses', async () => {
    const created = await request(app()).post('/api/contacts').send({ label: 'Grace', address: ALICE.toUpperCase(), network: 'mainnet' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ label: 'Grace', address: ALICE });
    expect(docs[0].label).toMatch(/^v1:/);
    expect(docs[0].address).toMatch(/^v1:/);
    expect(JSON.stringify(docs[0])).not.toContain('Grace');
    expect(JSON.stringify(docs[0])).not.toContain(ALICE);
    expect(decryptField(docs[0].label)).toBe('Grace');

    const list = await request(app()).get('/api/contacts');
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ label: 'Grace', address: ALICE });
    const updated = await request(app()).put(`/api/contacts/${created.body.data.id}`).send({ label: 'Grace W.', address: BOB });
    expect(updated.status).toBe(200);
    expect(updated.body.data.label).toBe('Grace W.');

    const deleted = await request(app()).delete(`/api/contacts/${created.body.data.id}`);
    expect(deleted.status).toBe(200);
    expect(docs).toHaveLength(0);
  });

  test('rejects malformed addresses, bad labels, networks, and duplicates case-insensitively', async () => {
    const server = app();
    expect((await request(server).post('/api/contacts').send({ label: 'Bad', address: 'mall1nope' })).status).toBe(400);
    expect((await request(server).post('/api/contacts').send({ label: ' ', address: ALICE })).status).toBe(400);
    expect((await request(server).post('/api/contacts').send({ label: 'Bad', address: ALICE, network: 'other' })).status).toBe(400);
    expect((await request(server).post('/api/contacts').send({ label: 'Alice', address: ALICE })).status).toBe(201);
    expect((await request(server).post('/api/contacts').send({ label: 'Again', address: ALICE.toUpperCase() })).status).toBe(409);
  });

  test('another account cannot list, edit, or delete a contact', async () => {
    const created = await request(app()).post('/api/contacts').send({ label: 'Private', address: ALICE });
    const id = created.body.data.id;
    expect((await request(app()).get('/api/contacts').set('x-test-user', 'user2')).body.data).toEqual([]);
    expect((await request(app()).put(`/api/contacts/${id}`).set('x-test-user', 'user2').send({ label: 'Stolen', address: BOB })).status).toBe(404);
    expect((await request(app()).delete(`/api/contacts/${id}`).set('x-test-user', 'user2')).status).toBe(404);
    expect((await request(app()).delete(`/api/contacts/${id}`)).status).toBe(200);
  });

  test('import is idempotent and validates the whole batch first', async () => {
    const server = app();
    const payload = { contacts: [{ label: 'Alice', address: ALICE }, { label: 'Duplicate', address: ALICE }, { label: 'Bob', address: BOB }] };
    const first = await request(server).post('/api/contacts/import').send(payload);
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(2);
    const second = await request(server).post('/api/contacts/import').send(payload);
    expect(second.body.data).toHaveLength(2);
    const invalid = await request(server).post('/api/contacts/import').send({ contacts: [{ label: 'New', address: address(3) }, { label: 'Bad', address: 'x' }] });
    expect(invalid.status).toBe(400);
    expect(docs).toHaveLength(2);
  });

  test('import rejects only new entries that would exceed the contact limit', async () => {
    const server = app();
    await request(server).post('/api/contacts/import').send({ contacts: [{ label: 'Alice', address: ALICE }] });
    Contact.countDocuments.mockResolvedValueOnce(500);
    const atLimit = await request(server).post('/api/contacts/import').send({ contacts: [{ label: 'Alice again', address: ALICE }] });
    expect(atLimit.status).toBe(200);
    expect(atLimit.body.data).toHaveLength(1);
    expect(Contact.bulkWrite).toHaveBeenCalledTimes(1);

    Contact.countDocuments.mockResolvedValueOnce(499);
    const overflow = await request(server).post('/api/contacts/import').send({
      contacts: [{ label: 'Bob', address: BOB }, { label: 'Carol', address: address(3) }],
    });
    expect(overflow.status).toBe(400);
    expect(overflow.body.error).toContain('limited to 500');
    expect(docs).toHaveLength(1);
  });

  test('rejects non-object ids without a database write', async () => {
    expect((await request(app()).put('/api/contacts/nope').send({ label: 'A', address: ALICE })).status).toBe(404);
    expect(Contact.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('resolve maps a verified opt-in phone number to its wallet address', async () => {
    UserSettings.find.mockReturnValue(settingsLookup([{ userId: 'u1' }]));
    User.findById.mockResolvedValue({ _id: 'u1', walletAddress: ALICE });

    const res = await request(app()).get('/api/contacts/resolve?phone=%2B254712345678');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, data: { address: ALICE } });
    expect(UserSettings.find).toHaveBeenCalledWith({
      'contactInfo.phoneNumber': '+254712345678',
      'contactInfo.phoneVerified': true,
      'contactInfo.phonePaymentsEnabled': true,
    });
  });

  test('resolve returns 404 when no account opted in for that phone', async () => {
    UserSettings.find.mockReturnValue(settingsLookup([]));
    const res = await request(app()).get('/api/contacts/resolve?phone=%2B254712345678');
    expect(res.status).toBe(404);
    expect(User.findById).not.toHaveBeenCalled();
  });

  test('resolve refuses ambiguous numbers and invalid formats', async () => {
    const server = app();
    expect((await request(server).get('/api/contacts/resolve?phone=0712345678')).status).toBe(400);

    UserSettings.find.mockReturnValue(settingsLookup([{ userId: 'u1' }, { userId: 'u2' }]));
    const ambiguous = await request(server).get('/api/contacts/resolve?phone=%2B254712345678');
    expect(ambiguous.status).toBe(409);
    expect(User.findById).not.toHaveBeenCalled();
  });

  test('resolve hides banned accounts and accounts without a wallet', async () => {
    const server = app();
    UserSettings.find.mockReturnValue(settingsLookup([{ userId: 'u1' }]));
    User.findById.mockResolvedValue({ _id: 'u1', banned: true, walletAddress: ALICE });
    expect((await request(server).get('/api/contacts/resolve?phone=%2B254712345678')).status).toBe(404);

    User.findById.mockResolvedValue({ _id: 'u1', walletAddress: null });
    expect((await request(server).get('/api/contacts/resolve?phone=%2B254712345678')).status).toBe(404);
  });
});
