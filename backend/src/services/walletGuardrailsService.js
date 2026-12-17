/**
 * Wallet guardrails service — partitioned wallet buckets, pre-sign impact
 * checks, 24-hour cooling-off holds, panic freeze, recurring obligations,
 * and the 0–100 financial health score.
 *
 * Honest scope: this layer is enforced by the backend send relay and the app
 * UI. The MLCNS itself stays in the on-chain wallet (no x/vault module, no
 * consensus-level lock); a held transfer is a signed tx stored off-chain and
 * broadcast after the 24-hour cooling-off window by jobs/heldTransferReleaseJob.
 */
const WalletGuard = require('../models/WalletGuard');
const HeldTransfer = require('../models/HeldTransfer');
const mallcoinService = require('./mallcoinService');
const logger = require('../utils/logger');

const SPLIT_KEYS = ['essentials', 'savings', 'safeToSpend'];
const DEFAULT_SPLIT = { essentials: 50, savings: 15, safeToSpend: 35 };
const COOLING_OFF_HOURS = 24;
const FREEZE_CHOICES_HOURS = [24, 168, 720];
const RAPID_WINDOW_MS = 10 * 60 * 1000;
const RAPID_SENDS_THRESHOLD = 3;
const LARGE_SHARE_RATIO = 0.5;
const MAX_OBLIGATIONS = 20;
const RECENT_SENDS_LIMIT = 50;
const ADDRESS_RE = /^mall1[a-z0-9]{38,58}$/;

class GuardError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
    this.status = status;
  }
}

function round6(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0;
}

function round2(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function round1(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

function ownerKeyFor(userId, walletAddress) {
  return `${userId ? String(userId) : 'anon'}:${String(walletAddress || '').toLowerCase()}`;
}

function normalizeSplit(input) {
  if (!input || typeof input !== 'object') {
    return { error: 'A split with essentials, savings and safeToSpend is required.' };
  }
  const split = {};
  for (const key of SPLIT_KEYS) {
    const value = Number(input[key]);
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      return { error: `${key} must be a number between 0 and 100.` };
    }
    split[key] = value;
  }
  const sum = round6(split.essentials + split.savings + split.safeToSpend);
  if (Math.abs(sum - 100) > 0.01) {
    return { error: 'Essentials, Savings and Safe-to-Spend percentages must add up to 100.' };
  }
  return { split };
}

function storedSplit(doc) {
  const raw = doc?.split || {};
  const normalized = normalizeSplit(raw);
  return normalized.split || { ...DEFAULT_SPLIT };
}

function splitAmount(amount, split) {
  const total = round6(Math.max(0, Number(amount) || 0));
  const use = split || DEFAULT_SPLIT;
  const essentials = round6((total * Number(use.essentials || 0)) / 100);
  const savings = round6((total * Number(use.savings || 0)) / 100);
  const safeToSpend = round6(Math.max(0, total - essentials - savings));
  return { essentials, savings, safeToSpend };
}

function sanitizeObligations(list) {
  if (!Array.isArray(list)) {
    return { error: 'obligations must be an array.' };
  }
  if (list.length > MAX_OBLIGATIONS) {
    return { error: `At most ${MAX_OBLIGATIONS} recurring obligations can be logged.` };
  }
  const cleaned = [];
  for (const item of list) {
    const label = String(item?.label ?? '').trim().slice(0, 60);
    const amountKes = Number(item?.amountKes);
    const dueDay = item?.dueDay === undefined || item?.dueDay === null ? 1 : Number(item.dueDay);
    if (!label) return { error: 'Each obligation needs a label (e.g. Rent).' };
    if (!Number.isFinite(amountKes) || amountKes <= 0 || amountKes > 1e9) {
      return { error: `Obligation "${label}" needs a positive KES amount.` };
    }
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
      return { error: `Obligation "${label}" needs a due day between 1 and 31.` };
    }
    cleaned.push({ label, amountKes: round2(amountKes), dueDay });
  }
  return { obligations: cleaned };
}

function bucketsOf(doc) {
  const b = doc?.buckets || {};
  return {
    essentials: round6(b.essentials || 0),
    savings: round6(b.savings || 0),
    safeToSpend: round6(b.safeToSpend || 0),
  };
}

function bucketSum(buckets) {
  return round6(buckets.essentials + buckets.savings + buckets.safeToSpend);
}

/**
 * Reconcile the stored buckets against the live liquid balance.
 * - first run: partition the whole balance by the configured split
 * - balance grew: auto-split the surplus (inflow) by the configured split
 * - balance shrank: take from safe-to-spend first, then essentials, then savings
 */
function reconcileInMemory(doc, liquidBalance) {
  const split = storedSplit(doc);
  let buckets = bucketsOf(doc);
  const liquid = round6(Math.max(0, Number(liquidBalance) || 0));
  const sum = bucketSum(buckets);
  let changed = false;

  if (!doc.initialized || sum <= 0) {
    doc.buckets = splitAmount(liquid, split);
    doc.initialized = true;
    changed = true;
  } else if (liquid > sum + 1e-9) {
    const inflow = round6(liquid - sum);
    const add = splitAmount(inflow, split);
    doc.buckets = {
      essentials: round6(buckets.essentials + add.essentials),
      savings: round6(buckets.savings + add.savings),
      safeToSpend: round6(buckets.safeToSpend + add.safeToSpend),
    };
    changed = true;
  } else if (liquid + 1e-9 < sum) {
    let deficit = round6(sum - liquid);
    buckets = { ...buckets };
    for (const key of ['safeToSpend', 'essentials', 'savings']) {
      if (deficit <= 0) break;
      const take = Math.min(buckets[key], deficit);
      buckets[key] = round6(buckets[key] - take);
      deficit = round6(deficit - take);
    }
    doc.buckets = buckets;
    changed = true;
  }
  if (changed && typeof doc.markModified === 'function') doc.markModified('buckets');
  return changed;
}

function isFrozen(doc, now = Date.now()) {
  const f = doc?.panicFreeze;
  if (!f || !f.active) return false;
  if (f.until && new Date(f.until).getTime() <= now) return false;
  return true;
}

function expireFreezeInMemory(doc, now = Date.now()) {
  const f = doc?.panicFreeze;
  if (!f || !f.active) return false;
  if (f.until && new Date(f.until).getTime() > now) return false;
  doc.panicFreeze = {
    active: false,
    startedAt: null,
    until: null,
    durationHours: null,
    reason: null,
  };
  if (typeof doc.markModified === 'function') doc.markModified('panicFreeze');
  return true;
}

async function getLiveLiquidBalance(walletAddress) {
  try {
    const bal = await mallcoinService.getWalletBalance(walletAddress);
    if (!bal) return null;
    const raw = bal.available ?? bal.balance ?? 0;
    const value = Number(raw);
    return Number.isFinite(value) ? round6(Math.max(0, value)) : null;
  } catch (err) {
    logger.warn('walletGuardrails', 'live balance unavailable', { error: err.message });
    return null;
  }
}

async function getPriceKes() {
  try {
    const p = await mallcoinService.getMarketPrice();
    const mid = Number(p?.midPriceKes ?? p?.midPrice ?? p?.mid_price_kes);
    return Number.isFinite(mid) && mid > 0 ? mid : null;
  } catch (err) {
    logger.warn('walletGuardrails', 'market price unavailable', { error: err.message });
    return null;
  }
}

async function getOrCreateGuard({ userId, walletAddress }) {
  if (!walletAddress || !ADDRESS_RE.test(walletAddress)) {
    throw new GuardError('invalid_address', 'A valid mall1… wallet address is required.');
  }
  const normalizedAddress = walletAddress.toLowerCase();
  const ownerKey = ownerKeyFor(userId, normalizedAddress);
  let doc = await WalletGuard.findOne({ ownerKey });
  if (!doc) {
    doc = await WalletGuard.create({
      ownerKey,
      userId: userId || null,
      walletAddress: normalizedAddress,
      split: { ...DEFAULT_SPLIT },
      buckets: { essentials: 0, savings: 0, safeToSpend: 0 },
      initialized: false,
      obligations: [],
      recentSends: [],
      panicFreeze: { active: false },
    });
  }
  return doc;
}

function computeHealth({
  buckets,
  liquid,
  obligations,
  split,
  recentSends,
  heldCount,
  frozen,
  priceKes,
  now = Date.now(),
}) {
  const monthlyObligationsKes = round2(
    (obligations || []).reduce((sum, o) => sum + (Number(o.amountKes) || 0), 0)
  );
  const dailyObligationsKes = round2(monthlyObligationsKes / 30);
  const liquidKes = priceKes !== null && priceKes !== undefined ? round2(liquid * priceKes) : null;
  const essentialsKes = priceKes !== null && priceKes !== undefined ? round2(buckets.essentials * priceKes) : null;

  let obligationCoverage;
  if (monthlyObligationsKes <= 0) {
    obligationCoverage = {
      score: 20,
      max: 40,
      ratio: null,
      essentialsKes,
      monthlyObligationsKes: 0,
      detail: 'Log recurring bills and rent so your true coverage can be measured.',
    };
  } else {
    const essentialsValue = essentialsKes ?? 0;
    const ratio = essentialsValue / monthlyObligationsKes;
    obligationCoverage = {
      score: Math.round(40 * Math.min(1, Math.max(0, ratio))),
      max: 40,
      ratio: round2(ratio),
      essentialsKes,
      monthlyObligationsKes,
      detail: ratio >= 1
        ? 'Your Essentials vault covers your recurring obligations.'
        : `Your Essentials vault covers ${Math.round(ratio * 100)}% of your monthly obligations.`,
    };
  }

  const targetPct = Math.max(5, Number(split.savings) || 0);
  const savingsSharePct = liquid > 0 ? (buckets.savings / liquid) * 100 : 0;
  const savingsConsistency = {
    score: Math.round(30 * Math.min(1, Math.max(0, savingsSharePct / targetPct))),
    max: 30,
    savingsSharePct: round1(savingsSharePct),
    targetPct,
    detail: savingsSharePct >= targetPct
      ? 'Your savings share meets your auto-split target.'
      : `Savings are ${round1(savingsSharePct)}% of your balance; target is ${targetPct}%.`,
  };

  const sends = (recentSends || []).filter((s) => s && s.at);
  const recent24h = sends.filter((s) => now - new Date(s.at).getTime() <= 24 * 60 * 60 * 1000).length;
  const rapid10m = sends.filter((s) => now - new Date(s.at).getTime() <= RAPID_WINDOW_MS).length;
  let burnPenalty = 0;
  if (recent24h > 4) burnPenalty += Math.min(12, (recent24h - 4) * 3);
  if (rapid10m >= RAPID_SENDS_THRESHOLD) burnPenalty += 8;
  burnPenalty += Math.min(10, (Number(heldCount) || 0) * 5);
  if (frozen) burnPenalty += 10;
  const burnRateDiscipline = {
    score: Math.max(0, 30 - burnPenalty),
    max: 30,
    recentSends24h: recent24h,
    rapidSends10m: rapid10m,
    heldTransfers: Number(heldCount) || 0,
    frozen: !!frozen,
    penalty: burnPenalty,
    detail: burnPenalty === 0
      ? 'Spending pace is steady.'
      : 'Recent sending activity or holds reduced your discipline score.',
  };

  const score = obligationCoverage.score + savingsConsistency.score + burnRateDiscipline.score;
  const grade = score >= 85 ? 'excellent' : score >= 70 ? 'good' : score >= 50 ? 'fair' : 'needs_attention';
  const runwayDays = dailyObligationsKes > 0 && liquidKes !== null
    ? round1(liquidKes / dailyObligationsKes)
    : null;

  return {
    health: {
      score,
      max: 100,
      grade,
      components: { obligationCoverage, savingsConsistency, burnRateDiscipline },
    },
    metrics: {
      liquidMlcns: round6(liquid),
      liquidKes,
      priceKes: priceKes ?? null,
      monthlyObligationsKes,
      dailyObligationsKes,
      runwayDays,
    },
  };
}

function freezeView(doc, now = Date.now()) {
  const f = doc?.panicFreeze;
  if (!f || !f.active || !f.until || new Date(f.until).getTime() <= now) {
    return { active: false, until: null, startedAt: null, durationHours: null, reason: null, remainingSeconds: 0 };
  }
  return {
    active: true,
    until: new Date(f.until).toISOString(),
    startedAt: f.startedAt ? new Date(f.startedAt).toISOString() : null,
    durationHours: f.durationHours ?? null,
    reason: f.reason ?? null,
    remainingSeconds: Math.max(0, Math.ceil((new Date(f.until).getTime() - now) / 1000)),
  };
}

function serializeHeld(h) {
  return {
    id: String(h._id || h.id),
    walletAddress: h.walletAddress,
    to: h.to,
    recipients: h.recipients || [],
    isBatch: !!h.isBatch,
    amount: Number(h.amount) || 0,
    status: h.status,
    reasons: h.reasons || [],
    heldAt: h.heldAt ? new Date(h.heldAt).toISOString() : null,
    releaseAt: h.releaseAt ? new Date(h.releaseAt).toISOString() : null,
    txHash: h.txHash || null,
    failureReason: h.failureReason || null,
  };
}

function buildProfile(doc, { liquidBalance, priceKes, heldTransfers, now = Date.now() }) {
  const buckets = bucketsOf(doc);
  const split = storedSplit(doc);
  const obligations = (doc.obligations || []).map((o) => ({
    label: o.label,
    amountKes: Number(o.amountKes) || 0,
    dueDay: Number(o.dueDay) || 1,
  }));
  const frozen = isFrozen(doc, now);
  const held = (heldTransfers || []).map(serializeHeld);
  const computed = computeHealth({
    buckets,
    liquid: liquidBalance,
    obligations,
    split,
    recentSends: doc.recentSends || [],
    heldCount: held.filter((h) => h.status === 'held').length,
    frozen,
    priceKes,
    now,
  });
  return {
    ownerKey: doc.ownerKey,
    walletAddress: doc.walletAddress,
    liquidBalanceMlcns: round6(liquidBalance),
    buckets,
    split,
    initialized: !!doc.initialized,
    obligations,
    panicFreeze: freezeView(doc, now),
    health: computed.health,
    metrics: computed.metrics,
    heldTransfers: held,
    coolingOffHours: COOLING_OFF_HOURS,
    freezeChoicesHours: FREEZE_CHOICES_HOURS,
    enforcement: 'app_api',
    disclosure: 'Guardrails are enforced by the Mallchain app and API send relay. Funds stay in your on-chain wallet; cooling-off holds are off-chain until released.',
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}

async function getProfile({ userId, walletAddress, priceKes }) {
  const doc = await getOrCreateGuard({ userId, walletAddress });
  const live = await getLiveLiquidBalance(walletAddress);
  if (live !== null) reconcileInMemory(doc, live);
  if (expireFreezeInMemory(doc)) {
    // saved below
  }
  await doc.save();
  const heldTransfers = await HeldTransfer.find({ ownerKey: doc.ownerKey, status: 'held' })
    .sort({ releaseAt: 1 })
    .lean();
  const resolvedPrice = priceKes !== undefined ? priceKes : await getPriceKes();
  const liquidBalance = live !== null ? live : bucketSum(bucketsOf(doc));
  return buildProfile(doc, { liquidBalance, priceKes: resolvedPrice, heldTransfers });
}

async function evaluateImpact({ userId, walletAddress, amount }) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    throw new GuardError('invalid_amount', 'Amount must be a positive number.');
  }
  const doc = await getOrCreateGuard({ userId, walletAddress });
  const live = await getLiveLiquidBalance(walletAddress);
  let dirty = false;
  if (live !== null) dirty = reconcileInMemory(doc, live) || dirty;
  dirty = expireFreezeInMemory(doc) || dirty;
  if (dirty) await doc.save();

  const buckets = bucketsOf(doc);
  const liquidBalance = live !== null ? live : bucketSum(buckets);
  const safe = buckets.safeToSpend;
  const frozen = isFrozen(doc);
  const now = Date.now();
  const sends = (doc.recentSends || []).filter((s) => s && s.at);
  const rapidCount = sends.filter((s) => now - new Date(s.at).getTime() <= RAPID_WINDOW_MS).length;

  const percentOfSafeToSpend = safe > 0 ? round1((amt / safe) * 100) : 100;
  const percentOfBalance = liquidBalance > 0 ? round1((amt / liquidBalance) * 100) : 100;
  const exceedsSafeToSpend = amt > safe + 1e-9;
  const largeShare = liquidBalance > 0 && amt >= liquidBalance * LARGE_SHARE_RATIO;
  const rapidTransactions = rapidCount >= RAPID_SENDS_THRESHOLD;
  const insufficient = amt > liquidBalance + 1e-9;

  const reasons = [];
  if (exceedsSafeToSpend) reasons.push('exceeds_safe_to_spend');
  if (largeShare) reasons.push('large_share_of_balance');
  if (rapidTransactions) reasons.push('rapid_transactions');

  const requiresCoolingOff = !frozen && reasons.length > 0;
  const warnings = [];
  if (exceedsSafeToSpend) {
    warnings.push(
      safe > 0
        ? `This uses ${Math.round(percentOfSafeToSpend)}% of your Safe-to-Spend balance (${safe.toFixed(2)} MALL).`
        : 'Your Safe-to-Spend balance is empty — this spend dips into Essentials Savings or your savings vault.'
    );
  }
  if (largeShare) {
    warnings.push(`This is ${Math.round(percentOfBalance)}% of your liquid balance.`);
  }
  if (rapidTransactions) {
    warnings.push(`You have sent ${rapidCount} times in the last 10 minutes.`);
  }
  if (insufficient) {
    warnings.push(`This exceeds your liquid balance of ${liquidBalance.toFixed(2)} MALL.`);
  }

  let message;
  if (frozen) {
    message = `Your wallet is frozen until ${new Date(doc.panicFreeze.until).toISOString()}. Sends are blocked until the freeze ends.`;
  } else if (requiresCoolingOff) {
    message = `This transfer is outside your guardrails and will be placed in a ${COOLING_OFF_HOURS}-hour cooling-off hold before release.`;
  } else {
    message = 'Within your guardrails — this transfer fits inside your Safe-to-Spend allowance.';
  }

  return {
    allowed: !frozen,
    frozen,
    frozenUntil: frozen && doc.panicFreeze?.until ? new Date(doc.panicFreeze.until).toISOString() : null,
    requiresCoolingOff,
    coolingOffHours: COOLING_OFF_HOURS,
    amount: round6(amt),
    buckets,
    liquidBalanceMlcns: round6(liquidBalance),
    safeToSpendMlcns: round6(safe),
    percentOfSafeToSpend,
    percentOfBalance,
    reasons,
    warnings,
    insufficient,
    message,
    enforcement: 'app_api',
  };
}

async function previewSplit({ userId, walletAddress, amount, split }) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    throw new GuardError('invalid_amount', 'Amount must be a positive number.');
  }
  let resolved = split;
  if (resolved) {
    const normalized = normalizeSplit(resolved);
    if (normalized.error) throw new GuardError('invalid_split', normalized.error);
    resolved = normalized.split;
  } else {
    const doc = await getOrCreateGuard({ userId, walletAddress });
    resolved = storedSplit(doc);
  }
  return {
    amount: round6(amt),
    split: resolved,
    buckets: splitAmount(amt, resolved),
  };
}

async function setSplit({ userId, walletAddress, split }) {
  const normalized = normalizeSplit(split);
  if (normalized.error) throw new GuardError('invalid_split', normalized.error);
  const doc = await getOrCreateGuard({ userId, walletAddress });
  doc.split = normalized.split;
  if (typeof doc.markModified === 'function') doc.markModified('split');

  // Re-balance the current liquid balance into the new proportions so the
  // vaults shown in the UI match the rule the user just configured.
  const live = await getLiveLiquidBalance(walletAddress);
  const liquid = live !== null ? live : bucketSum(bucketsOf(doc));
  doc.buckets = splitAmount(liquid, normalized.split);
  doc.initialized = true;
  if (typeof doc.markModified === 'function') doc.markModified('buckets');
  await doc.save();
  return { split: normalized.split, buckets: bucketsOf(doc), liquidBalanceMlcns: round6(liquid) };
}

async function setObligations({ userId, walletAddress, obligations }) {
  const sanitized = sanitizeObligations(obligations);
  if (sanitized.error) throw new GuardError('invalid_obligations', sanitized.error);
  const doc = await getOrCreateGuard({ userId, walletAddress });
  doc.obligations = sanitized.obligations;
  if (typeof doc.markModified === 'function') doc.markModified('obligations');
  await doc.save();
  return { obligations: sanitized.obligations };
}

async function freezeWallet({ userId, walletAddress, hours, reason }) {
  const duration = Number(hours);
  if (!FREEZE_CHOICES_HOURS.includes(duration)) {
    throw new GuardError('invalid_freeze_duration', `Freeze duration must be one of ${FREEZE_CHOICES_HOURS.join(', ')} hours.`);
  }
  const doc = await getOrCreateGuard({ userId, walletAddress });
  const now = Date.now();
  const current = doc.panicFreeze || {};
  const requestedUntil = new Date(now + duration * 60 * 60 * 1000);
  const currentUntil = current.active && current.until ? new Date(current.until) : null;
  const until = currentUntil && currentUntil.getTime() > requestedUntil.getTime() ? currentUntil : requestedUntil;
  doc.panicFreeze = {
    active: true,
    startedAt: current.active && current.startedAt ? current.startedAt : new Date(now),
    until,
    durationHours: duration,
    reason: String(reason ?? '').trim().slice(0, 160) || 'Panic freeze',
  };
  if (typeof doc.markModified === 'function') doc.markModified('panicFreeze');
  await doc.save();
  return { ...freezeView(doc, now), nonReversible: true };
}

async function recordSend({ userId, walletAddress, amount }) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return null;
  const doc = await getOrCreateGuard({ userId, walletAddress });
  const buckets = bucketsOf(doc);
  let remaining = round6(amt);
  for (const key of ['safeToSpend', 'essentials', 'savings']) {
    if (remaining <= 0) break;
    const take = Math.min(buckets[key], remaining);
    buckets[key] = round6(buckets[key] - take);
    remaining = round6(remaining - take);
  }
  doc.buckets = buckets;
  if (typeof doc.markModified === 'function') doc.markModified('buckets');
  const sends = (doc.recentSends || []).map((s) => ({
    amount: Number(s.amount) || 0,
    at: s.at ? new Date(s.at) : new Date(),
  }));
  sends.push({ amount: round6(amt), at: new Date() });
  doc.recentSends = sends.slice(-RECENT_SENDS_LIMIT);
  if (typeof doc.markModified === 'function') doc.markModified('recentSends');
  await doc.save();
  return { buckets, recentSends: doc.recentSends.length };
}

async function createHeldTransfer({
  userId,
  walletAddress,
  recipients,
  isBatch,
  txBytes,
  memo,
  reasons,
}) {
  const normalizedAddress = String(walletAddress || '').toLowerCase();
  const list = (recipients || []).map((r) => ({ to: r.to, amount: round6(Number(r.amount) || 0) }));
  const amount = round6(list.reduce((sum, r) => sum + r.amount, 0));
  const now = new Date();
  const releaseAt = new Date(now.getTime() + COOLING_OFF_HOURS * 60 * 60 * 1000);
  return HeldTransfer.create({
    ownerKey: ownerKeyFor(userId, normalizedAddress),
    userId: userId || null,
    walletAddress: normalizedAddress,
    to: list.length === 1 && !isBatch ? list[0].to : null,
    recipients: list,
    isBatch: !!isBatch,
    amount,
    txBytes,
    memo: String(memo ?? '').slice(0, 200),
    reasons: Array.isArray(reasons) ? reasons : [],
    status: 'held',
    heldAt: now,
    releaseAt,
  });
}

async function listHeldTransfers({ userId, walletAddress }) {
  const filter = {};
  if (walletAddress) filter.walletAddress = String(walletAddress).toLowerCase();
  if (userId) filter.userId = userId;
  else filter.ownerKey = ownerKeyFor(null, walletAddress);
  return HeldTransfer.find(filter).sort({ heldAt: -1 }).limit(50).lean();
}

async function cancelHeldTransfer({ userId, id, walletAddress }) {
  const filter = { _id: id, status: 'held' };
  if (userId) filter.userId = userId;
  if (walletAddress) filter.walletAddress = String(walletAddress).toLowerCase();
  const updated = await HeldTransfer.findOneAndUpdate(
    filter,
    { $set: { status: 'cancelled', processedAt: new Date() } },
    { new: true }
  );
  if (!updated) {
    throw new GuardError('held_not_found', 'Held transfer not found or already processed.', 404);
  }
  return updated;
}

async function releaseDueHeldTransfers({ broadcastFn, now = new Date(), limit = 20 } = {}) {
  if (typeof broadcastFn !== 'function') {
    throw new GuardError('broadcast_unavailable', 'A broadcast function is required to release held transfers.');
  }
  const due = await HeldTransfer.find({ status: 'held', releaseAt: { $lte: now } })
    .sort({ releaseAt: 1 })
    .limit(limit)
    .lean();
  let released = 0;
  let failed = 0;
  for (const row of due) {
    const claimed = await HeldTransfer.findOneAndUpdate(
      { _id: row._id, status: 'held' },
      { $set: { status: 'processing', processedAt: new Date() } },
      { new: true }
    );
    if (!claimed) continue;
    try {
      const chainResp = await broadcastFn(row.txBytes);
      const code = chainResp?.tx_response?.code ?? chainResp?.code ?? 0;
      if (code && code !== 0) {
        const errorLog = chainResp?.tx_response?.raw_log || chainResp?.raw_log || 'transaction failed on chain';
        throw new Error(errorLog);
      }
      const txHash = chainResp?.tx_response?.txhash || chainResp?.txhash || null;
      await HeldTransfer.updateOne(
        { _id: row._id },
        { $set: { status: 'released', txHash, processedAt: new Date() } }
      );
      try {
        await recordSend({ userId: row.userId, walletAddress: row.walletAddress, amount: row.amount });
      } catch (err) {
        logger.warn('walletGuardrails', 'recordSend failed after held release (non-fatal)', { error: err.message });
      }
      released += 1;
    } catch (err) {
      await HeldTransfer.updateOne(
        { _id: row._id },
        { $set: { status: 'failed', failureReason: String(err.message || err).slice(0, 300), processedAt: new Date() } }
      );
      failed += 1;
      logger.warn('walletGuardrails', 'held transfer release failed', { id: String(row._id), error: err.message });
    }
  }
  return { examined: due.length, released, failed };
}

module.exports = {
  GuardError,
  SPLIT_KEYS,
  DEFAULT_SPLIT,
  COOLING_OFF_HOURS,
  FREEZE_CHOICES_HOURS,
  RAPID_WINDOW_MS,
  RAPID_SENDS_THRESHOLD,
  LARGE_SHARE_RATIO,
  ownerKeyFor,
  normalizeSplit,
  sanitizeObligations,
  splitAmount,
  splitBuckets: splitAmount,
  reconcileInMemory,
  bucketsOf,
  bucketSum,
  isFrozen,
  computeHealth,
  serializeHeld,
  buildProfile,
  getProfile,
  evaluateImpact,
  previewSplit,
  setSplit,
  setObligations,
  freezeWallet,
  recordSend,
  createHeldTransfer,
  listHeldTransfers,
  cancelHeldTransfer,
  releaseDueHeldTransfers,
  getOrCreateGuard,
  getLiveLiquidBalance,
  getPriceKes,
  _internals: { round6, round2, round1, freezeView },
};
