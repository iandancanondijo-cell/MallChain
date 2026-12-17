/**
 * EDU courses, enrollment and certification.
 *
 * Pins down the contract of the course layer added on top of the resource
 * library:
 *  - a course only accepts published resources, in the order given;
 *  - enrollment is authenticated and idempotent;
 *  - progress can only be recorded for a resource that belongs to the course,
 *    after enrolling;
 *  - completing the last resource flips the enrollment to completed, issues a
 *    certificate code/hash, and anchors that hash on-chain under
 *    `cert-<code>` (best-effort);
 *  - the public certificate endpoint recomputes the digest, checks the chain
 *    record, and never leaks the recipient's user id.
 */
const express = require('express');
const request = require('supertest');
const crypto = require('crypto');

const R1 = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const R2 = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const R3 = 'cccccccccccccccccccccccc';
const C1 = 'dddddddddddddddddddddddd';

const mockState = { user: null };

jest.mock('../middleware/auth', () =>
  jest.fn((req, res, next) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { _id: id, id, name: req.headers['x-test-name'] || 'Learner', role: req.headers['x-test-role'] || 'user' };
    next();
  })
);

jest.mock('../middleware/optionalAuth', () =>
  jest.fn((req, res, next) => {
    const id = req.headers['x-test-user'];
    req.user = id ? { _id: id, id, name: req.headers['x-test-name'] || 'Learner', role: req.headers['x-test-role'] || 'user' } : null;
    next();
  })
);

jest.mock('../middleware/rateLimiter', () => ({
  limiters: {
    standard: (req, res, next) => next(),
    lenient: (req, res, next) => next(),
  },
}));

jest.mock('../middleware/upload', () => ({
  uploadEduResource: { single: () => (req, res, next) => next() },
  EDU_UPLOAD_DIR: '/tmp',
}));

jest.mock('../services/eduTxBuilder', () => ({
  registerDocumentFromMnemonic: jest.fn(),
  getVersionHistory: jest.fn(),
}));

jest.mock('../services/eduRewardService', () => ({
  rewardForInteraction: jest.fn(),
  getRewardRates: jest.fn(),
}));

jest.mock('../models/EduResource', () => ({ find: jest.fn() }));
jest.mock('../models/EduCourse', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/EduEnrollment', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/user', () => ({ findById: jest.fn() }));

const { registerDocumentFromMnemonic, getVersionHistory } = require('../services/eduTxBuilder');
const EduResource = require('../models/EduResource');
const EduCourse = require('../models/EduCourse');
const EduEnrollment = require('../models/EduEnrollment');
const eduRouter = require('../routes/edu');
const { errorHandler } = require('../utils/errorHandler');

function query(doc) {
  const node = {
    select: jest.fn(() => node),
    sort: jest.fn(() => node),
    skip: jest.fn(() => node),
    limit: jest.fn(() => node),
    lean: jest.fn(() => Promise.resolve(doc)),
    then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
    catch: (reject) => Promise.resolve(doc).catch(reject),
    finally: (fn) => Promise.resolve(doc).finally(fn),
  };
  return node;
}

function resource(id, over = {}) {
  return {
    _id: id,
    authorId: 'author-1',
    authorName: 'Author',
    title: `Resource ${id.slice(0, 4)}`,
    description: 'desc',
    category: 'general',
    fileName: 'guide.pdf',
    fileSizeBytes: 1024,
    mimeType: 'application/pdf',
    downloadCount: 0,
    viewCount: 0,
    docId: id,
    previousResourceId: null,
    chainStatus: 'registered',
    chainRecordId: 'rec',
    chainVersion: 1,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...over,
  };
}

function makeEnrollment(over = {}) {
  const doc = {
    _id: 'enr-1',
    courseId: C1,
    userId: 'u1',
    recipientName: 'Learner',
    completedResourceIds: [],
    status: 'enrolled',
    enrolledAt: new Date('2026-01-02'),
    completedAt: null,
    certificateCode: undefined,
    certificateHash: '',
    certificateIssuedAt: null,
    certificateChainStatus: 'pending',
    certificateChainRecordId: '',
    certificateChainError: '',
    ...over,
  };
  doc.save = jest.fn(async () => doc);
  return doc;
}

function courseDoc(over = {}) {
  return {
    _id: C1,
    authorId: 'u1',
    authorName: 'Author',
    title: 'Blockchain 101',
    description: 'Start here',
    category: 'blockchain-basics',
    resourceIds: [R1, R2],
    status: 'published',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...over,
  };
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/edu', eduRouter);
  app.use(errorHandler());
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.OPERATOR_MNEMONIC;
  mockState.user = null;
  EduResource.find.mockImplementation(() => query([]));
  EduCourse.find.mockImplementation(() => query([]));
  EduCourse.findOne.mockImplementation(() => query(null));
  EduCourse.findById.mockImplementation(() => query(null));
  EduCourse.countDocuments.mockResolvedValue(0);
  EduEnrollment.find.mockImplementation(() => query([]));
  EduEnrollment.findOne.mockImplementation(() => query(null));
  EduEnrollment.countDocuments.mockResolvedValue(0);
});

describe('POST /api/edu/courses', () => {
  test('creates a course from published resources preserving order', async () => {
    EduResource.find.mockImplementation(() => query([resource(R1), resource(R2)]));
    EduCourse.create.mockImplementation(async (doc) => ({ _id: C1, ...doc }));

    const res = await request(buildApp())
      .post('/api/edu/courses')
      .set('x-test-user', 'u1')
      .send({ title: 'Blockchain 101', description: 'Start here', category: 'blockchain-basics', resourceIds: [R2, R1] });

    expect(res.status).toBe(201);
    expect(res.body.course).toMatchObject({
      id: C1,
      authorId: 'u1',
      title: 'Blockchain 101',
      category: 'blockchain-basics',
      resourceCount: 2,
      enrollmentCount: 0,
    });
    expect(EduCourse.create.mock.calls[0][0].resourceIds).toEqual([R2, R1]);
  });

  test('refuses resources that are not published', async () => {
    EduResource.find.mockImplementation(() => query([resource(R1)]));

    const res = await request(buildApp())
      .post('/api/edu/courses')
      .set('x-test-user', 'u1')
      .send({ title: 'Blockchain 101', resourceIds: [R1, R3] });

    expect(res.status).toBe(400);
    expect(res.body.error?.message || res.body.error).toContain('not available');
    expect(EduCourse.create).not.toHaveBeenCalled();
  });

  test('rejects an empty or malformed resource list', async () => {
    const res = await request(buildApp())
      .post('/api/edu/courses')
      .set('x-test-user', 'u1')
      .send({ title: 'Blockchain 101', resourceIds: [] });

    expect(res.status).toBe(400);
    expect(EduCourse.create).not.toHaveBeenCalled();
  });

  test('requires authentication', async () => {
    const res = await request(buildApp()).post('/api/edu/courses').send({ title: 'Blockchain 101', resourceIds: [R1] });
    expect(res.status).toBe(401);
  });
});

describe('GET /api/edu/courses', () => {
  test('lists published courses with resource and enrollment counts', async () => {
    EduCourse.find.mockImplementation(() => query([courseDoc()]));
    EduCourse.countDocuments.mockResolvedValue(1);
    EduEnrollment.countDocuments.mockResolvedValue(3);

    const res = await request(buildApp()).get('/api/edu/courses');

    expect(res.status).toBe(200);
    expect(res.body.courses).toEqual([
      expect.objectContaining({
        id: C1,
        title: 'Blockchain 101',
        resourceCount: 2,
        enrollmentCount: 3,
      }),
    ]);
    expect(EduCourse.find).toHaveBeenCalledWith({ status: 'published' });
  });
});

describe('GET /api/edu/courses/:id', () => {
  test('returns ordered published resources and the caller enrollment', async () => {
    EduCourse.findOne.mockResolvedValue(courseDoc());
    EduResource.find.mockImplementation(() => query([resource(R2), resource(R1), resource(R3, { status: 'removed' })]));
    EduEnrollment.countDocuments.mockResolvedValue(1);
    EduEnrollment.findOne.mockImplementation(() =>
      query(makeEnrollment({ completedResourceIds: [R1] }))
    );

    const res = await request(buildApp()).get(`/api/edu/courses/${C1}`).set('x-test-user', 'u1');

    expect(res.status).toBe(200);
    expect(res.body.course.resources.map((r) => r.id)).toEqual([R1, R2]);
    expect(res.body.course.enrollment).toMatchObject({
      status: 'enrolled',
      completedResourceIds: [R1],
    });
  });

  test('omits enrollment for anonymous callers', async () => {
    EduCourse.findOne.mockResolvedValue(courseDoc());
    EduResource.find.mockImplementation(() => query([resource(R1), resource(R2)]));

    const res = await request(buildApp()).get(`/api/edu/courses/${C1}`);

    expect(res.status).toBe(200);
    expect(res.body.course.enrollment).toBeNull();
    expect(EduEnrollment.findOne).not.toHaveBeenCalled();
  });

  test('404s for a malformed course id', async () => {
    const res = await request(buildApp()).get('/api/edu/courses/not-an-id');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/edu/courses/:id/enroll', () => {
  test('creates an enrollment once and returns it on repeats', async () => {
    EduCourse.findOne.mockResolvedValue(courseDoc());
    const existing = null;
    EduEnrollment.findOne.mockImplementation(() => query(existing));
    EduEnrollment.create.mockImplementation(async (doc) => makeEnrollment(doc));

    const first = await request(buildApp())
      .post(`/api/edu/courses/${C1}/enroll`)
      .set('x-test-user', 'u1')
      .send({});

    expect(first.status).toBe(201);
    expect(first.body.enrollment.status).toBe('enrolled');
    expect(EduEnrollment.create).toHaveBeenCalledTimes(1);

    EduEnrollment.findOne.mockImplementation(() => query(makeEnrollment({ _id: 'enr-existing' })));
    const second = await request(buildApp())
      .post(`/api/edu/courses/${C1}/enroll`)
      .set('x-test-user', 'u1')
      .send({});

    expect(second.status).toBe(200);
    expect(second.body.enrollment.id).toBe('enr-existing');
    expect(EduEnrollment.create).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/edu/courses/:id/progress', () => {
  test('refuses progress before enrollment', async () => {
    EduCourse.findOne.mockResolvedValue(courseDoc());
    EduEnrollment.findOne.mockImplementation(() => query(null));

    const res = await request(buildApp())
      .post(`/api/edu/courses/${C1}/progress`)
      .set('x-test-user', 'u1')
      .send({ resourceId: R1 });

    expect(res.status).toBe(403);
  });

  test('refuses a resource that is not part of the course', async () => {
    EduCourse.findOne.mockResolvedValue(courseDoc());
    EduEnrollment.findOne.mockImplementation(() => query(makeEnrollment()));
    EduResource.find.mockImplementation(() => query([resource(R1), resource(R2)]));

    const res = await request(buildApp())
      .post(`/api/edu/courses/${C1}/progress`)
      .set('x-test-user', 'u1')
      .send({ resourceId: R3 });

    expect(res.status).toBe(400);
    expect(res.body.error?.message || res.body.error).toContain('not part of this course');
  });

  test('completes the course and anchors a certificate on the final resource', async () => {
    process.env.OPERATOR_MNEMONIC = 'test operator mnemonic';
    EduCourse.findOne.mockResolvedValue(courseDoc());
    const enrollment = makeEnrollment({ completedResourceIds: [R1] });
    EduEnrollment.findOne.mockImplementation(() => query(enrollment));
    EduResource.find.mockImplementation(() => query([resource(R1), resource(R2)]));
    registerDocumentFromMnemonic.mockResolvedValue({ txHash: 'tx1', height: 10 });
    getVersionHistory.mockImplementation(async () => [
      { record_id: 'rec-cert-1', sha256_hash: enrollment.certificateHash },
    ]);

    const res = await request(buildApp())
      .post(`/api/edu/courses/${C1}/progress`)
      .set('x-test-user', 'u1')
      .set('x-test-name', 'Jane Learner')
      .send({ resourceId: R2 });

    expect(res.status).toBe(200);
    expect(res.body.certificateIssued).toBe(true);
    expect(res.body.enrollment.status).toBe('completed');
    expect(res.body.enrollment.completedResourceIds).toEqual([R1, R2]);

    const cert = res.body.enrollment.certificate;
    expect(cert.code).toMatch(/^MLC-EDU-[0-9A-F]{12}$/);
    expect(cert.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(cert.chain.status).toBe('registered');
    expect(cert.chain.recordId).toBe('rec-cert-1');

    expect(registerDocumentFromMnemonic).toHaveBeenCalledWith({
      mnemonic: 'test operator mnemonic',
      uploader: 'u1',
      docId: `cert-${cert.code}`,
      sha256Hash: cert.hash,
      parentRecordId: '',
    });
  });

  test('still issues the certificate when chain anchoring fails', async () => {
    process.env.OPERATOR_MNEMONIC = 'test operator mnemonic';
    EduCourse.findOne.mockResolvedValue(courseDoc({ resourceIds: [R1] }));
    const enrollment = makeEnrollment({ completedResourceIds: [] });
    EduEnrollment.findOne.mockImplementation(() => query(enrollment));
    EduResource.find.mockImplementation(() => query([resource(R1)]));
    registerDocumentFromMnemonic.mockRejectedValue(new Error('node down'));

    const res = await request(buildApp())
      .post(`/api/edu/courses/${C1}/progress`)
      .set('x-test-user', 'u1')
      .send({ resourceId: R1 });

    expect(res.status).toBe(200);
    expect(res.body.certificateIssued).toBe(true);
    expect(res.body.enrollment.certificate.chain.status).toBe('failed');
    expect(res.body.enrollment.certificate.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('does not issue a certificate while resources remain', async () => {
    EduCourse.findOne.mockResolvedValue(courseDoc());
    const enrollment = makeEnrollment();
    EduEnrollment.findOne.mockImplementation(() => query(enrollment));
    EduResource.find.mockImplementation(() => query([resource(R1), resource(R2)]));

    const res = await request(buildApp())
      .post(`/api/edu/courses/${C1}/progress`)
      .set('x-test-user', 'u1')
      .send({ resourceId: R1 });

    expect(res.status).toBe(200);
    expect(res.body.certificateIssued).toBe(false);
    expect(res.body.enrollment.status).toBe('enrolled');
    expect(res.body.enrollment.certificate).toBeNull();
    expect(registerDocumentFromMnemonic).not.toHaveBeenCalled();
  });
});

describe('GET /api/edu/certificates/:code', () => {
  const issuedAt = new Date('2026-02-01T12:00:00.000Z');

  function certHash(over = {}) {
    const payload = {
      v: 1,
      code: 'MLC-EDU-ABCDEF123456',
      courseId: C1,
      recipientId: 'u1',
      recipientName: 'Jane Learner',
      courseTitle: 'Blockchain 101',
      issuedAt: issuedAt.toISOString(),
      ...over,
    };
    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  function issuedEnrollment(over = {}) {
    return makeEnrollment({
      recipientName: 'Jane Learner',
      status: 'completed',
      completedAt: issuedAt,
      certificateCode: 'MLC-EDU-ABCDEF123456',
      certificateHash: certHash(),
      certificateIssuedAt: issuedAt,
      certificateChainStatus: 'registered',
      certificateChainRecordId: 'rec-cert-9',
      ...over,
    });
  }

  test('verifies digest and on-chain record, and hides the user id', async () => {
    const enrollment = issuedEnrollment();
    EduEnrollment.findOne.mockImplementation(() => query(enrollment));
    EduCourse.findById.mockImplementation(() => query(courseDoc()));
    getVersionHistory.mockResolvedValue([
      { record_id: 'rec-cert-9', sha256_hash: enrollment.certificateHash },
    ]);

    const res = await request(buildApp()).get('/api/edu/certificates/MLC-EDU-ABCDEF123456');

    expect(res.status).toBe(200);
    expect(res.body.certificate).toMatchObject({
      code: 'MLC-EDU-ABCDEF123456',
      recipientName: 'Jane Learner',
      courseTitle: 'Blockchain 101',
      valid: true,
      onChainVerified: true,
    });
    expect(res.body.certificate).not.toHaveProperty('userId');
    expect(res.body.certificate).not.toHaveProperty('recipientId');
  });

  test('flags a tampered digest as invalid', async () => {
    const enrollment = issuedEnrollment({ certificateHash: 'f'.repeat(64) });
    EduEnrollment.findOne.mockImplementation(() => query(enrollment));
    EduCourse.findById.mockImplementation(() => query(courseDoc()));
    getVersionHistory.mockResolvedValue([]);

    const res = await request(buildApp()).get('/api/edu/certificates/MLC-EDU-ABCDEF123456');

    expect(res.status).toBe(200);
    expect(res.body.certificate.valid).toBe(false);
    expect(res.body.certificate.reason).toBe('digest-mismatch');
    expect(res.body.certificate.onChainVerified).toBe(false);
  });

  test('reports chain unreachable without claiming the certificate invalid', async () => {
    EduEnrollment.findOne.mockImplementation(() => query(issuedEnrollment()));
    EduCourse.findById.mockImplementation(() => query(courseDoc()));
    getVersionHistory.mockRejectedValue(new Error('timeout'));

    const res = await request(buildApp()).get('/api/edu/certificates/MLC-EDU-ABCDEF123456');

    expect(res.status).toBe(200);
    expect(res.body.certificate.valid).toBe(true);
    expect(res.body.certificate.onChainVerified).toBe(false);
    expect(res.body.certificate.reason).toBe('chain-unreachable');
  });

  test('404s for an unknown code', async () => {
    EduEnrollment.findOne.mockImplementation(() => query(null));
    const res = await request(buildApp()).get('/api/edu/certificates/MLC-EDU-NOPE');
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/edu/courses/:id', () => {
  test('forbids non-authors and lets the author remove the course', async () => {
    const course = { ...courseDoc(), save: jest.fn(async () => {}) };
    EduCourse.findById.mockImplementation(() => query(course));

    const forbidden = await request(buildApp())
      .delete(`/api/edu/courses/${C1}`)
      .set('x-test-user', 'u2');
    expect(forbidden.status).toBe(403);
    expect(course.status).toBe('published');

    const ok = await request(buildApp())
      .delete(`/api/edu/courses/${C1}`)
      .set('x-test-user', 'u1');
    expect(ok.status).toBe(200);
    expect(course.status).toBe('removed');
  });
});
