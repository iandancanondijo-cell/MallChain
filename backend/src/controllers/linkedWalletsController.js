const logger = require('../utils/logger');
const LinkedWallet = require('../models/LinkedWallet');
const User = require('../models/user');
const { blindIndex, decryptField } = require('../utils/fieldEncryption');
const { validateWalletLinkProof } = require('./authController');
const walletLinkAuthorizationService = require('../services/walletLinkAuthorizationService');
const getRedis = require('../mallwallet/queue/redis');

const MAX_ADDITIONAL_WALLETS = 5;
const ADR036_CONSUMED_TTL_SECONDS = 60 * 60;

function decodeWalletAddress(address) {
  const { bech32 } = require('bech32');
  try {
    const decoded = bech32.decode(String(address || ''));
    if (decoded.prefix !== 'mall' || bech32.fromWords(decoded.words).length !== 20) return false;
    return true;
  } catch {
    return false;
  }
}

function shape(doc) {
  return {
    address: decryptField(doc.address),
    label: doc.label || '',
    linkedAt: doc.linkedAt || null,
  };
}

exports.list = async (req, res) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId).select('walletAddress walletLinkedAt').lean();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const rows = await LinkedWallet.find({ userId }).sort({ linkedAt: 1 }).lean();
    const primaryAddress = user.walletAddress ? decryptField(user.walletAddress) : null;

    return res.json({
      primary: primaryAddress ? { address: primaryAddress, linkedAt: user.walletLinkedAt || null } : null,
      wallets: rows.map(shape),
      limit: MAX_ADDITIONAL_WALLETS,
    });
  } catch (error) {
    logger.error('linkedWallets', 'error listing linked wallets', error);
    return res.status(500).json({ error: 'Failed to load linked wallets' });
  }
};

exports.add = async (req, res) => {
  try {
    let proof;
    try {
      proof = validateWalletLinkProof(req.body || {});
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const { address } = proof;
    const userId = req.user._id;
    const label = String((req.body && req.body.label) || '').trim().slice(0, 40);

    if (process.env.TEST_MODE !== 'true') {
      const sigKey = `adr036_consumed:linked:${Buffer.from(String(proof.signature || '').slice(0, 128)).toString('base64')}`;
      let rds;
      try {
        rds = getRedis();
        const fresh = await rds.set(sigKey, '1', 'EX', ADR036_CONSUMED_TTL_SECONDS, 'NX');
        if (fresh === null) {
          return res.status(401).json({ error: 'signature already used — please sign a fresh message' });
        }
      } catch (_) {
        /* Redis unavailable — timestamp freshness and chain replay still bound the proof */
      } finally {
        if (rds) rds.quit().catch(() => {});
      }
    }

    const user = await User.findById(userId).select('walletAddress').lean();
    if (!user) return res.status(401).json({ error: 'user not found' });
    const primaryAddress = user.walletAddress ? decryptField(user.walletAddress) : null;
    if (primaryAddress === address) {
      return res.status(400).json({ error: 'address_already_primary', message: 'This address is already your primary wallet.' });
    }

    const blind = blindIndex(address);
    const existing = await LinkedWallet.findOne({ address_blind: blind }).lean();
    if (existing && String(existing.userId) === String(userId)) {
      return res.json({ ok: true, alreadyLinked: true, wallet: shape(existing) });
    }

    const primaryOwner = existing ? null : await User.findOne({ walletAddress_blind: blind }).select('_id').lean();
    const ownerUserId = existing ? String(existing.userId) : primaryOwner ? String(primaryOwner._id) : null;
    if (ownerUserId && ownerUserId !== String(userId)) {
      try {
        await walletLinkAuthorizationService.consumeWalletLinkAuthorization({
          requester: req.user,
          proof,
          challengeId: req.body && req.body.challengeId,
          approvalToken: req.body && req.body.approvalToken,
        });
      } catch (error) {
        return res.status(error.status || 500).json({
          error: error.code || 'wallet_link_authorization_failed',
          message: error.message,
          details: error.details,
        });
      }
    }

    const count = await LinkedWallet.countDocuments({ userId });
    if (count >= MAX_ADDITIONAL_WALLETS && !existing) {
      return res.status(409).json({
        error: 'wallet_limit_reached',
        message: `An account can link up to ${MAX_ADDITIONAL_WALLETS} additional wallets. Remove one before adding another.`,
      });
    }

    let doc;
    if (existing) {
      doc = await LinkedWallet.findOneAndUpdate(
        { _id: existing._id },
        { $set: { userId, label, linkedAt: new Date() } },
        { new: true }
      );
    } else {
      doc = await LinkedWallet.create({ userId, address, label });
    }

    return res.status(201).json({ ok: true, wallet: shape(doc) });
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(409).json({ error: 'wallet_link_conflict', message: 'This wallet is already linked to an account.' });
    }
    logger.error('linkedWallets', 'error adding linked wallet', error);
    return res.status(500).json({ error: 'Failed to link wallet' });
  }
};

exports.remove = async (req, res) => {
  try {
    const address = String((req.params && req.params.address) || '').trim();
    if (!decodeWalletAddress(address)) {
      return res.status(400).json({ error: 'invalid address' });
    }
    const userId = req.user._id;
    const user = await User.findById(userId).select('walletAddress').lean();
    if (!user) return res.status(404).json({ error: 'User not found' });
    const primaryAddress = user.walletAddress ? decryptField(user.walletAddress) : null;
    if (primaryAddress === address) {
      return res.status(400).json({ error: 'cannot_remove_primary_wallet' });
    }

    const deleted = await LinkedWallet.findOneAndDelete({ userId, address_blind: blindIndex(address) });
    if (!deleted) return res.status(404).json({ error: 'wallet_not_linked' });
    return res.json({ ok: true, address });
  } catch (error) {
    logger.error('linkedWallets', 'error removing linked wallet', error);
    return res.status(500).json({ error: 'Failed to remove linked wallet' });
  }
};
