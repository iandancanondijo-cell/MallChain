const request = require('supertest');
const express = require('express');
const paymentRoutes = require('../routes/payment');

describe('legacy /api/payment routes', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/payment', paymentRoutes);

  test.each([
    ['post', '/api/payment/mpesa/initiate', { method: 'mpesa', phone: '254708199147', amountFiat: 100, amountMallcoin: 10 }],
    ['post', '/api/payment/mpesa/confirm', { providerRef: 'mpesa-fake', status: 'success' }],
    ['get', '/api/payment/mpesa/status?providerRef=mpesa-fake', undefined],
  ])('%s %s returns 410 instead of a mock provider reference', async (verb, path, body) => {
    const req = request(app)[verb](path);
    const res = body ? await req.send(body) : await req;

    expect(res.status).toBe(410);
    expect(res.body).toMatchObject({
      error: 'Legacy payment endpoint retired',
      code: 'legacy_payment_endpoint_retired',
      use: ['/api/buy', '/api/mallpoints/purchase'],
    });
    expect(res.body.providerRef).toBeUndefined();
  });
});
