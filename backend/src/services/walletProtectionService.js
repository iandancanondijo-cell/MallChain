const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const User = require('../models/user');
const PinAttempt = require('../models/PinAttempt');
const WalletProtectionOperation = require('../models/WalletProtectionOperation');
const { logAuditEvent } = require('./auditLogService');

const METHODS = Object.freeze(['pin', 'cipher']);
const METHOD_LABELS = Object.freeze({ pin: 'PIN', cipher: 'cipher pattern' });

/**
 * Wallet protection changes are emailed, not just shown in-app. Lazy-required so
 * the notification engine stays out of this module's load path (and out of any
 * test that only exercises hashing), and fire-and-forget so a Brevo or Mongo
 * outage can never fail a protection write the user already completed.
 */
function emitProtection(userId, eventType, data) {
  const { emit } = require('./activityEvents');
  emit(eventType, userId, data).catch(() => {});
}

const BCRYPT_HASH = /^\$2[aby]\$(0[4-9]|1[0-5])\$[./A-Za-z0-9]{53}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,128}$/;

class WalletProtectionError extends Error {
  constructor(status, code, error, details = {}) {
    super(error);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function isMethod(method) {
  return METHODS.includes(method);
}

function isValidHash(hash) {
  return typeof hash === 'string' && BCRYPT_HASH.test(hash);
}

function isValidVersion(version) {
  return Number.isInteger(version) && version >= 0 && version <= 1000000;
}

function isValidKey(key) {
  return typeof key === 'string' && IDEMPOTENCY_KEY.test(key);
}

function glyphCount(value) {
  return [...value].length;
}

/**
 * verify-pin keeps its historical 4-64 character envelope so existing wallets
 * cannot be locked out by a newer client. Rotation's current-secret proof uses
 * this same envelope (see validateRotation): on a legacy record the hash's slot
 * may not match the method the client claims, so the secret's own shape must
 * not decide whether it is compared at all.
 */
function isValidVerificationSecret(secret) {
  return typeof secret === 'string'
    && glyphCount(secret) >= 4
    && glyphCount(secret) <= 64
    && !/[\r\n]/.test(secret)
    && Buffer.byteLength(secret, 'utf8') <= 64;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function operationKeyHash(key) {
  return sha256(`wallet-protection-key:${key}`);
}

function requestHash(body) {
  // Explicit field order and only protocol fields: transport additions such as
  // CSRF headers must not make a retry look like a different operation.
  return sha256(JSON.stringify({
    currentSecret: body.currentSecret,
    currentMethod: body.currentMethod,
    newMethod: body.newMethod,
    newPinHash: body.newPinHash,
    pinHash: body.pinHash,
    method: body.method,
    expectedVersion: body.expectedVersion,
    // Distinguishes a keyless recovery re-enrollment from an initial enrollment
    // that happens to share the other fields; undefined is dropped by
    // JSON.stringify so ordinary requests keep their existing fingerprint.
    recoveryEnrollment: body.recoveryEnrollment === true ? true : undefined,
  }));
}

function protectionState(user) {
  const wallet = user && user.wallet ? user.wallet : {};
  const hasPin = !!wallet.pinHash;
  const hasCipher = !!wallet.cipherHash;
  const inferredMethod = hasPin ? 'pin' : hasCipher ? 'cipher' : null;
  return {
    hasPinSet: hasPin,
    hasCipherSet: hasCipher,
    hasSecretSet: hasPin || hasCipher,
    methods: [...(hasPin ? ['pin'] : []), ...(hasCipher ? ['cipher'] : [])],
    activeMethod: isMethod(wallet.activeMethod) ? wallet.activeMethod : inferredMethod,
    protectionVersion: Number.isInteger(wallet.protectionVersion) ? wallet.protectionVersion : 0,
  };
}

function publicState(user) {
  const state = protectionState(user);
  return {
    ok: true,
    ...state,
    // Existing clients called this field hasPinSet for either kind of secret.
    hasPinSet: state.hasSecretSet,
  };
}

/**
 * A record written before protectionVersion existed at all: a hash present with
 * no version (or version 0). The pre-protection POST /set-pin (commit 435e6122)
 * wrote whatever hash it was handed straight into `wallet.pinHash`, with no
 * method and no version — so on these records the FIELD NAME does not identify
 * the secret. A cipher can be sitting in `pinHash`, which is exactly why a
 * legacy wallet could neither be verified under the right label, rotated with
 * proof, nor re-enrolled: set-pin said "already configured", and rotate asked
 * for a field that was empty.
 *
 * Version 0 is the only window this applies to. Every enrollment this service
 * writes bumps to version 1, so a versioned record is never treated this way.
 */
function isLegacyProtectionRecord(user) {
  const wallet = user && user.wallet ? user.wallet : {};
  const version = Number.isInteger(wallet.protectionVersion) ? wallet.protectionVersion : 0;
  return version === 0 && !!(wallet.pinHash || wallet.cipherHash);
}

async function loadUser(userId) {
  return User.findById(userId)
    .select('+wallet.pinHash +wallet.cipherHash +wallet.lastOperationKeyHash +wallet.lastOperationRequestHash')
    .lean();
}

async function lockoutResponse(userId) {
  const doc = await PinAttempt.findOne({ userId });
  const remainingSeconds = doc && doc.lockedUntil
    ? Math.max(0, Math.ceil((doc.lockedUntil.getTime() - Date.now()) / 1000))
    : 0;
  return {
    status: 429,
    body: {
      ok: false,
      code: 'secret_locked',
      error: 'Too many failed attempts. Try again later.',
      valid: false,
      locked: true,
      remainingTime: remainingSeconds,
    },
  };
}

function invalidSecretResponse(result) {
  const attemptsRemaining = result.locked ? 0 : Math.max(0, 3 - result.attempts);
  return {
    status: 401,
    body: {
      ok: false,
      code: 'invalid_secret',
      error: result.locked
        ? 'Too many failed attempts. Account locked for 5 minutes.'
        : 'Incorrect wallet secret',
      valid: false,
      locked: !!result.locked,
      remainingTime: result.remainingSeconds || 0,
      attemptsRemaining,
    },
  };
}

async function compareSecret(secret, hash, userId, ipAddress) {
  try {
    return await bcrypt.compare(secret, hash);
  } catch (error) {
    throw new WalletProtectionError(500, 'secret_comparison_failed', 'Wallet secret verification failed');
  }
}

function replayFromOperation(operation) {
  if (!operation) return null;
  if (operation.status === 'pending') return { pending: true };
  return {
    status: operation.responseStatus,
    body: { ...(operation.responseBody || {}), idempotent: true },
  };
}

async function claimOperation(userId, key, fingerprint) {
  try {
    const operation = await WalletProtectionOperation.create({
      userId,
      key,
      requestHash: fingerprint,
      status: 'pending',
    });
    return { operation, replay: null };
  } catch (error) {
    if (error && error.code === 11000) {
      const operation = await WalletProtectionOperation.findOne({ userId, key }).lean();
      if (operation && operation.requestHash !== fingerprint) {
        throw new WalletProtectionError(
          409,
          'idempotency_conflict',
          'This idempotency key was already used for a different wallet-protection request.',
        );
      }
      return { operation, replay: replayFromOperation(operation) };
    }
    throw error;
  }
}

async function existingOperation(userId, key, fingerprint) {
  const operation = await WalletProtectionOperation.findOne({ userId, key }).lean();
  if (!operation) return { operation: null, replay: null };
  if (operation.requestHash !== fingerprint) {
    throw new WalletProtectionError(
      409,
      'idempotency_conflict',
      'This idempotency key was already used for a different wallet-protection request.',
    );
  }
  return { operation, replay: replayFromOperation(operation) };
}

/**
 * A process can stop after the user CAS succeeds but before the replay record
 * is completed. The CAS writes these fingerprints, so a retry can prove the
 * exact operation already landed and return success without comparing again.
 */
async function recoverCompletedOperation(userId, key, fingerprint, expectedVersion, nextMethod) {
  const user = await loadUser(userId);
  const wallet = user && user.wallet;
  if (!wallet
      || wallet.lastOperationKeyHash !== operationKeyHash(key)
      || wallet.lastOperationRequestHash !== fingerprint
      || wallet.protectionVersion !== expectedVersion + 1) {
    return null;
  }
  const state = publicState(user);
  if (nextMethod && state.activeMethod !== nextMethod) return null;
  return { status: 200, body: { ...state, idempotent: true } };
}

async function resolveClaim(userId, key, fingerprint, expectedVersion, nextMethod) {
  const found = await existingOperation(userId, key, fingerprint);
  if (!found.replay) return found;
  if (!found.replay.pending) return found.replay;
  const recovered = await recoverCompletedOperation(userId, key, fingerprint, expectedVersion, nextMethod);
  if (recovered) return recovered;
  throw new WalletProtectionError(
    409,
    'operation_in_progress',
    'This wallet-protection request is still being processed. Retry the same request shortly.',
  );
}

async function completeOperation(operation, status, body) {
  await WalletProtectionOperation.updateOne(
    { _id: operation._id, status: 'pending' },
    { $set: { status: status >= 200 && status < 300 ? 'success' : 'failure', responseStatus: status, responseBody: body } },
  );
}

async function failOperation(operation, failure) {
  await completeOperation(operation, failure.status, failure.body);
  return failure;
}

function validateEnrollment(input) {
  const method = input.method || 'pin';
  if (!isMethod(method)) {
    throw new WalletProtectionError(400, 'invalid_secret_method', 'method must be pin or cipher');
  }
  if (!isValidHash(input.pinHash)) {
    throw new WalletProtectionError(400, 'invalid_secret_hash', 'pinHash must be a bcrypt hash with cost 04-15');
  }
  if (!isValidVersion(input.expectedVersion) || input.expectedVersion !== 0) {
    throw new WalletProtectionError(400, 'invalid_expected_version', 'Initial enrollment requires expectedVersion 0');
  }
  if (!isValidKey(input.idempotencyKey)) {
    throw new WalletProtectionError(400, 'invalid_idempotency_key', 'A 16-128 character idempotencyKey is required');
  }
  return { method, fingerprint: requestHash(input) };
}

async function enrollWalletProtection(userId, input, req) {
  const { method, fingerprint } = validateEnrollment(input);
  const key = input.idempotencyKey;
  const claimed = await claimOperation(userId, key, fingerprint);
  if (claimed.replay) {
    if (!claimed.replay.pending) return claimed.replay;
    return resolveClaim(userId, key, fingerprint, 0, method);
  }
  const operation = claimed.operation;

  try {
    const user = await loadUser(userId);
    if (!user) {
      return await failOperation(operation, {
        status: 404,
        body: { ok: false, code: 'user_not_found', error: 'User not found' },
      });
    }
    const state = protectionState(user);
    const legacy = isLegacyProtectionRecord(user);
    // A keyless device that re-imports the recovery phrase has no local method
    // to prove, so it cannot reach /rotate. It sends recoveryEnrollment to say
    // so. This is a REPLACEMENT of the server hash only: funds live behind the
    // on-device keys, which the caller must already hold to reach this path, and
    // the stored hash merely throttles guesses. A same-device change still takes
    // the proofed /rotate path because the client only sets this flag when its
    // local enrollment is empty. Without this, an account whose device forgot
    // its keys could never re-establish protection.
    const recovery = input.recoveryEnrollment === true;
    const replaceable = legacy || recovery;
    if (state.hasSecretSet && !replaceable) {
      return await failOperation(operation, {
        status: 409,
        body: {
          // Spread the state first: its `ok: true` must not overwrite the
          // failure. A 409 whose body still said ok:true is why the client
          // treated a rejected enrollment as success and rolled nothing back.
          ...publicState(user),
          ok: false,
          code: 'protection_already_configured',
          error: 'Wallet protection is already configured. Prove the current secret and use rotate.',
        },
      });
    }

    // A legacy (pre-versioning) record may be REPLACED by its own owner. This
    // This endpoint runs behind requireAuth. The real keys never left the
    // device, and the stored hash only throttles guesses — so replacing it
    // grants nothing an authenticated owner did not already control. It is also the only way back: rotate needs a proof of a hash
    // that (having been written by the old unconditional set-pin) may no longer
    // match anything, and the ciphertext on disk stays locked behind it.
    const wallet = user.wallet || {};
    const existingPin = wallet.pinHash || null;
    const existingCipher = wallet.cipherHash || null;
    const hashPath = method === 'pin' ? 'wallet.pinHash' : 'wallet.cipherHash';
    const update = {
      $set: {
        [hashPath]: input.pinHash,
        'wallet.activeMethod': method,
        'wallet.protectionVersion': 1,
        'wallet.lastOperationKeyHash': operationKeyHash(key),
        'wallet.lastOperationRequestHash': fingerprint,
        'wallet.updatedAt': new Date(),
      },
    };
    // Drop the other slot if it holds a legacy hash. On a version-0 record the
    // field name was never authoritative, so a hash left behind in the other
    // slot could keep answering a stale credential; enrollment writes one
    // method and clears the rest.
    const otherHash = method === 'pin' ? existingCipher : existingPin;
    if (otherHash) update.$unset = { [method === 'pin' ? 'wallet.cipherHash' : 'wallet.pinHash']: '' };

    // A versioned recovery must bind to the exact version we read, so a
    // concurrent rotation cannot slip between the read and the replace. Every
    // other case — a brand-new account or a legacy record — may carry a literal
    // 0, null, or absent version, so accept any of those.
    const versionFilter = (recovery && state.protectionVersion >= 1)
      ? state.protectionVersion
      : { $in: [0, null] };
    const updated = await User.findOneAndUpdate(
      {
        _id: userId,
        'wallet.protectionVersion': versionFilter,
        // Bind the CAS to the exact value we read, so a concurrent writer
        // cannot slip between the read and the replace.
        'wallet.pinHash': existingPin,
        'wallet.cipherHash': existingCipher,
      },
      update,
      { new: true },
    ).select('+wallet.pinHash +wallet.cipherHash');
    if (!updated) {
      return await failOperation(operation, {
        status: 409,
        body: {
          ok: false,
          code: 'protection_already_configured',
          error: 'Wallet protection changed while enrollment was being submitted. Reload its status and retry.',
        },
      });
    }

    await PinAttempt.resetAttempts(userId).catch(() => {});
    const body = publicState(updated);
    await completeOperation(operation, 200, body);
    await logAuditEvent({
      action: recovery ? 'wallet.protection.recover' : 'wallet.protection.enroll',
      actor: String(userId),
      resourceType: 'User',
      resourceId: String(userId),
      details: { method, previousVersion: state.protectionVersion, newVersion: 1, replacedLegacy: legacy, recovery },
      outcome: 'success',
    }, req);
    // What protects the wallet is exactly the thing an attacker changes first
    // and the owner notices last, so this is emailed rather than in-app only.
    emitProtection(String(userId), 'wallet.protection_enabled', {
      method_name: METHOD_LABELS[method] || method,
      eventId: `protection.enroll:${userId}:${operation?.id || operation?._id || 'new'}`,
    });
    return { status: 200, body };
  } catch (error) {
    if (error instanceof WalletProtectionError) return failOperation(operation, error);
    throw error;
  }
}

function validateRotation(input) {
  if (!isMethod(input.currentMethod)) {
    throw new WalletProtectionError(400, 'invalid_secret_method', 'currentMethod must be pin or cipher');
  }
  if (!isMethod(input.newMethod)) {
    throw new WalletProtectionError(400, 'invalid_secret_method', 'newMethod must be pin or cipher');
  }
  // The proof is "this secret opens one of the enrolled hashes", so its shape
  // must not be judged against the CLAIMED method. On a legacy record the hash
  // can sit in the other slot (old set-pin wrote pinHash unconditionally), and
  // a client reading that mislabel back sends currentMethod:'pin' while typing
  // a cipher — which a per-method shape check rejects before any comparison,
  // turning a valid proof into a 400. The broad verify envelope is the right
  // gate here; the bcrypt compare is what actually decides.
  if (!isValidVerificationSecret(input.currentSecret)) {
    throw new WalletProtectionError(400, 'invalid_secret_format', 'Current wallet secret has an invalid format');
  }
  if (!isValidHash(input.newPinHash)) {
    throw new WalletProtectionError(400, 'invalid_secret_hash', 'newPinHash must be a bcrypt hash with cost 04-15');
  }
  if (!isValidVersion(input.expectedVersion)) {
    throw new WalletProtectionError(400, 'invalid_expected_version', 'expectedVersion must be a non-negative integer');
  }
  if (!isValidKey(input.idempotencyKey)) {
    throw new WalletProtectionError(400, 'invalid_idempotency_key', 'A 16-128 character idempotencyKey is required');
  }
  return { fingerprint: requestHash(input) };
}

async function rotateWalletProtection(userId, input, req) {
  const { fingerprint } = validateRotation(input);
  const key = input.idempotencyKey;
  const claimed = await claimOperation(userId, key, fingerprint);
  if (claimed.replay) {
    if (!claimed.replay.pending) return claimed.replay;
    return resolveClaim(userId, key, fingerprint, input.expectedVersion, input.newMethod);
  }
  const operation = claimed.operation;

  try {
    const user = await loadUser(userId);
    if (!user) {
      return await failOperation(operation, {
        status: 404,
        body: { ok: false, code: 'user_not_found', error: 'User not found' },
      });
    }
    const state = protectionState(user);
    if (state.protectionVersion !== input.expectedVersion) {
      return await failOperation(operation, {
        status: 409,
        body: {
          ...publicState(user),
          ok: false,
          code: 'version_conflict',
          error: 'Wallet protection changed on another device. Reload its status and retry.',
        },
      });
    }

    // Prove whichever enrolled hash the entered secret actually opens, not just
    // the slot the client labelled it with. On a legacy (version-0) record the
    // hash can sit in the other slot — the pre-versioning set-pin wrote
    // pinHash unconditionally — and the client, reading that mislabel back,
    // sends the wrong currentMethod. The claimed slot is the preference; the
    // other slot is the fallback when the claimed one is empty.
    const wallet = user.wallet || {};
    const fieldFor = { pin: 'pinHash', cipher: 'cipherHash' };
    const claimedField = fieldFor[input.currentMethod];
    const otherField = fieldFor[input.currentMethod === 'pin' ? 'cipher' : 'pin'];
    const matchedField = wallet[claimedField] ? claimedField : (wallet[otherField] ? otherField : null);
    if (!matchedField) {
      return await failOperation(operation, {
        status: 400,
        body: {
          ...publicState(user),
          ok: false,
          code: 'no_secret_set',
          error: `No ${input.currentMethod} is enrolled for this wallet.`,
        },
      });
    }
    const currentHash = wallet[matchedField];

    if (await PinAttempt.isLocked(userId)) {
      return await failOperation(operation, await lockoutResponse(userId));
    }

    const valid = await compareSecret(input.currentSecret, currentHash, userId, req && req.ip);
    if (!valid) {
      const result = await PinAttempt.recordFailedAttempt(userId);
      const failure = invalidSecretResponse(result);
      await failOperation(operation, failure);
      await logAuditEvent({
        action: 'wallet.protection.rotate',
        actor: String(userId),
        resourceType: 'User',
        resourceId: String(userId),
        details: { currentMethod: input.currentMethod, newMethod: input.newMethod, expectedVersion: input.expectedVersion, proofField: matchedField },
        outcome: 'failure',
        errorMessage: 'invalid_current_secret',
      }, req);
      return failure;
    }
    await PinAttempt.resetAttempts(userId).catch(() => {});

    const newField = fieldFor[input.newMethod];
    const update = {
      $set: {
        [`wallet.${newField}`]: input.newPinHash,
        'wallet.activeMethod': input.newMethod,
        'wallet.protectionVersion': input.expectedVersion + 1,
        'wallet.lastOperationKeyHash': operationKeyHash(key),
        'wallet.lastOperationRequestHash': fingerprint,
        'wallet.updatedAt': new Date(),
      },
    };
    // When the proven hash sat in the wrong slot on a legacy record, drop it
    // after writing the new one — otherwise the stale mislabelled hash keeps
    // answering. On a versioned record the other method's hash is retained on
    // purpose so either enrolled secret can still unlock.
    if (matchedField !== newField && isLegacyProtectionRecord(user)) {
      update.$unset = { [`wallet.${matchedField}`]: '' };
    }

    const updated = await User.findOneAndUpdate(
      {
        _id: userId,
        'wallet.protectionVersion': input.expectedVersion,
        [`wallet.${matchedField}`]: currentHash,
      },
      update,
      { new: true },
    ).select('+wallet.pinHash +wallet.cipherHash');
    if (!updated) {
      return await failOperation(operation, {
        status: 409,
        body: {
          ...publicState(user),
          ok: false,
          code: 'version_conflict',
          error: 'Wallet protection changed while the rotation was being submitted. Reload its status and retry.',
        },
      });
    }

    const body = publicState(updated);
    await completeOperation(operation, 200, body);
    await logAuditEvent({
      action: 'wallet.protection.rotate',
      actor: String(userId),
      resourceType: 'User',
      resourceId: String(userId),
      details: {
        currentMethod: input.currentMethod,
        newMethod: input.newMethod,
        previousVersion: input.expectedVersion,
        newVersion: input.expectedVersion + 1,
        proofField: matchedField,
      },
      outcome: 'success',
    }, req);
    // The version number is a natural idempotency key: it only ever moves
    // forward, and the CAS above means one write can produce one version.
    emitProtection(String(userId), 'wallet.protection_changed', {
      method_name: METHOD_LABELS[input.newMethod] || input.newMethod,
      eventId: `protection.rotate:${userId}:${input.expectedVersion + 1}`,
    });
    return { status: 200, body };
  } catch (error) {
    if (error instanceof WalletProtectionError) return failOperation(operation, error);
    throw error;
  }
}

async function verifyWalletSecret(userId, input) {
  const secret = input.pin;
  if (!isValidVerificationSecret(secret)) {
    throw new WalletProtectionError(400, 'invalid_secret_format', 'Invalid secret format (4-64 characters)');
  }
  if (input.method !== undefined && !isMethod(input.method)) {
    throw new WalletProtectionError(400, 'invalid_secret_method', 'method must be pin or cipher');
  }

  if (await PinAttempt.isLocked(userId)) {
    throw new WalletProtectionError(
      429,
      'secret_locked',
      'Too many failed attempts. Try again later.',
      (await lockoutResponse(userId)).body,
    );
  }

  const user = await loadUser(userId);
  const wallet = user && user.wallet ? user.wallet : {};
  const hashes = [];
  if (input.method) {
    const field = input.method === 'pin' ? 'pinHash' : 'cipherHash';
    if (wallet[field]) hashes.push({ method: input.method, field, hash: wallet[field] });
  } else {
    if (wallet.pinHash) hashes.push({ method: 'pin', field: 'pinHash', hash: wallet.pinHash });
    if (wallet.cipherHash) hashes.push({ method: 'cipher', field: 'cipherHash', hash: wallet.cipherHash });
  }
  if (hashes.length === 0) {
    throw new WalletProtectionError(400, 'no_pin_set', 'No wallet secret is set for this account.');
  }

  // Compare every enrolled hash in parallel. The user enters one secret once;
  // this is not a PIN-then-cipher challenge sequence.
  const matches = await Promise.all(hashes.map(async (entry) => ({
    ...entry,
    valid: await compareSecret(secret, entry.hash, userId),
  })));
  const matched = matches.find((entry) => entry.valid);
  if (!matched) {
    const result = await PinAttempt.recordFailedAttempt(userId);
    const failure = invalidSecretResponse(result);
    throw new WalletProtectionError(failure.status, failure.body.code, failure.body.error, failure.body);
  }

  await PinAttempt.resetAttempts(userId);

  // A version-0 record (written by the pre-versioning set-pin) does not tell us
  // which method the hash belongs to — it landed in whichever field that old
  // handler wrote. Recover the true label from the secret itself (a PIN is
  // digits; a cipher is never all-digits by construction) so the client is told
  // the method it can actually find a ciphertext for, instead of "cipher
  // verified" arriving labelled 'pin'. The stored hash is then moved to its
  // correct field (best-effort) and the version left at 0 so a proper
  // re-enrollment or proofed rotation is still permitted.
  const legacy = isLegacyProtectionRecord(user);
  let reportedMethod = matched.method;
  if (legacy) {
    reportedMethod = /^\d+$/.test(secret) ? 'pin' : 'cipher';
    const trueField = reportedMethod === 'pin' ? 'pinHash' : 'cipherHash';
    if (matched.field !== trueField && typeof User.updateOne === 'function') {
      try {
        await User.updateOne(
          {
            _id: userId,
            'wallet.protectionVersion': { $in: [0, null] },
            [`wallet.${matched.field}`]: matched.hash,
          },
          {
            $set: { [`wallet.${trueField}`]: matched.hash, 'wallet.activeMethod': reportedMethod },
            $unset: { [`wallet.${matched.field}`]: '' },
          },
        );
      } catch {
        // Self-heal is a courtesy; never turn a correct unlock into an error
        // because the relabel write failed.
      }
    }
  }

  const state = protectionState(user);
  const body = {
    ok: true,
    valid: true,
    locked: false,
    method: reportedMethod,
    ...state,
    hasPinSet: state.hasSecretSet,
  };
  // Reflect the corrected label as active for a self-healed legacy record; for
  // versioned records the stored activeMethod is authoritative and left alone.
  if (legacy) body.activeMethod = reportedMethod;
  return { status: 200, body };
}

module.exports = {
  WalletProtectionError,
  METHODS,
  protectionState,
  publicState,
  enrollWalletProtection,
  rotateWalletProtection,
  verifyWalletSecret,
};
