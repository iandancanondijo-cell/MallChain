const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  findById: jest.fn(),
  find: jest.fn(),
  // requireAdmin loads the actor with User.findById(...).select(...), and the
  // audit-log lines read the actor's email through decryptUserPii — without
  // this the assign/vote handlers 500 before reaching any assertion.
  decryptUserPii: jest.fn((u) => u),
}));

jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
}));

jest.mock('../models/MinesReviewer', () => ({
  find: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../models/ValidatorApplication', () => ({
  find: jest.fn(),
}));

jest.mock('../models/AuditLog', () => ({
  create: jest.fn(),
}));

jest.mock('../services/minesReviewService', () => ({
  checkAndResolve: jest.fn(),
  computeWeight: jest.fn().mockReturnValue(1),
  refreshReviewerStats: jest.fn(),
}));

jest.mock('../services/notify', () => ({
  notify: jest.fn(),
}));

const User = require('../models/user');
const TaskSubmission = require('../models/TaskSubmission');
const MinesReviewer = require('../models/MinesReviewer');
const ValidatorApplication = require('../models/ValidatorApplication');
const taskAssignmentRouter = require('../routes/taskAssignment');

function authHeader(userId = 'admin-1', role = 'admin') {
  const token = jwt.sign({ userId, role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

function userAuthHeader(userId = 'user-1') {
  const token = jwt.sign({ userId, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

describe('Task Assignment Routes', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/task-assignment', taskAssignmentRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: 'admin-1', email: 'admin@example.com', role: 'admin' }),
    });
  });

  describe('GET /tasks/pending-assignment', () => {
    test('requires admin authentication', async () => {
      const res = await request(app).get('/api/task-assignment/tasks/pending-assignment');

      expect(res.status).toBe(401);
    });

    test('rejects non-admin users', async () => {
      User.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: 'user-1', email: 'user@example.com', role: 'user' }),
      });

      const res = await request(app)
        .get('/api/task-assignment/tasks/pending-assignment')
        .set(userAuthHeader());

      expect(res.status).toBe(403);
    });

    test('returns pending tasks for admin', async () => {
      TaskSubmission.find.mockReturnValue({
        sort: jest.fn().mockReturnValue({
          limit: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([]),
          }),
        }),
      });

      const res = await request(app)
        .get('/api/task-assignment/tasks/pending-assignment')
        .set(authHeader());

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });
  });

  describe('POST /tasks/:id/assign', () => {
    test('rejects more than 6 validators', async () => {
      const res = await request(app)
        .post('/api/task-assignment/tasks/task-1/assign')
        .set(authHeader())
        .send({ validator_ids: ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'] });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/1 and 6 validators/);
    });

    test('rejects an empty assignment list', async () => {
      const res = await request(app)
        .post('/api/task-assignment/tasks/task-1/assign')
        .set(authHeader())
        .send({ validator_ids: [] });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/1 and 6 validators/);
    });

    test('assigns validators successfully', async () => {
      const mockTask = {
        _id: 'task-1',
        miner_id: 'miner-1',
        assignment_status: 'none',
        save: jest.fn().mockResolvedValue(true),
      };
      TaskSubmission.findById.mockResolvedValue(mockTask);
      MinesReviewer.findOneAndUpdate.mockResolvedValue({});

      const validatorIds = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6'];
      const res = await request(app)
        .post('/api/task-assignment/tasks/task-1/assign')
        .set(authHeader())
        .send({ validator_ids: validatorIds });

      expect(res.status).toBe(200);
      expect(mockTask.assignment_status).toBe('assigned');
      expect(mockTask.assigned_validators).toEqual(validatorIds);
      expect(mockTask.votes_required).toBe(6);
    });

    test('accepts a single reviewer and sets quorum to the number assigned', async () => {
      // The realistic case on a young chain: only one account has staked to
      // review. Auto-assignment already supports small pools; demanding
      // exactly 6 here made it impossible to route a task to them.
      const mockTask = {
        _id: 'task-1',
        miner_id: 'miner-1',
        assignment_status: 'no_reviewers',
        save: jest.fn().mockResolvedValue(true),
      };
      TaskSubmission.findById.mockResolvedValue(mockTask);
      MinesReviewer.findOneAndUpdate.mockResolvedValue({});

      const res = await request(app)
        .post('/api/task-assignment/tasks/task-1/assign')
        .set(authHeader())
        .send({ validator_ids: ['v1'] });

      expect(res.status).toBe(200);
      expect(mockTask.assignment_status).toBe('assigned');
      expect(mockTask.votes_required).toBe(1);
      expect(mockTask.assigned_validators).toEqual(['v1']);
    });

    test('refuses to let the submitter review their own task', async () => {
      // assigned_validators doubles as the authorization key for
      // GET /api/mines/proof/:ref, so assigning the miner would grant them
      // reviewer access to their own upload.
      const mockTask = {
        _id: 'task-1',
        miner_id: 'miner-1',
        assignment_status: 'no_reviewers',
        save: jest.fn().mockResolvedValue(true),
      };
      TaskSubmission.findById.mockResolvedValue(mockTask);

      const res = await request(app)
        .post('/api/task-assignment/tasks/task-1/assign')
        .set(authHeader())
        .send({ validator_ids: ['miner-1'] });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/own task/);
      expect(mockTask.save).not.toHaveBeenCalled();
    });
  });

  describe('GET /my-assigned', () => {
    test('requires authentication', async () => {
      const res = await request(app).get('/api/task-assignment/my-assigned');

      expect(res.status).toBe(401);
    });

    test('returns assigned tasks for authenticated validator', async () => {
      User.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: 'user-1', email: 'user@example.com', role: 'user' }),
      });

      TaskSubmission.find.mockReturnValue({
        sort: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([]),
        }),
      });

      const res = await request(app)
        .get('/api/task-assignment/my-assigned')
        .set(userAuthHeader());

      expect(res.status).toBe(200);
    });
  });

  describe('POST /tasks/:id/vote', () => {
    test('requires authentication', async () => {
      const res = await request(app)
        .post('/api/task-assignment/tasks/task-1/vote')
        .send({ vote: 'yes' });

      expect(res.status).toBe(401);
    });

    test('validates vote value', async () => {
      User.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: 'user-1', email: 'user@example.com', role: 'user' }),
      });

      const res = await request(app)
        .post('/api/task-assignment/tasks/task-1/vote')
        .set(userAuthHeader())
        .send({ vote: 'maybe' });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/yes.*no/);
    });
  });
});
