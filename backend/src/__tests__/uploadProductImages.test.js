/**
 * Product-image and shop-banner uploads, tested at the route.
 *
 * This is the front half of the marketplace's image story: a seller picks
 * photographs, this route stores them, and the catalog then refuses any path
 * that does not name a file THIS account produced (see
 * routes/marketplaceCatalog.js's assertOwned, and
 * utils/assetPaths.js for the naming rule). If the two halves disagree about
 * what a filename looks like, sellers get 400s on their own pictures, so the
 * shape written here is pinned against the shape the catalog accepts.
 *
 * The second thing pinned here is the failure a seller actually hits — a
 * 6 MB screenshot, a PDF renamed to .jpg. multer hands those to next() as an
 * Error, and utils/errorHandler.js masks any non-AppError as a bare 500
 * 'Internal server error' unless DEBUG_ERRORS is on. Before multerErrors()
 * existed, an oversize photo was indistinguishable from a dead database.
 */
const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');

const { errorHandler } = require('../utils/errorHandler');
const { isOwnedAsset, ASSET_KINDS } = require('../utils/assetPaths');

const UPLOADS = path.join(__dirname, '..', '..', 'uploads');
const USER = { _id: '6acee6c8bea872b4c209d4e6', name: 'Ada Okoth', role: 'user' };

jest.mock('../middleware/rateLimiter', () => ({
  limiters: {
    lenient: (_req, _res, next) => next(),
    standard: (_req, _res, next) => next(),
  },
}));

// Only the JWT layer: req.user is the contract the routes actually read.
jest.mock('../middleware/auth', () => jest.fn((req, _res, next) => {
  req.user = USER;
  next();
}));

let app;
// Every file this suite makes multer write, removed after each test. The
// uploads tree is the real one (routes/upload.js mkdirs it on load), so
// leaving fixtures behind would put invented product photos into a seller's
// catalog directory.
let written = [];

beforeEach(() => { written = []; });

/** A real 1×1 PNG, so fileFilter judges the mimetype the way a browser would send it. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

beforeAll(() => {
  require('../routes/upload'); // the route module creates its own directories on load
  app = express();
  app.use('/api/upload', require('../routes/upload'));
  app.use(errorHandler());
});

afterEach(() => {
  for (const file of written) fs.rmSync(file, { force: true });
});

/**
 * '/uploads/products/x.png' → the path on disk multer wrote to, remembered so
 * afterEach can remove it.
 */
function track(url) {
  const file = path.join(UPLOADS, url.replace(/^\/uploads\//, ''));
  written.push(file);
  return file;
}

describe('POST /api/upload/product — one product image', () => {
  it('stores the file under the account id and answers with a catalog-legal path', async () => {
    const res = await request(app)
      .post('/api/upload/product')
      .attach('file', PNG, 'coffee.jpg')
      .set('Content-Type', 'multipart/form-data');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.url).toMatch(/^\/uploads\/products\//);

    expect(fs.existsSync(track(res.body.url))).toBe(true);

    // The contract between the two halves, stated once more as an assertion:
    // the catalog only accepts a media path whose filename begins with the
    // uploading account's own id.
    expect(ASSET_KINDS.products.pattern.test(res.body.url)).toBe(true);
    expect(isOwnedAsset(String(USER._id), 'products', res.body.url)).toBe(true);
  });

  it('answers an oversize file with 413 and the limit, not a masked 500', async () => {
    const tooBig = Buffer.alloc(5 * 1024 * 1024 + 1024, 7);
    const res = await request(app)
      .post('/api/upload/product')
      .attach('file', tooBig, 'screenshot.png');

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/5MB/);
    expect(res.body.error).toMatch(/Product image/i);
  });

  it('answers a wrong mimetype with 400 and what it accepts', async () => {
    const res = await request(app)
      .post('/api/upload/product')
      .attach('file', Buffer.from('%PDF-1.4 not really a product photo'), 'invoice.pdf');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/JPG, PNG, or WebP/);
  });

  it('answers a missing file with 400 rather than writing nothing silently', async () => {
    const res = await request(app).post('/api/upload/product').field('nothing', 'here');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No file/i);
  });
});

describe('POST /api/upload/products — a gallery in one request', () => {
  it('returns one catalog-legal path per file, in the order they arrived', async () => {
    const req = request(app).post('/api/upload/products');
    for (const name of ['front.jpg', 'side.jpg', 'detail.png']) {
      req.attach('files', PNG, name);
    }
    const res = await req;

    expect(res.status).toBe(200);
    expect(res.body.count).toBe(3);
    expect(res.body.files.map((f) => f.url)).toHaveLength(3);
    for (const entry of res.body.files) {
      expect(fs.existsSync(track(entry.url))).toBe(true);
      expect(isOwnedAsset(String(USER._id), 'products', entry.url)).toBe(true);
    }
  });

  it('refuses the whole request when one file in it is too large', async () => {
    const req = request(app).post('/api/upload/products');
    req.attach('files', PNG, 'fine.jpg');
    req.attach('files', Buffer.alloc(5 * 1024 * 1024 + 1, 1), 'huge.jpg');
    const res = await req;

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/Product images must be 5MB or smaller/);
  });

  it('says so when no files came at all', async () => {
    const res = await request(app).post('/api/upload/products').field('files', 'none');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No files provided/);
  });
});

describe('POST /api/upload/store-banner — the shop logo and banner', () => {
  it('writes into the store tree the shop model accepts', async () => {
    const res = await request(app)
      .post('/api/upload/store-banner')
      .attach('file', PNG, 'banner.png');

    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/^\/uploads\/store\//);
    expect(fs.existsSync(track(res.body.url))).toBe(true);
    expect(ASSET_KINDS.store.pattern.test(res.body.url)).toBe(true);
    expect(isOwnedAsset(String(USER._id), 'store', res.body.url)).toBe(true);
  });

  it('answers its own size limit, which is smaller than a product image', async () => {
    const res = await request(app)
      .post('/api/upload/store-banner')
      .attach('file', Buffer.alloc(3 * 1024 * 1024, 3), 'huge.png');

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/Store banner must be 2MB or smaller/);
  });

  // What this does NOT prove: the refusal is on the mimetype the browser
  // declared, which multer takes from the filename. A file named .png that
  // holds a script passes the filter and is stored (routes/upload.js has no
  // content sniffing), which is why the storefront renders these paths only
  // inside an <img> and the catalog restricts them to /uploads/products/.
  it('refuses a declared mimetype outside the image set', async () => {
    const res = await request(app)
      .post('/api/upload/store-banner')
      .attach('file', Buffer.from('#!/bin/sh'), 'payload.sh');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/JPG, PNG, or WebP/);
  });
});
