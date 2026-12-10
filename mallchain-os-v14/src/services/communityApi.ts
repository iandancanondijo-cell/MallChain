/**
 * Community stream API — wraps backend/src/routes/community.js.
 *
 * The server's read model (services/communityFeed.js) is what shapes `author`,
 * `avatarUrl` and `deleted`, so a REST page and a live socket push hand the UI
 * identical objects. `ts` is the post's createdAt; there is no read state,
 * because an open stream has no one to have read it to — `liked` is the one
 * per-viewer field and it is the reader's own heart, not a receipt.
 */
import { api, type ApiResult } from './api';

export interface CommunityPost {
  id: string;
  text: string;
  ts: string;
  authorId: string;
  author: string;
  avatarUrl: string | null;
  /** The author deleted their account; the post is kept exactly as written. */
  deleted: boolean;
  likes: number;
  liked: boolean;
}

/** Mirrors communityFeed.MAX_TEXT — the cap the POST route enforces. */
export const COMMUNITY_TEXT_LIMIT = 800;

class CommunityApi {
  /** Newest first. `before` is the `ts` of the oldest row already in hand. */
  list(opts: { limit?: number; before?: string } = {}): Promise<ApiResult<{ posts: CommunityPost[] }>> {
    const params: Record<string, string | number> = {};
    if (opts.limit) params.limit = opts.limit;
    if (opts.before) params.before = opts.before;
    return api.get('/api/community/posts', params);
  }

  publish(text: string): Promise<ApiResult<{ success: boolean; post: CommunityPost }>> {
    return api.post('/api/community/posts', { text });
  }

  /** One heart per account, toggled. The answer is the new state and count. */
  like(id: string): Promise<ApiResult<{ success: boolean; id: string; liked: boolean; likes: number }>> {
    return api.post(`/api/community/posts/${encodeURIComponent(id)}/like`, {});
  }

  /** The author withdraws a post; an admin needs a `reason` for the audit chain. */
  remove(id: string, reason?: string): Promise<ApiResult<{ success: boolean; removed: boolean; byModerator: boolean }>> {
    return api.del(`/api/community/posts/${encodeURIComponent(id)}`, reason ? { reason } : undefined);
  }
}

export const communityApi = new CommunityApi();
