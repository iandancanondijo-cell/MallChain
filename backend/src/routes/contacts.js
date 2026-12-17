const express = require('express');
const mongoose = require('mongoose');
const { bech32 } = require('bech32');
const auth = require('../middleware/auth');
const Contact = require('../models/Contact');
const User = require('../models/user');
const UserSettings = require('../models/UserSettings');
const { createLimiter } = require('../middleware/rateLimiter');
const { encryptField, decryptField, blindIndex } = require('../utils/fieldEncryption');
const logger = require('../utils/logger');

const router = express.Router();
const MAX_CONTACTS = 500;
const NETWORKS = new Set(['mainnet', 'devnet', 'testnet']);
const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

router.use(auth);

// Phone-number resolution is enumerable by design, so it gets its own tighter
// per-account budget instead of sharing the contact list's generous one.
const resolveLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { ok: false, error: 'Too many phone lookups. Please try again later.' },
});

function normalizeAddress(value) {
  if (typeof value !== 'string') return null;
  const address = value.trim().toLowerCase();
  let decoded;
  try { decoded = bech32.decode(address); } catch { return null; }
  if (decoded.prefix !== 'mall' || bech32.fromWords(decoded.words).length !== 20) return null;
  return address;
}

function normalizeLabel(value) {
  if (typeof value !== 'string') return null;
  const label = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return label && label.length <= 50 ? label : null;
}

function validateContact(body) {
  const address = normalizeAddress(body?.address);
  const label = normalizeLabel(body?.label);
  const network = body?.network || 'mainnet';
  if (!label) return { error: 'Label is required and must be at most 50 characters' };
  if (!address) return { error: 'Invalid Mallchain wallet address' };
  if (!NETWORKS.has(network)) return { error: 'Network must be mainnet, devnet, or testnet' };
  return { value: { address, label, network } };
}

function serialize(contact) {
  return {
    id: String(contact._id),
    label: decryptField(contact.label),
    address: decryptField(contact.address),
    network: contact.network,
    createdAt: new Date(contact.createdAt).getTime(),
    updatedAt: new Date(contact.updatedAt).getTime(),
  };
}

function fail(res, status, error) {
  return res.status(status).json({ ok: false, error });
}

router.get('/', async (req, res) => {
  try {
    const contacts = await Contact.find({ userId: req.user._id }).select('+label +address').sort({ createdAt: 1, _id: 1 }).limit(MAX_CONTACTS);
    res.json({ ok: true, data: contacts.map(serialize) });
  } catch (error) {
    logger.error('contacts', 'list failed', error);
    return fail(res, 500, 'Could not load contacts');
  }
});

// Resolve a verified, opt-in phone number to a payable wallet address.
//
// This is the human-addressing path for "pay by phone number": the recipient
// must have verified the number in Settings AND switched on phonePaymentsEnabled,
// so no account is discoverable by phone unless it chose to be. Ambiguous
// numbers (two opt-in accounts sharing one phone) are refused rather than
// guessed between. Exact match only; the number itself is never echoed back.
router.get('/resolve', resolveLimiter, async (req, res) => {
  try {
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!E164_PATTERN.test(phone)) {
      return fail(res, 400, 'Phone number must be in E.164 format (e.g. +254712345678)');
    }

    const matches = await UserSettings.find({
      'contactInfo.phoneNumber': phone,
      'contactInfo.phoneVerified': true,
      'contactInfo.phonePaymentsEnabled': true,
    }).select('userId').limit(2).lean();

    if (matches.length === 0) {
      return fail(res, 404, 'No Mallchain account accepts payments at this phone number');
    }
    if (matches.length > 1) {
      return fail(res, 409, 'This phone number matches more than one account; use a wallet address instead');
    }

    const user = await User.findById(matches[0].userId);
    if (!user || user.banned || user.erasedAt) {
      return fail(res, 404, 'No Mallchain account accepts payments at this phone number');
    }
    const plain = typeof User.decryptUserPii === 'function' ? User.decryptUserPii(user) : user;
    const address = normalizeAddress(decryptField(plain.walletAddress));
    if (!address) {
      return fail(res, 404, 'This account has no usable wallet address');
    }

    return res.json({ ok: true, data: { address } });
  } catch (error) {
    logger.error('contacts', 'resolve failed', error);
    return fail(res, 500, 'Could not resolve phone number');
  }
});

router.post('/', async (req, res) => {  try {
    const parsed = validateContact(req.body);
    if (parsed.error) return fail(res, 400, parsed.error);
    if (await Contact.countDocuments({ userId: req.user._id }) >= MAX_CONTACTS) {
      return fail(res, 400, `Contacts are limited to ${MAX_CONTACTS} entries`);
    }
    const contact = await Contact.create({
      userId: req.user._id,
      label: encryptField(parsed.value.label),
      address: encryptField(parsed.value.address),
      addressIndex: blindIndex(parsed.value.address),
      network: parsed.value.network,
    });
    return res.status(201).json({ ok: true, data: serialize(contact) });
  } catch (error) {
    if (error.code === 11000) return fail(res, 409, 'This address already exists in your contacts');
    logger.error('contacts', 'create failed', error);
    return fail(res, 500, 'Could not save contact');
  }
});

// Idempotent migration of the former browser-only address book. A retry after
// a partial failure skips entries already imported, so the client never has
// to erase its backup until the server confirms the whole import.
router.post('/import', async (req, res) => {
  try {
    if (!Array.isArray(req.body?.contacts) || req.body.contacts.length > MAX_CONTACTS) {
      return fail(res, 400, `contacts must be an array of at most ${MAX_CONTACTS} entries`);
    }
    const seen = new Set();
    const operations = [];
    for (const raw of req.body.contacts) {
      const parsed = validateContact(raw);
      if (parsed.error) return fail(res, 400, parsed.error);
      if (seen.has(parsed.value.address)) continue;
      seen.add(parsed.value.address);
      operations.push({
        updateOne: {
          filter: { userId: req.user._id, addressIndex: blindIndex(parsed.value.address) },
          update: {
            $setOnInsert: {
              userId: req.user._id,
              label: encryptField(parsed.value.label),
              address: encryptField(parsed.value.address),
              addressIndex: blindIndex(parsed.value.address),
              network: parsed.value.network,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          },
          upsert: true,
        },
      });
    }
    const [existingCount, existing] = await Promise.all([
      Contact.countDocuments({ userId: req.user._id }),
      Contact.find({ userId: req.user._id }).select('addressIndex'),
    ]);
    const existingAddresses = new Set(existing.map((contact) => String(contact.addressIndex)));
    const newOperations = operations.filter(
      (operation) => !existingAddresses.has(operation.updateOne.filter.addressIndex)
    );
    if (existingCount + newOperations.length > MAX_CONTACTS) {
      return fail(res, 400, `Contacts are limited to ${MAX_CONTACTS} entries`);
    }
    if (newOperations.length) await Contact.bulkWrite(newOperations, { ordered: false });
    const contacts = await Contact.find({ userId: req.user._id }).select('+label +address').sort({ createdAt: 1, _id: 1 });
    res.json({ ok: true, data: contacts.map(serialize) });
  } catch (error) {
    logger.error('contacts', 'import failed', error);
    return fail(res, 500, 'Could not import contacts');
  }
});

router.put('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, 'Contact not found');
    const parsed = validateContact(req.body);
    if (parsed.error) return fail(res, 400, parsed.error);
    const contact = await Contact.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id },
      {
        label: encryptField(parsed.value.label),
        address: encryptField(parsed.value.address),
        addressIndex: blindIndex(parsed.value.address),
        network: parsed.value.network,
        updatedAt: new Date(),
      },
      { new: true, runValidators: true }
    ).select('+label +address');
    if (!contact) return fail(res, 404, 'Contact not found');
    res.json({ ok: true, data: serialize(contact) });
  } catch (error) {
    if (error.code === 11000) return fail(res, 409, 'This address already exists in your contacts');
    logger.error('contacts', 'update failed', error);
    return fail(res, 500, 'Could not update contact');
  }
});

router.delete('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, 'Contact not found');
    const result = await Contact.deleteOne({ _id: req.params.id, userId: req.user._id });
    if (!result.deletedCount) return fail(res, 404, 'Contact not found');
    res.json({ ok: true, data: { removed: true } });
  } catch (error) {
    logger.error('contacts', 'delete failed', error);
    return fail(res, 500, 'Could not delete contact');
  }
});

module.exports = router;
