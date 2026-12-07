/**
 * The HTTP contract of the reviewer-capacity poll.
 *
 * The service's rules are covered against a real database in
 * reviewCapacity.test.js; what is pinned here is the part a ballot on the
 * Governance page actually depends on: which middleware each route runs, and
 * which status each refusal gets. A refusal that arrives as a 500 reads to a
 * reviewer as "the platform is broken" instead of "you already voted", and the
 * difference is what they act on.
 *
 * requireAuth/optionalAuth are stood up by hand rather than exercised — their own
 * behaviour (revocation, bans, cookie vs bearer) is middleware/requireAuth's test,
 * and this file only needs to know which gate each route asked for.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/requireAuth', () => jest.fn((role) => (req, res, next) => {
  if (!req.testUser) return res.status(401).json({ ok: false, error: 'missing auth token', code: 'missing_token' });
  if (role === 'admin' && !['admin', 'superadmin'].includes(req.testUser.role)) {
    return res.status(403).json({ ok: false, error: 'admin access required' });
  }
  req.user = req.testUser;
  next();
}));

jest.mock('../middleware/optionalAuth', () => (req, _res, next) => {
  req.user = req.testUser || null;
  next();
});

const capacity = require('../services/reviewCapacityService');

jest.mock('../services/reviewCapacityService', () => ({
  currentView: jest.fn(),
  castVote: jest.fn(),
  cancelPoll: jest.fn(),
}));

const SNAPSHOT = {
  reviewers_per_task: 6,
  ceiling: 12,
  staked_reviewers: 3,
  eligible_reviewers: 2,
  votes_per_reviewer: 8,
  minutes_to_clear: 20,
  band_minutes: 3,
  trigger_votes: 5,
  pending_applicants: 1,
  approvable_accounts: ['applicant-1'],
  allow_list_readable: true,
  overloaded: true,
};

let app;

beforeAll(() => {
  app = express();
  app.use(express.json());
  // Stands in for the session: a header picks who is calling, so each test can
  // say whether the route let them through.
  app.use((req, _res, next) => {
    const who = req.headers['x-as'];
    req.testUser = who === 'admin' ? { _id: 'admin-1', role: 'admin' }
      : who === 'user' ? { _id: 'reviewer-1', role: 'user' }
      : null;
    next();
  });
  // Mounted the way index.js mounts it, so a wrong path here fails the test.
  app.use('/api/governance', require('../routes/governance'));
});

beforeEach(() => {
  jest.clearAllMocks();
  capacity.currentView.mockResolvedValue({ snapshot: SNAPSHOT, blocker: null, open_poll: null, recent: [] });
  capacity.castVote.mockResolvedValue({ ok: false, code: 'not_found' });
  capacity.cancelPoll.mockResolvedValue({ ok: false, code: 'not_open' });
});

describe('GET /api/governance/reviewer-capacity/current', () => {
  test('answers anonymously and passes the signed-in account through', async () => {
    const anonymous = await request(app).get('/api/governance/reviewer-capacity/current');
    const reviewer = await request(app)
      .get('/api/governance/reviewer-capacity/current')
      .set('x-as', 'user');

    expect(anonymous.status).toBe(200);
    expect(anonymous.body).toMatchObject({ ok: true, data: { snapshot: { votes_per_reviewer: 8 } } });
    expect(capacity.currentView.mock.calls[0][0].userId).toBeNull();
    expect(capacity.currentView.mock.calls[1][0].userId).toBe('reviewer-1');
    expect(reviewer.status).toBe(200);
  });

  test('a failed read is a 500 that says nothing beyond "internal error"', async () => {
    capacity.currentView.mockRejectedValue(new Error('mongo down'));

    const res = await request(app).get('/api/governance/reviewer-capacity/current');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'internal error' });
  });
});

describe('POST /api/governance/reviewer-capacity/poll/:id/vote', () => {
  test('sign-in is required, and the caller\'s own account is the ballot', async () => {
    const anon = await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a000000000000000000001/vote')
      .send({ option: 'yes' });
    await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a00000000000000000001/vote')
      .set('x-as', 'user')
      .send({ option: 'yes' });

    expect(anon.status).toBe(401);
    expect(capacity.castVote.mock.calls[0][0]).toMatchObject({
      pollId: '65a00000000000000000001', userId: 'reviewer-1', option: 'yes',
    });
  });

  test('a recorded ballot comes back with the running tally', async () => {
    capacity.castVote.mockResolvedValue({
      ok: true, weight: 80,
      poll: { _id: '65a00000000000000000001', yesWeight: 80, noWeight: 0, yesCount: 1, noCount: 0, quorum: 2, closesAt: new Date('2026-12-08T12:00:00.000Z') },
    });

    const res = await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a00000000000000000001/vote')
      .set('x-as', 'user')
      .send({ option: 'yes' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ weight: 80, yes_weight: 80, ballots: 1, quorum: 2 });
    expect(res.body.data.closes_at).toBe('2026-12-08T12:00:00.000Z');
  });

  // Each refusal has its own status because each wants a different action: fix it,
  // sign in with the staked account, or stop waiting on a decided poll.
  test.each([
    ['not_staked', 403, { ok: false, code: 'not_staked', error: 'Only accounts holding an active review stake may ballot.' }],
    ['not_found', 404, { ok: false, code: 'not_found' }],
    ['bad_option', 400, { ok: false, code: 'bad_option' }],
    ['not_electorate', 403, { ok: false, code: 'not_electorate' }],
  ])('%s → %i', async (_code, status, result) => {
    capacity.castVote.mockResolvedValue(result);

    const res = await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a00000000000000000001/vote')
      .set('x-as', 'user')
      .send({ option: 'yes' });

    expect(res.status).toBe(status);
    expect(res.body.ok).toBe(false);
  });

  test('a double ballot names the option already cast', async () => {
    capacity.castVote.mockResolvedValue({ ok: false, code: 'already_voted', option: 'no', error: 'already voted' });

    const res = await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a00000000000000000001/vote')
      .set('x-as', 'user')
      .send({ option: 'yes' });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'already_voted', previous_option: 'no' });
    // The HTTP status lives on the response, not in the body — a body field with
    // the same name is how a client starts trusting the wrong one.
    expect(res.body).not.toHaveProperty('status');
  });

  test('a ballot after the window reports how the poll ended', async () => {
    capacity.castVote.mockResolvedValue({ ok: false, code: 'closed', status: 'approved' });

    const res = await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a00000000000000000001/vote')
      .set('x-as', 'user')
      .send({ option: 'yes' });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'poll_closed', poll_status: 'approved' });
  });
});

describe('POST /api/governance/reviewer-capacity/poll/:id/cancel', () => {
  test('is admin-only', async () => {
    const reviewer = await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a00000000000000000001/cancel')
      .set('x-as', 'user')
      .send({ reason: 'backlog cleared' });

    expect(reviewer.status).toBe(403);
    expect(capacity.cancelPoll).not.toHaveBeenCalled();
  });

  test('records who stopped it and why', async () => {
    capacity.cancelPoll.mockResolvedValue({ ok: true, poll: { _id: '65a00000000000000000001', status: 'cancelled' } });

    const res = await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a00000000000000000001/cancel')
      .set('x-as', 'admin')
      .send({ reason: 'the queue cleared on its own' });

    expect(res.status).toBe(200);
    expect(capacity.cancelPoll.mock.calls[0][0]).toMatchObject({
      pollId: '65a00000000000000000001',
      actor: { _id: 'admin-1', role: 'admin' },
      reason: 'the queue cleared on its own',
    });
    expect(res.body.data).toMatchObject({ status: 'cancelled' });
  });

  test('a poll that is no longer open is refused, not reported as a failure', async () => {
    capacity.cancelPoll.mockResolvedValue({ ok: false, code: 'not_open' });

    const res = await request(app)
      .post('/api/governance/reviewer-capacity/poll/65a00000000000000000001/cancel')
      .set('x-as', 'admin')
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('poll_not_open');
  });
});
