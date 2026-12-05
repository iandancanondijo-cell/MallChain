const express = require('express');
const request = require('supertest');

const USER = { _id: '6acee6c8bea872b4c209d4e6', role: 'user' };

jest.mock('../middleware/auth', () => (req, _res, next) => {
  req.user = USER;
  next();
});

jest.mock('../middleware/rateLimiter', () => ({
  limiters: {
    strict: (_req, _res, next) => next(),
    standard: (_req, _res, next) => next(),
  },
}));

jest.mock('../controllers/kycController', () => ({
  uploadDocument: jest.fn((req, res) => res.json({
    ok: true,
    bufferLength: req.file?.buffer?.length ?? 0,
    diskPath: req.file?.path ?? null,
  })),
  submitKYC: jest.fn((_req, res) => res.json({ ok: true })),
  getDocument: jest.fn(),
  runAMLCheck: jest.fn(),
  getKYCStatus: jest.fn(),
  saveDraft: jest.fn(),
  getDraft: jest.fn(),
  clearDraft: jest.fn(),
}));

// The erasure routes are registered on the same router; keep their model and
// audit dependencies inert without replacing the real Joi/Multer middleware.
jest.mock('../models/kyc', () => ({ find: jest.fn() }));
jest.mock('../models/AuditLog', () => ({ create: jest.fn() }));
jest.mock('../utils/logger', () => ({ error: jest.fn() }));

const kycController = require('../controllers/kycController');
const { KYC_MAX_BYTES } = require('../middleware/upload');
const { errorHandler } = require('../utils/errorHandler');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function validSubmission() {
  return {
    firstName: 'Ada',
    lastName: 'Okoth',
    dateOfBirth: '1990-01-01',
    nationality: 'Kenyan',
    address: '1 Test Street',
    city: 'Nairobi',
    country: 'Kenya',
    postalCode: '00100',
    phoneNumber: '+254708199147',
    idType: 'national_id',
    idNumber: 'SYNTHETIC-ID',
    idExpiry: '2030-01-01',
    occupation: 'Engineer',
    sourceOfFunds: 'Salary',
    annualIncome: '1000000',
  };
}

let app;

beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/api/kyc', require('../routes/kyc'));
  app.use(errorHandler());
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('POST /api/kyc/document', () => {
  test('passes a valid PNG to the controller as an in-memory buffer', async () => {
    const res = await request(app)
      .post('/api/kyc/document')
      .attach('document', PNG, { filename: 'synthetic-id.png', contentType: 'image/png' })
      .field('side', 'front');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, bufferLength: PNG.length, diskPath: null });
    expect(kycController.uploadDocument).toHaveBeenCalledTimes(1);
  });

  test('answers an unsupported MIME type with 400', async () => {
    const res = await request(app)
      .post('/api/kyc/document')
      .attach('document', Buffer.from('#!/bin/sh'), {
        filename: 'synthetic.txt',
        contentType: 'text/plain',
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Only PNG, JPG, or PDF/);
    expect(kycController.uploadDocument).not.toHaveBeenCalled();
  });

  test('answers an oversized document with 413 before the controller', async () => {
    const res = await request(app)
      .post('/api/kyc/document')
      .attach('document', Buffer.alloc(KYC_MAX_BYTES + 1, 1), {
        filename: 'synthetic-large.png',
        contentType: 'image/png',
      });

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/10 MB upload limit/);
    expect(kycController.uploadDocument).not.toHaveBeenCalled();
  });

  test('answers an unexpected file field with 400', async () => {
    const res = await request(app)
      .post('/api/kyc/document')
      .attach('other', PNG, { filename: 'synthetic.png', contentType: 'image/png' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/document field/);
    expect(kycController.uploadDocument).not.toHaveBeenCalled();
  });
});

describe('POST /api/kyc/submit document relationships', () => {
  test('rejects a one-sided dual-document submission', async () => {
    const res = await request(app)
      .post('/api/kyc/submit')
      .send({ ...validSubmission(), idFrontUrl: 'front-synthetic.png' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ ok: false, error: 'validation_failed' });
    expect(res.body.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringMatching(/idBackUrl/) }),
    ]));
    expect(kycController.submitKYC).not.toHaveBeenCalled();
  });

  test('accepts a complete dual-document submission', async () => {
    const res = await request(app)
      .post('/api/kyc/submit')
      .send({
        ...validSubmission(),
        idFrontUrl: 'front-synthetic.png',
        idBackUrl: 'back-synthetic.png',
      });

    expect(res.status).toBe(200);
    expect(kycController.submitKYC).toHaveBeenCalledTimes(1);
  });

  test('keeps the legacy single-document submission accepted', async () => {
    const res = await request(app)
      .post('/api/kyc/submit')
      .send({ ...validSubmission(), idDocumentUrl: 'synthetic-id.png' });

    expect(res.status).toBe(200);
    expect(kycController.submitKYC).toHaveBeenCalledTimes(1);
  });
});
