const express = require('express');
const router = express.Router();
const axios = require('axios');
const Campaign = require('../models/Campaign');
const MarketplaceListing = require('../models/MarketplaceListing');
const CommunityPost = require('../models/CommunityPost');
const EduResource = require('../models/EduResource');
const explorer = require('../services/explorerService');
const { config } = require('../config');
const { preventNoSQLInjection } = require('../middleware/inputValidation');

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// GET /api/search?q=... — federated lookup across blocks, txs, validators,
// campaigns, marketplace listings, community posts and EDU resources.
// Query shape decides which lookups even run: a bare integer only tries a block
// height, a 64-hex string only tries a tx hash, everything else is treated as a
// free-text match against validator monikers, campaign title/description/platform,
// active marketplace listings, published community posts and published EDU
// resources.
router.get('/', preventNoSQLInjection, async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (!q) {
    return res.json({
      ok: true,
      query: q,
      blocks: [],
      txs: [],
      validators: [],
      campaigns: [],
      listings: [],
      posts: [],
      eduResources: [],
    });
  }

  const results = {
    blocks: [],
    txs: [],
    validators: [],
    campaigns: [],
    listings: [],
    posts: [],
    eduResources: [],
  };
  const tasks = [];
  const escaped = escapeRegex(q);

  if (/^\d+$/.test(q)) {
    tasks.push(
      explorer
        .getBlock(q)
        .then((data) => {
          if (data) results.blocks.push(data);
        })
        .catch(() => {})
    );
  }

  if (/^[0-9A-Fa-f]{64}$/.test(q)) {
    tasks.push(
      explorer
        .getTransaction(q)
        .then((data) => {
          if (data) results.txs.push(data);
        })
        .catch(() => {})
    );
  }

  tasks.push(
    axios
      .get(
        `${config.chain.rest.replace(/\/$/, '')}/cosmos/staking/v1beta1/validators?status=BOND_STATUS_BONDED&pagination.limit=100`,
        { timeout: 5000 }
      )
      .then((response) => {
        const validators = response.data?.validators || [];
        const lowerQ = q.toLowerCase();
        for (const v of validators) {
          const moniker = v.description?.moniker || '';
          if (v.operator_address === q || moniker.toLowerCase().includes(lowerQ)) {
            results.validators.push({
              operatorAddress: v.operator_address,
              name: moniker || v.operator_address,
              commission: Math.round(parseFloat(v.commission?.commission_rates?.rate || '0') * 10000) / 100,
              status: v.status,
            });
          }
        }
      })
      .catch(() => {})
  );

  tasks.push(
    Campaign.find({
      status: 'active',
      $or: [
        { title: { $regex: escaped, $options: 'i' } },
        { description: { $regex: escaped, $options: 'i' } },
        { platform: { $regex: escaped, $options: 'i' } },
      ],
    })
      .limit(20)
      .lean()
      .then((campaigns) => {
        results.campaigns = campaigns.map((c) => ({
          id: c._id,
          title: c.title,
          description: c.description,
          platform: c.platform,
          rate_per_task: c.rate_per_task,
          budget_remaining: c.budget_remaining,
        }));
      })
      .catch(() => {})
  );

  tasks.push(
    MarketplaceListing.find({
      status: 'active',
      $or: [
        { title: { $regex: escaped, $options: 'i' } },
        { description: { $regex: escaped, $options: 'i' } },
        { tags: { $regex: escaped, $options: 'i' } },
      ],
    })
      .limit(10)
      .lean()
      .then((listings) => {
        results.listings = (listings || []).map((l) => ({
          id: String(l._id),
          title: l.title,
          description: l.description || '',
          category: l.category,
          kind: l.kind || 'product',
          price: l.price ?? null,
          sellerName: l.sellerName || '',
          createdAt: l.createdAt,
        }));
      })
      .catch(() => {})
  );

  tasks.push(
    CommunityPost.find({
      removed: false,
      status: { $nin: ['pending', 'rejected'] },
      parentId: null,
      text: { $regex: escaped, $options: 'i' },
    })
      .limit(10)
      .lean()
      .then((posts) => {
        results.posts = (posts || []).map((p) => ({
          id: String(p._id),
          text: p.text || '',
          authorId: p.authorId ? String(p.authorId) : '',
          createdAt: p.createdAt,
        }));
      })
      .catch(() => {})
  );

  tasks.push(
    EduResource.find({
      status: 'published',
      $or: [
        { title: { $regex: escaped, $options: 'i' } },
        { description: { $regex: escaped, $options: 'i' } },
        { authorName: { $regex: escaped, $options: 'i' } },
      ],
    })
      .limit(10)
      .lean()
      .then((resources) => {
        results.eduResources = (resources || []).map((r) => ({
          id: String(r._id),
          title: r.title,
          description: r.description || '',
          category: r.category,
          authorName: r.authorName || '',
          createdAt: r.createdAt,
        }));
      })
      .catch(() => {})
  );

  await Promise.all(tasks);
  return res.json({ ok: true, query: q, ...results });
});

module.exports = router;
