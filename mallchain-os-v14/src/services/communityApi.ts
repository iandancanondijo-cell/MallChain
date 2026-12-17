/**
 * Typed wrappers around /api/community — the X-style social surface.
 *
 * Shapes mirror backend/src/services/communityFeed.js's shapeRow() and
 * backend/src/routes/community.js's responses. The server owns the wire names;
 * this file does not rename them, so a field the API adds shows up here by
 * editing one interface instead of hunting call sites.
 */
import { api, type ApiResult } from './api';

export const COMMUNITY_MAX_TEXT = 800;
export const COMMUNITY_MAX_MEDIA = 4;
export const COMMUNITY_MAX_POLL_OPTIONS = 4;
export const COMMUNITY_POLL_OPTION_CHARS = 40;

export type CommunityKind = 'post' | 'reply' | 'repost' | 'quote';

export interface CommunityPollOption {
  text: string;
  votes: number;
}

export interface CommunityPoll {
  options: CommunityPollOption[];
  total: number;
  myVote: number | null;
  endsAt: string | null;
}

export type CommunityReviewVote = 'agree' | 'disagree';

/** The tally a pending post carries while the online room votes on it. */
export interface CommunityReviewState {
  agree: number;
  disagree: number;
  myVote: CommunityReviewVote | null;
  endsAt: string | null;
}

export interface CommunityPost {
  id: string;
  text: string;
  ts: string;
  authorId: string;
  author: string;
  username: string | null;
  avatarUrl: string | null;
  deleted: boolean;
  likes: number;
  liked: boolean;
  bookmarked: boolean;
  reposted: boolean;
  replies: number;
  reposts: number;
  quotes: number;
  media: string[];
  hashtags: string[];
  poll: CommunityPoll | null;
  parentId: string | null;
  rootId: string | null;
  kind: CommunityKind;
  /** New posts spend a review window as `pending`; legacy rows read `published`. */
  status: 'pending' | 'published' | 'rejected';
  /** MLPTS the author has earned from engagements on this post. */
  rewardPoints: number;
  /**
   * Reader tips: the post's running MLPTS total, how much this viewer has sent
   * it (`myTotal` is 0 on broadcast rows, which cannot know who is reading),
   * and the MLCNS total sent on chain.
   */
  tips: { total: number; myTotal: number; onchainTotal: number };
  /** Only a `pending` row carries the tally — published rows send null. */
  review: CommunityReviewState | null;
  /** Present on quotes and plain reposts — the row being referenced. */
  repostOf: CommunityPost | null;
}

/** A row in the review queue: someone else's pending post plus its threshold. */
export interface ReviewQueueEntry extends CommunityPost {
  needed: number;
}

export interface CommunityThread {
  post: CommunityPost | null;
  replies: CommunityPost[];
}

export interface CommunityProfile {
  id: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  bio: string | null;
  deleted: boolean;
  joinedAt: string;
  followers: number;
  following: number;
  posts: number;
  isSelf: boolean;
  isFollowing: boolean;
  /** A connection in either follow direction — the balance-sharing gate. */
  connection: boolean;
  /** The viewer blocked this account. */
  isBlocked: boolean;
  /** This account blocked the viewer. */
  blockedByThem: boolean;
  /** The account's own switch, independent of connection. */
  sharesBalance: boolean;
  /** Revealed only when the server's privacy gates allow it; otherwise null. */
  balance: { mlpts: number; mlcns: number | null } | null;
}

export interface BalanceSharingConnection {
  id: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  /** This connection is opted out on the per-person list. */
  hidden: boolean;
}

export interface BalanceSharing {
  enabled: boolean;
  connections: BalanceSharingConnection[];
}

export interface AccountDetails {
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
  bio: string | null;
  joinedAt: string;
}

export interface BlockedUser {
  id: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  blockedAt: string;
}

export interface SuggestedUser {
  id: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  bio: string | null;
  followers: number;
  isFollowing: boolean;
}

export interface CommunityTrend {
  tag: string;
  posts: number;
}

export interface CommunityActor {
  id: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
}

export interface CommunityActivityEvent {
  id: string;
  type: 'like' | 'reply' | 'repost' | 'quote' | 'follow' | 'mention';
  ts: string;
  read: boolean;
  actor: CommunityActor;
  postId: string | null;
  excerpt: string | null;
}

export interface CommunitySearchUser {
  id: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  bio: string | null;
}

export interface CommunitySearchResult {
  query: string;
  posts: CommunityPost[];
  users: CommunitySearchUser[];
}

export interface CreatePostInput {
  text?: string;
  media?: string[];
  parentId?: string;
  repostOf?: string;
  poll?: { options: string[]; endsAtHours?: number };
}

export const communityApi = {
  feed(params: { limit?: number; before?: string; tab?: 'following' } = {}): Promise<ApiResult<{ posts: CommunityPost[] }>> {
    return api.get('/api/community/posts', {
      ...(params.limit ? { limit: params.limit } : {}),
      ...(params.before ? { before: params.before } : {}),
      ...(params.tab ? { tab: params.tab } : {}),
    });
  },

  thread(id: string): Promise<ApiResult<CommunityThread>> {
    return api.get(`/api/community/posts/${encodeURIComponent(id)}`);
  },

  create(input: CreatePostInput): Promise<ApiResult<{
    success: boolean;
    post: CommunityPost;
    /** Set when the post went to the room instead of straight to the feed. */
    review: { needed: number; endsAt: string } | null;
  }>> {
    return api.post('/api/community/posts', input);
  },

  /** Agree or disagree on a pending post. Only accounts with a live socket may vote. */
  voteReview(id: string, vote: CommunityReviewVote): Promise<ApiResult<{
    success: boolean;
    id: string;
    status: CommunityPost['status'];
    agree: number;
    disagree: number;
    needed: number;
    endsAt: string | null;
  }>> {
    return api.post(`/api/community/posts/${encodeURIComponent(id)}/community-vote`, { vote });
  },

  /** The viewer's own posts still inside their review window. */
  pending(): Promise<ApiResult<{ posts: CommunityPost[]; online: number; needed: number }>> {
    return api.get('/api/community/pending');
  },

  /** Other accounts' pending posts waiting on the online room. */
  reviewQueue(): Promise<ApiResult<{ posts: ReviewQueueEntry[]; online: number }>> {
    return api.get('/api/community/review');
  },

  /** Toggle a block in either direction. */
  block(userId: string): Promise<ApiResult<{ success: boolean; blocked: boolean }>> {
    return api.post(`/api/community/users/${encodeURIComponent(userId)}/block`);
  },

  blocks(): Promise<ApiResult<{ users: BlockedUser[] }>> {
    return api.get('/api/community/blocks');
  },

  /** The registration details a profile may import (never email or phone). */
  account(): Promise<ApiResult<{ account: AccountDetails }>> {
    return api.get('/api/community/me/account');
  },

  balanceSharing(): Promise<ApiResult<BalanceSharing>> {
    return api.get('/api/community/me/balance-sharing');
  },

  updateBalanceSharing(input: { enabled?: boolean; hiddenFrom?: string[] }): Promise<ApiResult<{
    success: boolean;
    enabled: boolean;
    hiddenFrom: string[];
  }>> {
    return api.put('/api/community/me/balance-sharing', input);
  },

  remove(id: string): Promise<ApiResult<{ success: boolean; removed?: boolean; alreadyRemoved?: boolean; byModerator?: boolean }>> {
    return api.del(`/api/community/posts/${encodeURIComponent(id)}`);
  },

  like(id: string): Promise<ApiResult<{ success: boolean; id: string; liked: boolean; likes: number }>> {
    return api.post(`/api/community/posts/${encodeURIComponent(id)}/like`);
  },

  repost(id: string): Promise<ApiResult<{ success: boolean; reposted: boolean; reposts: number; post?: CommunityPost }>> {
    return api.post(`/api/community/posts/${encodeURIComponent(id)}/repost`);
  },

  bookmark(id: string): Promise<ApiResult<{ success: boolean; id: string; bookmarked: boolean; bookmarks: number }>> {
    return api.post(`/api/community/posts/${encodeURIComponent(id)}/bookmark`);
  },

  /**
   * Send MLPTS to a post's author.
   *
   * `key` is an idempotency token the caller keeps across retries: a double
   * click, or a re-sent request after a dropped response, carries the same key
   * and the server treats it as the same tip instead of a second transfer.
   */
  tip(id: string, input: { amount: number; memo?: string; key: string }): Promise<ApiResult<{
    success: boolean;
    id: string;
    duplicate: boolean;
    amount: number;
    tipId: string;
    tips: { total: number; myTotal: number; onchainTotal: number };
  }>> {
    return api.post(`/api/community/posts/${encodeURIComponent(id)}/tip`, input);
  },

  /** Where to send an on-chain MLCNS tip for this post. */
  tipTarget(id: string): Promise<ApiResult<{
    success: boolean;
    target: {
      address: string;
      memoPrefix: string;
      decimals: number;
      min: number;
      max: number;
    };
  }>> {
    return api.get(`/api/community/posts/${encodeURIComponent(id)}/tip-target`);
  },

  /** Record an already-broadcast MLCNS transfer as a tip on this post. */
  tipOnchain(id: string, input: { amount: number; txHash: string; memo?: string; key: string }): Promise<ApiResult<{
    success: boolean;
    id: string;
    duplicate: boolean;
    amount: number;
    tipId: string;
    txHash: string;
    tips: { total: number; myTotal: number; onchainTotal: number };
  }>> {
    return api.post(`/api/community/posts/${encodeURIComponent(id)}/tip-onchain`, input);
  },

  bookmarks(): Promise<ApiResult<{ posts: CommunityPost[] }>> {
    return api.get('/api/community/bookmarks');
  },

  likes(): Promise<ApiResult<{ posts: CommunityPost[] }>> {
    return api.get('/api/community/likes');
  },

  vote(id: string, option: number): Promise<ApiResult<{ success: boolean; id: string; poll: CommunityPoll }>> {
    return api.post(`/api/community/posts/${encodeURIComponent(id)}/vote`, { option });
  },

  profile(userId: string): Promise<ApiResult<{ user: CommunityProfile }>> {
    return api.get(`/api/community/users/${encodeURIComponent(userId)}`);
  },

  userPosts(
    userId: string,
    tab: 'posts' | 'replies' | 'media' | 'likes' = 'posts',
    before?: string,
  ): Promise<ApiResult<{ posts: CommunityPost[] }>> {
    return api.get(`/api/community/users/${encodeURIComponent(userId)}/posts`, {
      tab,
      ...(before ? { before } : {}),
    });
  },

  follow(userId: string): Promise<ApiResult<{ success: boolean; following: boolean; followers: number }>> {
    return api.post(`/api/community/users/${encodeURIComponent(userId)}/follow`);
  },

  suggested(): Promise<ApiResult<{ users: SuggestedUser[] }>> {
    return api.get('/api/community/suggested');
  },

  trends(days = 7): Promise<ApiResult<{ trends: CommunityTrend[] }>> {
    return api.get('/api/community/trends', { days });
  },

  search(q: string): Promise<ApiResult<CommunitySearchResult>> {
    return api.get('/api/community/search', { q });
  },

  activity(): Promise<ApiResult<{ unread: number; events: CommunityActivityEvent[] }>> {
    return api.get('/api/community/notifications');
  },

  markActivityRead(): Promise<ApiResult<{ success: boolean }>> {
    return api.post('/api/community/notifications/read');
  },

  updateProfile(input: { bio?: string; name?: string; username?: string }): Promise<ApiResult<{
    success: boolean;
    bio: string | null;
    name: string | null;
    username: string | null;
  }>> {
    return api.patch('/api/community/me', input);
  },

  /** Upload one image to /uploads/community and get its public URL back. */
  async uploadImage(file: File): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const form = new FormData();
    form.append('file', file);
    const result = await api.upload<{ url: string }>('/api/upload/community', form);
    if (!result.ok) return { ok: false, error: result.error || 'Upload failed' };
    if (!result.data?.url) return { ok: false, error: 'Upload returned no URL' };
    return { ok: true, url: result.data.url };
  },
};
