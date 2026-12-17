const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Joi = require('joi');
const router = express.Router();

const auth = require('../middleware/auth');
const optionalAuth = require('../middleware/optionalAuth');
const { uploadEduResource, EDU_UPLOAD_DIR } = require('../middleware/upload');
const { limiters } = require('../middleware/rateLimiter');
const EduResource = require('../models/EduResource');
const EduCourse = require('../models/EduCourse');
const EduEnrollment = require('../models/EduEnrollment');
const User = require('../models/user');
const { AppError, ErrorCodes, asyncHandler } = require('../utils/errorHandler');
const logger = require('../utils/logger');
const { registerDocumentFromMnemonic, getVersionHistory } = require('../services/eduTxBuilder');
const { rewardForInteraction, getRewardRates } = require('../services/eduRewardService');

const CATEGORIES = ['blockchain-basics', 'tokenomics', 'security', 'governance', 'validators', 'general'];
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

const postResourceSchema = Joi.object({
  title: Joi.string().trim().min(3).max(200).required(),
  description: Joi.string().trim().allow('').max(2000).default(''),
  category: Joi.string().valid(...CATEGORIES).default('general'),
  // Present only when this upload is a new version of an existing resource
  // (see the version-chain comment on the POST route below).
  previousResourceId: Joi.string().trim().allow('').default(''),
});

const createCourseSchema = Joi.object({
  title: Joi.string().trim().min(3).max(200).required(),
  description: Joi.string().trim().allow('').max(2000).default(''),
  category: Joi.string().valid(...CATEGORIES).default('general'),
  resourceIds: Joi.array()
    .items(Joi.string().pattern(OBJECT_ID_RE))
    .min(1)
    .max(50)
    .unique()
    .required(),
});

const progressSchema = Joi.object({
  resourceId: Joi.string().pattern(OBJECT_ID_RE).required(),
});

function currentUserId(req) {
  return req.user?.id || req.user?._id;
}

function displayName(user) {
  return String(user?.username || '').trim() || 'Anonymous';
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// Anchors sha256Hash on-chain via the operator key. Best-effort: a missing
// OPERATOR_MNEMONIC or a chain-side failure is recorded on the resource but
// never rejected back to the uploader — the off-chain file is already real
// and usable, and chain anchoring can be retried later without re-uploading
// (see POST /:id/retry-chain below).
async function anchorOnChain(resource) {
  const operatorMnemonic = process.env.OPERATOR_MNEMONIC;
  if (!operatorMnemonic) {
    resource.chainStatus = 'failed';
    resource.chainError = 'Chain anchoring is not configured (OPERATOR_MNEMONIC unset)';
    await resource.save();
    return;
  }

  try {
    const parentRecordId = resource.previousResourceId
      ? (await EduResource.findById(resource.previousResourceId).lean())?.chainRecordId || ''
      : '';

    await registerDocumentFromMnemonic({
      mnemonic: operatorMnemonic,
      uploader: resource.authorId,
      docId: resource.docId,
      sha256Hash: resource.sha256Hash,
      parentRecordId,
    });

    // The tx response's own MsgRegisterDocumentResponse isn't decoded here
    // (broadcastSignedTx only confirms acceptance) — read the record back
    // from the chain instead, which also doubles as an end-to-end proof the
    // write actually landed.
    const history = await getVersionHistory(resource.docId);
    const mine = history.find((r) => r.sha256_hash === resource.sha256Hash) || history[history.length - 1];

    resource.chainStatus = 'registered';
    resource.chainRecordId = mine?.record_id || '';
    resource.chainVersion = Number(mine?.version || history.length);
    resource.chainError = '';
    await resource.save();
  } catch (err) {
    resource.chainStatus = 'failed';
    resource.chainError = err.message || 'Unknown chain error';
    await resource.save();
    logger.warn('edu', 'on-chain document registration failed', { resourceId: String(resource._id), error: err.message });
  }
}

function toPublicResource(doc) {
  return {
    id: String(doc._id),
    authorId: doc.authorId,
    authorName: doc.authorName,
    title: doc.title,
    description: doc.description,
    category: doc.category,
    fileName: doc.fileName,
    fileSizeBytes: doc.fileSizeBytes,
    mimeType: doc.mimeType,
    downloadCount: doc.downloadCount,
    viewCount: doc.viewCount,
    docId: doc.docId,
    previousResourceId: doc.previousResourceId ? String(doc.previousResourceId) : null,
    chain: {
      status: doc.chainStatus,
      recordId: doc.chainRecordId,
      version: doc.chainVersion,
      error: doc.chainStatus === 'failed' ? doc.chainError : undefined,
    },
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function toPublicCourse(doc, counts = {}) {
  return {
    id: String(doc._id),
    authorId: doc.authorId,
    authorName: doc.authorName,
    title: doc.title,
    description: doc.description,
    category: doc.category,
    resourceCount: counts.resourceCount ?? (doc.resourceIds || []).length,
    enrollmentCount: counts.enrollmentCount ?? 0,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function toPublicEnrollment(doc) {
  const cert = doc.status === 'completed' && doc.certificateCode
    ? {
        code: doc.certificateCode,
        hash: doc.certificateHash,
        issuedAt: doc.certificateIssuedAt,
        chain: {
          status: doc.certificateChainStatus,
          recordId: doc.certificateChainRecordId || undefined,
          error: doc.certificateChainStatus === 'failed' ? doc.certificateChainError : undefined,
        },
      }
    : null;
  return {
    id: String(doc._id),
    courseId: String(doc.courseId),
    status: doc.status,
    completedResourceIds: (doc.completedResourceIds || []).map(String),
    enrolledAt: doc.enrolledAt,
    completedAt: doc.completedAt || null,
    certificate: cert,
  };
}

function certificateHashFor({ code, courseId, recipientId, recipientName, courseTitle, issuedAt }) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      v: 1,
      code,
      courseId: String(courseId),
      recipientId: String(recipientId),
      recipientName,
      courseTitle,
      issuedAt: new Date(issuedAt).toISOString(),
    }))
    .digest('hex');
}

// Anchors the certificate's hash on-chain as a document under the dedicated
// `cert-<code>` docId. Best-effort, mirroring anchorOnChain: the certificate
// exists and is verifiable off-chain even if the chain write fails.
async function anchorCertificate(enrollment) {
  const operatorMnemonic = process.env.OPERATOR_MNEMONIC;
  if (!operatorMnemonic) {
    enrollment.certificateChainStatus = 'failed';
    enrollment.certificateChainError = 'Chain anchoring is not configured (OPERATOR_MNEMONIC unset)';
    await enrollment.save();
    return;
  }

  const docId = `cert-${enrollment.certificateCode}`;
  try {
    await registerDocumentFromMnemonic({
      mnemonic: operatorMnemonic,
      uploader: enrollment.userId,
      docId,
      sha256Hash: enrollment.certificateHash,
      parentRecordId: '',
    });
    const history = await getVersionHistory(docId);
    const mine = history.find((r) => r.sha256_hash === enrollment.certificateHash) || history[history.length - 1];
    enrollment.certificateChainStatus = 'registered';
    enrollment.certificateChainRecordId = mine?.record_id || '';
    enrollment.certificateChainError = '';
    await enrollment.save();
  } catch (err) {
    enrollment.certificateChainStatus = 'failed';
    enrollment.certificateChainError = err.message || 'Unknown chain error';
    await enrollment.save();
    logger.warn('edu', 'certificate chain anchoring failed', {
      enrollmentId: String(enrollment._id),
      code: enrollment.certificateCode,
      error: err.message,
    });
  }
}

async function loadPublishedResourcesInOrder(course) {
  const ids = (course.resourceIds || []).map(String);
  if (ids.length === 0) return [];
  const docs = await EduResource.find({ _id: { $in: ids }, status: 'published' }).lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  return ids.map((id) => byId.get(id)).filter(Boolean).map(toPublicResource);
}

// POST /api/edu — post a new educational resource. Auth required so every
// post has a real, accountable author; browsing/downloading below stay
// public, matching how the rest of this app's educational content
// (Learning page) is treated.
//
// If `previousResourceId` is set, this is a new VERSION of that resource
// rather than an unrelated new document: they share the same docId (the
// x/edu chain module's version-chain key), and the new record links back to
// the previous one's on-chain record via parentRecordId — see
// x/edu/keeper/msg_server_register_document.go.
router.post('/', auth, limiters.standard, uploadEduResource.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new AppError(ErrorCodes.MISSING_REQUIRED_FIELD, 'No file uploaded', 400);
  }

  const userId = req.user?.id || req.user?._id;
  const uploadingUser = await User.findById(userId);
  if (!uploadingUser?.walletAddress) {
    fs.unlink(req.file.path, () => {});
    throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'You must connect a wallet before uploading educational content', 403);
  }

  const { error, value } = postResourceSchema.validate(req.body || {});
  if (error) {
    // The file was already written to disk by multer before validation ran
    // — clean it up rather than leaving an orphaned upload for a request
    // that's about to be rejected.
    fs.unlink(req.file.path, () => {});
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, error.details[0].message, 400);
  }

  const authorName = displayName(req.user);

  let previousResource = null;
  if (value.previousResourceId) {
    previousResource = await EduResource.findOne({ _id: value.previousResourceId, status: 'published' });
    if (!previousResource) {
      fs.unlink(req.file.path, () => {});
      throw new AppError(ErrorCodes.NOT_FOUND, 'previousResourceId does not reference an existing resource', 404);
    }
    if (String(previousResource.authorId) !== String(userId)) {
      fs.unlink(req.file.path, () => {});
      throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'Only the original author can post a new version', 403);
    }
  }

  const filePath = path.join(EDU_UPLOAD_DIR, req.file.filename);
  const sha256Hash = await hashFile(filePath);

  const resource = await EduResource.create({
    authorId: String(userId),
    authorName,
    title: value.title,
    description: value.description,
    category: value.category,
    storedFilename: req.file.filename,
    fileName: req.file.originalname,
    fileSizeBytes: req.file.size,
    mimeType: req.file.mimetype,
    sha256Hash,
    docId: previousResource ? previousResource.docId : undefined,
    previousResourceId: previousResource ? previousResource._id : null,
  });

  if (!previousResource) {
    resource.docId = String(resource._id);
    await resource.save();
  }

  // Awaited so the response's chainStatus is accurate immediately (chain
  // confirmation is typically ~1 block, a few seconds) rather than the
  // client having to poll GET /:id afterward to see whether it landed.
  // Failure here never fails the upload itself — see anchorOnChain's
  // comment.
  await anchorOnChain(resource);

  res.status(201).json({ ok: true, resource: toPublicResource(resource) });
}));

// GET /api/edu — browse published resources, newest first, optionally
// filtered by category. Public — no auth wall on material meant to help
// onboard people who aren't logged in yet.
router.get('/', limiters.lenient, asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const filter = { status: 'published' };
  if (req.query.category && CATEGORIES.includes(req.query.category)) {
    filter.category = req.query.category;
  }

  const [resources, total] = await Promise.all([
    EduResource.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    EduResource.countDocuments(filter),
  ]);

  res.json({
    ok: true,
    resources: resources.map(toPublicResource),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    categories: CATEGORIES,
  });
}));

// GET /api/edu/rewards/rates — public, returns the MLPTS/KES reward rates so
// the frontend can display "earn 3.5 MLPTS per view" etc. without hardcoding.
router.get('/rewards/rates', limiters.lenient, asyncHandler(async (_req, res) => {
  res.json({ ok: true, rates: getRewardRates() });
}));

// ── Courses ──────────────────────────────────────────────────────────────
// A course is an ordered sequence of published resources. Enrollment tracks
// which resources a learner has completed; finishing every resource issues a
// certificate whose hash is anchored on-chain under `cert-<code>`.
// These routes must stay above GET /:id so "courses" is not parsed as a
// resource id.

// POST /api/edu/courses — create a course from existing published resources.
router.post('/courses', auth, limiters.standard, asyncHandler(async (req, res) => {
  const { error, value } = createCourseSchema.validate(req.body || {});
  if (error) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, error.details[0].message, 400);
  }

  const found = await EduResource.find({
    _id: { $in: value.resourceIds },
    status: 'published',
  }).select('_id').lean();
  const foundIds = new Set((found || []).map((r) => String(r._id)));
  const missing = value.resourceIds.filter((id) => !foundIds.has(String(id)));
  if (missing.length > 0) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'One or more resources are not available', 400);
  }

  const userId = currentUserId(req);
  const course = await EduCourse.create({
    authorId: String(userId),
    authorName: displayName(req.user),
    title: value.title,
    description: value.description,
    category: value.category,
    resourceIds: value.resourceIds,
  });

  res.status(201).json({
    ok: true,
    course: toPublicCourse(course, { resourceCount: value.resourceIds.length, enrollmentCount: 0 }),
  });
}));

// GET /api/edu/courses — browse published courses. Public.
router.get('/courses', limiters.lenient, asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const filter = { status: 'published' };
  if (req.query.category && CATEGORIES.includes(req.query.category)) {
    filter.category = req.query.category;
  }

  const [courses, total] = await Promise.all([
    EduCourse.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    EduCourse.countDocuments(filter),
  ]);

  const publicCourses = await Promise.all(
    (courses || []).map(async (c) => toPublicCourse(c, {
      resourceCount: (c.resourceIds || []).length,
      enrollmentCount: await EduEnrollment.countDocuments({ courseId: c._id }),
    }))
  );

  res.json({
    ok: true,
    courses: publicCourses,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    categories: CATEGORIES,
  });
}));

// GET /api/edu/enrollments/mine — the caller's enrollments with course summaries.
router.get('/enrollments/mine', auth, limiters.lenient, asyncHandler(async (req, res) => {
  const userId = String(currentUserId(req));
  const enrollments = await EduEnrollment.find({ userId }).sort({ createdAt: -1 }).lean();
  const courseIds = enrollments.map((e) => e.courseId);
  const courses = courseIds.length > 0 ? await EduCourse.find({ _id: { $in: courseIds } }).lean() : [];
  const byId = new Map((courses || []).map((c) => [String(c._id), c]));

  res.json({
    ok: true,
    enrollments: enrollments.map((e) => ({
      enrollment: toPublicEnrollment(e),
      course: byId.has(String(e.courseId)) ? toPublicCourse(byId.get(String(e.courseId))) : null,
    })),
  });
}));

// GET /api/edu/certificates/:code — public certificate record plus an
// independent check against the on-chain anchor when one exists.
router.get('/certificates/:code', limiters.lenient, asyncHandler(async (req, res) => {
  const code = String(req.params.code || '').trim();
  const enrollment = await EduEnrollment.findOne({ certificateCode: code }).lean();
  if (!enrollment) {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Certificate not found', 404);
  }
  const course = await EduCourse.findById(enrollment.courseId).lean();

  const recomputedHash = certificateHashFor({
    code: enrollment.certificateCode,
    courseId: enrollment.courseId,
    recipientId: enrollment.userId,
    recipientName: enrollment.recipientName,
    courseTitle: course?.title || '',
    issuedAt: enrollment.certificateIssuedAt,
  });
  const digestMatches = recomputedHash === enrollment.certificateHash;

  let onChainVerified = false;
  let reason;
  if (enrollment.certificateChainStatus === 'registered' && enrollment.certificateChainRecordId) {
    try {
      const history = await getVersionHistory(`cert-${enrollment.certificateCode}`);
      const record = history.find((r) => r.record_id === enrollment.certificateChainRecordId) || null;
      onChainVerified = Boolean(record && record.sha256_hash === enrollment.certificateHash);
      if (!onChainVerified) reason = record ? 'chain-hash-mismatch' : 'chain-record-missing';
    } catch (err) {
      reason = 'chain-unreachable';
      logger.warn('edu', 'chain query failed during certificate verify', {
        code: enrollment.certificateCode,
        error: err.message,
      });
    }
  } else {
    reason = enrollment.certificateChainStatus === 'failed' ? 'anchoring-failed' : 'not-anchored';
  }

  res.json({
    ok: true,
    certificate: {
      code: enrollment.certificateCode,
      hash: enrollment.certificateHash,
      recipientName: enrollment.recipientName,
      courseId: String(enrollment.courseId),
      courseTitle: course?.title || '',
      issuedAt: enrollment.certificateIssuedAt,
      completedAt: enrollment.completedAt,
      valid: digestMatches,
      onChainVerified,
      reason: digestMatches ? reason : 'digest-mismatch',
      chain: {
        status: enrollment.certificateChainStatus,
        recordId: enrollment.certificateChainRecordId || undefined,
        error: enrollment.certificateChainStatus === 'failed' ? enrollment.certificateChainError : undefined,
      },
    },
  });
}));

// GET /api/edu/courses/:id — course detail with ordered resources and, when
// authenticated, the caller's own enrollment/progress.
router.get('/courses/:id', optionalAuth, limiters.lenient, asyncHandler(async (req, res) => {
  if (!OBJECT_ID_RE.test(req.params.id)) {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Course not found', 404);
  }
  const course = await EduCourse.findOne({ _id: req.params.id, status: 'published' });
  if (!course) throw new AppError(ErrorCodes.NOT_FOUND, 'Course not found', 404);

  const [resources, enrollmentCount] = await Promise.all([
    loadPublishedResourcesInOrder(course),
    EduEnrollment.countDocuments({ courseId: course._id }),
  ]);

  let enrollment = null;
  const userId = req.user ? currentUserId(req) : null;
  if (userId) {
    const doc = await EduEnrollment.findOne({ courseId: course._id, userId: String(userId) });
    if (doc) enrollment = toPublicEnrollment(doc);
  }

  res.json({
    ok: true,
    course: {
      ...toPublicCourse(course, { resourceCount: resources.length, enrollmentCount }),
      resources,
      enrollment,
    },
  });
}));

// POST /api/edu/courses/:id/enroll — idempotent enrollment.
router.post('/courses/:id/enroll', auth, limiters.standard, asyncHandler(async (req, res) => {
  if (!OBJECT_ID_RE.test(req.params.id)) {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Course not found', 404);
  }
  const course = await EduCourse.findOne({ _id: req.params.id, status: 'published' });
  if (!course) throw new AppError(ErrorCodes.NOT_FOUND, 'Course not found', 404);

  const userId = String(currentUserId(req));
  let enrollment = await EduEnrollment.findOne({ courseId: course._id, userId });
  if (enrollment) {
    return res.json({ ok: true, enrollment: toPublicEnrollment(enrollment) });
  }

  enrollment = await EduEnrollment.create({
    courseId: course._id,
    userId,
    recipientName: displayName(req.user),
  });
  res.status(201).json({ ok: true, enrollment: toPublicEnrollment(enrollment) });
}));

// POST /api/edu/courses/:id/progress — mark one resource complete. Completing
// the final published resource completes the course and issues the
// certificate (anchored on-chain best-effort).
router.post('/courses/:id/progress', auth, limiters.standard, asyncHandler(async (req, res) => {
  if (!OBJECT_ID_RE.test(req.params.id)) {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Course not found', 404);
  }
  const { error, value } = progressSchema.validate(req.body || {});
  if (error) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, error.details[0].message, 400);
  }

  const course = await EduCourse.findOne({ _id: req.params.id, status: 'published' });
  if (!course) throw new AppError(ErrorCodes.NOT_FOUND, 'Course not found', 404);

  const userId = String(currentUserId(req));
  const enrollment = await EduEnrollment.findOne({ courseId: course._id, userId });
  if (!enrollment) {
    throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'Enroll in the course first', 403);
  }

  const published = await EduResource.find({
    _id: { $in: course.resourceIds },
    status: 'published',
  }).select('_id').lean();
  const effectiveIds = (course.resourceIds || []).map(String).filter((id) => (published || []).some((p) => String(p._id) === id));

  if (!effectiveIds.includes(String(value.resourceId))) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'That resource is not part of this course', 400);
  }

  const completed = (enrollment.completedResourceIds || []).map(String);
  if (!completed.includes(String(value.resourceId))) {
    enrollment.completedResourceIds.push(value.resourceId);
    completed.push(String(value.resourceId));
  }

  const allComplete = effectiveIds.length > 0 && effectiveIds.every((id) => completed.includes(id));
  let certificateJustIssued = false;

  if (allComplete && enrollment.status !== 'completed') {
    const issuedAt = new Date();
    const code = `MLC-EDU-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const recipientName = displayName(req.user);
    enrollment.status = 'completed';
    enrollment.completedAt = issuedAt;
    enrollment.recipientName = recipientName;
    enrollment.certificateCode = code;
    enrollment.certificateIssuedAt = issuedAt;
    enrollment.certificateChainStatus = 'pending';
    enrollment.certificateChainError = '';
    enrollment.certificateHash = certificateHashFor({
      code,
      courseId: course._id,
      recipientId: userId,
      recipientName,
      courseTitle: course.title,
      issuedAt,
    });
    await enrollment.save();
    await anchorCertificate(enrollment);
    certificateJustIssued = true;
  } else {
    await enrollment.save();
  }

  res.json({
    ok: true,
    enrollment: toPublicEnrollment(enrollment),
    certificateIssued: certificateJustIssued,
  });
}));

// DELETE /api/edu/courses/:id — author or admin soft-removes a course.
router.delete('/courses/:id', auth, asyncHandler(async (req, res) => {
  if (!OBJECT_ID_RE.test(req.params.id)) {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Course not found', 404);
  }
  const course = await EduCourse.findById(req.params.id);
  if (!course || course.status === 'removed') {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Course not found', 404);
  }
  const userId = String(currentUserId(req));
  const isAuthor = String(course.authorId) === userId;
  const isAdmin = req.user?.role === 'admin' || req.user?.role === 'superadmin';
  if (!isAuthor && !isAdmin) {
    throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'Only the author or an admin can remove this course', 403);
  }
  course.status = 'removed';
  await course.save();
  res.json({ ok: true });
}));

// GET /api/edu/:id — one resource's metadata.
router.get('/:id', limiters.lenient, asyncHandler(async (req, res) => {
  const resource = await EduResource.findOne({ _id: req.params.id, status: 'published' });
  if (!resource) throw new AppError(ErrorCodes.NOT_FOUND, 'Resource not found', 404);
  res.json({ ok: true, resource: toPublicResource(resource) });
}));

// GET /api/edu/:id/download — stream the real file back, counted. Auth
// required so the author can be rewarded (13 KES per unique downloader). If
// the reward fails (author has no wallet, self-download, already rewarded
// this user) the file is still served — the download itself is never blocked
// by a reward failure.
router.get('/:id/download', auth, limiters.lenient, asyncHandler(async (req, res) => {
  const resource = await EduResource.findOne({ _id: req.params.id, status: 'published' });
  if (!resource) throw new AppError(ErrorCodes.NOT_FOUND, 'Resource not found', 404);

  const viewerId = req.user?.id || req.user?._id;

  // Best-effort reward: fire-and-forget so a slow or failing reward tx never
  // blocks the actual file download. Errors are logged by the service.
  if (viewerId) {
    rewardForInteraction({ resourceId: String(resource._id), viewerId: String(viewerId), type: 'download' })
      .catch((err) => logger.warn('edu', 'download reward failed', { resourceId: String(resource._id), viewerId, error: err.message }));
  }

  // path.basename strips any directory component — storedFilename is
  // generated server-side (see middleware/upload.js) so this isn't
  // attacker-controlled today, but the same hardening kycController.js and
  // withdrawalAml.js apply to their own file-serving routes costs nothing
  // and keeps this route safe if that ever changes.
  const filePath = path.join(EDU_UPLOAD_DIR, path.basename(resource.storedFilename));

  res.download(filePath, resource.fileName, (err) => {
    if (err && !res.headersSent) res.status(404).json({ ok: false, error: 'File not found' });
  });
}));

// POST /api/edu/:id/view — record that the authenticated user viewed this
// resource and reward the author (7 KES per unique viewer). Returns whether
// a reward was actually granted (no reward for self-views, duplicate views,
// or authors without a connected wallet).
router.post('/:id/view', auth, limiters.lenient, asyncHandler(async (req, res) => {
  const resourceId = req.params.id;
  const viewerId = String(req.user?.id || req.user?._id);

  try {
    const result = await rewardForInteraction({ resourceId, viewerId, type: 'view' });
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err.code === 'RESOURCE_NOT_FOUND') {
      throw new AppError(ErrorCodes.NOT_FOUND, 'Resource not found', 404);
    }
    if (err.code === 'SELF_REWARD_BLOCKED') {
      return res.json({ ok: true, rewarded: false, reason: 'self_reward_blocked' });
    }
    if (err.code === 'WALLET_REQUIRED') {
      return res.json({ ok: true, rewarded: false, reason: 'author_wallet_required' });
    }
    throw err;
  }
}));

// GET /api/edu/:id/verify — recompute the file's CURRENT hash and compare
// it against the hash anchored on-chain at upload time. This is the actual
// point of anchoring: a Mongo column can be edited quietly (by a bug, a
// compromised admin, a bad migration) with nobody the wiser, but an
// on-chain record can't — so this catches tampering a database check alone
// never could.
router.get('/:id/verify', limiters.lenient, asyncHandler(async (req, res) => {
  const resource = await EduResource.findOne({ _id: req.params.id, status: 'published' });
  if (!resource) throw new AppError(ErrorCodes.NOT_FOUND, 'Resource not found', 404);

  const filePath = path.join(EDU_UPLOAD_DIR, path.basename(resource.storedFilename));
  let currentHash;
  try {
    currentHash = await hashFile(filePath);
  } catch (err) {
    throw new AppError(ErrorCodes.NOT_FOUND, 'File not found on disk', 404);
  }

  const unmodifiedSinceUpload = currentHash === resource.sha256Hash;

  if (resource.chainStatus !== 'registered' || !resource.chainRecordId) {
    return res.json({
      ok: true,
      verified: false,
      reason: 'not-anchored',
      unmodifiedSinceUpload,
      currentHash,
      uploadedHash: resource.sha256Hash,
      chain: { status: resource.chainStatus, error: resource.chainStatus === 'failed' ? resource.chainError : undefined },
    });
  }

  let chainRecord = null;
  let chainReachable = true;
  try {
    const history = await getVersionHistory(resource.docId);
    chainRecord = history.find((r) => r.record_id === resource.chainRecordId) || null;
  } catch (err) {
    chainReachable = false;
    logger.warn('edu', 'chain query failed during verify', { resourceId: String(resource._id), error: err.message });
  }

  const matchesChainRecord = Boolean(chainRecord && chainRecord.sha256_hash === currentHash);

  res.json({
    ok: true,
    verified: unmodifiedSinceUpload && matchesChainRecord,
    reason: !chainReachable ? 'chain-unreachable' : !chainRecord ? 'chain-record-missing' : undefined,
    unmodifiedSinceUpload,
    currentHash,
    uploadedHash: resource.sha256Hash,
    chain: {
      status: resource.chainStatus,
      recordId: resource.chainRecordId,
      version: resource.chainVersion,
      onChainHash: chainRecord?.sha256_hash,
    },
  });
}));

// GET /api/edu/:id/history — this resource's full version lineage
// (oldest-first), walking previousResourceId links in Mongo. Kept as a
// local-metadata read rather than a chain query so it stays available even
// when a given version's chain anchor failed or the chain is unreachable.
router.get('/:id/history', limiters.lenient, asyncHandler(async (req, res) => {
  const resource = await EduResource.findOne({ _id: req.params.id, status: 'published' });
  if (!resource) throw new AppError(ErrorCodes.NOT_FOUND, 'Resource not found', 404);

  const versions = await EduResource.find({ docId: resource.docId, status: 'published' }).sort({ createdAt: 1 });
  res.json({ ok: true, versions: versions.map(toPublicResource) });
}));

// DELETE /api/edu/:id — the author or an admin can remove a post. Soft
// delete so downloadCount/history isn't lost and the action is reversible.
router.delete('/:id', auth, asyncHandler(async (req, res) => {
  const resource = await EduResource.findById(req.params.id);
  if (!resource || resource.status === 'removed') {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Resource not found', 404);
  }

  const userId = req.user?.id || req.user?._id;
  const isAuthor = String(resource.authorId) === String(userId);
  const isAdmin = req.user?.role === 'admin' || req.user?.role === 'superadmin';
  if (!isAuthor && !isAdmin) {
    throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'Only the author or an admin can remove this resource', 403);
  }

  resource.status = 'removed';
  await resource.save();
  res.json({ ok: true });
}));

module.exports = router;
