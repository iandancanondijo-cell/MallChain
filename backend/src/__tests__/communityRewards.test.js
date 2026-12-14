/**
 * What engagement pays, and — more importantly — what it refuses to pay.
 *
 * The product asks for a reward that is worth posting for without putting the
 * conversion pool in debt, so the caps are the contract: a small per-action
 * rate, a per-post ceiling, a rolling daily ceiling, one award per
 * (post, actor, kind), and nothing at all for an author whose wallet cannot see
 * the points. These tests pin each of those refusals and the compensating undo
 * when a credit fails halfway.
 */
const mockPost = { value: null };
const mockAuthor = { value: null };
const mockDaily = { value: [] };

jest.mock('../models/CommunityPost', () => ({
  findById: jest.fn(() => ({
    select: () => ({ lean: async () => mockPost.value }),
  })),
  // Mirrors the atomic $inc so the pushed total is the post-write value.
  findOneAndUpdate: jest.fn((filter, update) => ({
    lean: async () => ({
      rewardPoints: Number(((mockPost.value?.rewardPoints || 0) + update.$inc.rewardPoints).toFixed(4)),
    }),
  })),
}));

jest.mock('../models/CommunityReward', () => ({
  create: jest.fn(),
  deleteOne: jest.fn(async () => ({ deletedCount: 1 })),
  aggregate: jest.fn(async () => mockDaily.value),
}));

jest.mock('../models/user', () => ({
  findById: jest.fn(() => ({
    select: async () => mockAuthor.value,
  })),
  updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
  decryptUserPii: jest.fn((user) => user),
}));

jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn(async () => true),
}));

const CommunityPost = require('../models/CommunityPost');
const CommunityReward = require('../models/CommunityReward');
const User = require('../models/user');
const { syncMallPointAccount } = require('../services/mallpointsService');
const rewards = require('../services/communityRewards');

const AUTHOR = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ACTOR = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const POST = 'cccccccccccccccccccccccc';

function args(overrides = {}) {
  return { postId: POST, authorId: AUTHOR, actorId: ACTOR, kind: 'like', ...overrides };
}

beforeEach(() => {
  mockPost.value = { _id: POST, status: 'published', rewardPoints: 0, removed: false };
  mockAuthor.value = { _id: AUTHOR, walletAddress: 'mall1authorwalletaddressxxxxxxxxxxxxxxxxxxxxx' };
  mockDaily.value = [];
  CommunityReward.create.mockResolvedValue({ _id: 'ledger-1' });
  jest.clearAllMocks();
  delete global.io;
});

describe('awarding', () => {
  test('a like credits the author through the GATE-61 path and the post counter', async () => {
    const sent = [];
    global.io = { to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }) };

    const result = await rewards.award(args());

    expect(result).toEqual({ points: 0.02, rewardPoints: 0.02 });
    expect(CommunityReward.create).toHaveBeenCalledWith(expect.objectContaining({
      postId: POST, authorId: AUTHOR, actorId: ACTOR, kind: 'like', points: 0.02,
    }));
    expect(syncMallPointAccount).toHaveBeenCalledWith(
      mockAuthor.value.walletAddress,
      0.02,
      null,
      expect.objectContaining({ userId: AUTHOR, flow: 'community_engagement' }),
    );
    expect(User.updateOne).toHaveBeenCalledWith({ _id: AUTHOR }, { $inc: { mlpts_balance: 0.02 } });
    expect(CommunityPost.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: POST },
      { $inc: { rewardPoints: 0.02 } },
      { new: true, projection: { rewardPoints: 1 } },
    );
    expect(sent).toEqual([{
      room: 'community:feed',
      event: 'community:reward',
      payload: { id: POST, rewardPoints: 0.02 },
    }]);
  });

  test('engagement with your own post earns nothing', async () => {
    expect(await rewards.award(args({ actorId: AUTHOR }))).toBeNull();
    expect(CommunityReward.create).not.toHaveBeenCalled();
  });

  test('a post still under review, or removed, earns nothing', async () => {
    mockPost.value = { ...mockPost.value, status: 'pending' };
    expect(await rewards.award(args())).toBeNull();

    mockPost.value = { ...mockPost.value, status: 'published', removed: true };
    expect(await rewards.award(args())).toBeNull();
    expect(CommunityReward.create).not.toHaveBeenCalled();
  });

  test('an author with no linked wallet is not paid — the points would be invisible to conversion', async () => {
    mockAuthor.value = { _id: AUTHOR, walletAddress: null };

    expect(await rewards.award(args())).toBeNull();
    expect(CommunityReward.create).not.toHaveBeenCalled();
    expect(syncMallPointAccount).not.toHaveBeenCalled();
  });

  test('the per-post ceiling stops paying once the post has earned it', async () => {
    mockPost.value = { ...mockPost.value, rewardPoints: rewards.PER_POST_CAP };

    expect(await rewards.award(args())).toBeNull();
    expect(CommunityReward.create).not.toHaveBeenCalled();
  });

  test('the rolling daily ceiling stops paying the author for the day', async () => {
    mockDaily.value = [{ total: rewards.DAILY_CAP }];

    expect(await rewards.award(args())).toBeNull();
    expect(CommunityReward.create).not.toHaveBeenCalled();
  });

  test('the last fraction of room is paid, never more than the caps allow', async () => {
    mockPost.value = { ...mockPost.value, rewardPoints: 1.99 };
    mockDaily.value = [{ total: 9.995 }];

    const result = await rewards.award(args({ kind: 'reply' }));

    // rate 0.10, per-post room 0.01, daily room 0.005 -> the smallest wins.
    expect(result.points).toBe(0.005);
  });

  test('a duplicate ledger row is the exactly-once gate, not an error', async () => {
    CommunityReward.create.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 11000 }));

    expect(await rewards.award(args())).toBeNull();
    expect(syncMallPointAccount).not.toHaveBeenCalled();
  });

  test('a credit that fails halfway is undone instead of leaving a ledger entry', async () => {
    User.updateOne.mockRejectedValueOnce(new Error('mongo went away'));

    expect(await rewards.award(args())).toBeNull();
    expect(CommunityReward.deleteOne).toHaveBeenCalledWith({ _id: 'ledger-1' });
    expect(syncMallPointAccount).toHaveBeenLastCalledWith(
      mockAuthor.value.walletAddress,
      -0.02,
      null,
      expect.objectContaining({ flow: 'community_engagement_rollback' }),
    );
  });
});
