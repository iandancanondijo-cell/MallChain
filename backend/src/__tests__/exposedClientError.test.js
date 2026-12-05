// The global error handler used to flatten every non-AppError into a
// 500-shaped INTERNAL_ERROR body, even when the error carried a 4xx status
// and was deliberately written for the caller. That turned a refused CORS
// origin and a translated M-Pesa refusal into "Internal server error. Please
// try again later." with a 4xx status — a body that contradicts its own
// status and tells the caller nothing. These tests pin the three cases that
// matter: the CORS denial, the exposed route error, and an unexposed fault
// that must still be redacted.
const request = require('supertest');
const express = require('express');
const { errorHandler } = require('../utils/errorHandler');

function buildApp(thrower) {
  const app = express();
  app.get('/boom', (req, res) => thrower(req, res));
  app.use(errorHandler());
  return app;
}

describe('global error handler: exposed client errors', () => {
  test('a refused CORS origin answers 403 cors_origin_denied, not 500', async () => {
    const { getAllowedOrigins } = require('../config');
    const originCheck = getAllowedOrigins();
    const app = buildApp(() => {
      originCheck('https://evil.example', (err) => {
        throw (err || new Error('expected the origin check to reject'));
      });
    });

    const res = await request(app).get('/boom').expect(403);
    expect(res.body.error.code).toBe('cors_origin_denied');
    expect(res.body.error.message).toBe('Not allowed by CORS');
    expect(res.body.error.statusCode).toBe(403);
  });

  test('an exposed 4xx route error keeps its own message and status', async () => {
    const app = buildApp(() => {
      const err = new Error('Your payment line was not reachable.');
      err.status = 400;
      err.expose = true;
      throw err;
    });

    const res = await request(app).get('/boom').expect(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST_FORMAT');
    expect(res.body.error.message).toBe('Your payment line was not reachable.');
  });

  test('an ordinary unexposed error is still redacted to a generic 500', async () => {
    const app = buildApp(() => {
      throw new Error('mongo://user:pass@internal-host connection refused');
    });

    const res = await request(app).get('/boom').expect(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(res.body.error.message).toBe('Internal server error. Please try again later.');
    expect(JSON.stringify(res.body)).not.toMatch(/internal-host|mongo:\/\//);
  });
});
