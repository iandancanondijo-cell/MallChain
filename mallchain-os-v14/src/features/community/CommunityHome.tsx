/**
 * #/community — the timeline. For you / Connections tabs, composer, and the live
 * stream: posts, likes, polls and removals are applied as the socket delivers
 * them, with REST as the source of truth on first paint and pagination.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast, useStoreVersion } from '../../components/ui';
import { store } from '../../store/store';
import { socketManager } from '../../services/socket';
import {
  communityApi, type CommunityPoll, type CommunityPost, type ReviewQueueEntry,
} from '../../services/communityApi';
import Composer from './Composer';
import PostCard from './PostCard';
import {
  CommunityHeader, CommunityLayout, EmptyStream, StreamLoading,
} from './CommunityCommon';

type Tab = 'for-you' | 'following';

/** Replace one row by id — including the original nested in a repost pointer. */
function patchRow(rows: CommunityPost[], id: string, patch: Partial<CommunityPost>): CommunityPost[] {
  let changed = false;
  const next = rows.map((row) => {
    if (row.id === id) {
      changed = true;
      return { ...row, ...patch };
    }
    if (row.repostOf?.id === id) {
      changed = true;
      return { ...row, repostOf: { ...row.repostOf, ...patch } };
    }
    return row;
  });
  return changed ? next : rows;
}

export default function CommunityHome({ navigate }: { navigate: (p: string) => void }) {
  useStoreVersion();
  const user = store.state.user;
  const [tab, setTab] = useState<Tab>('for-you');
  const [posts, setPosts] = useState<CommunityPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // New top-level posts spend a window under community review: the author sees
  // their own row here, everyone else sees it in the queue below the composer.
  const [pendingPosts, setPendingPosts] = useState<CommunityPost[]>([]);
  const [pendingOnline, setPendingOnline] = useState(0);
  const [pendingNeeded, setPendingNeeded] = useState(2);
  const [queue, setQueue] = useState<ReviewQueueEntry[]>([]);
  const [queueOnline, setQueueOnline] = useState(0);
  // The socket tells us a vote happened by id; this lets a pending event for an
  // unseen id pull the queue so a post made while we sit here still shows up.
  const queueIds = useRef<string[]>([]);
  queueIds.current = queue.map((row) => row.id);

  const load = useCallback(async (mode: Tab) => {
    setLoading(true);
    setError(null);
    const [result, own, waiting] = await Promise.all([
      communityApi.feed(mode === 'following' ? { tab: 'following' } : {}),
      communityApi.pending(),
      communityApi.reviewQueue(),
    ]);
    setLoading(false);
    if (own.ok) {
      setPendingPosts(own.data?.posts || []);
      setPendingOnline(Number(own.data?.online) || 0);
      setPendingNeeded(Number(own.data?.needed) || 2);
    }
    if (waiting.ok) {
      setQueue(waiting.data?.posts || []);
      setQueueOnline(Number(waiting.data?.online) || 0);
    }
    if (!result.ok) {
      setError(result.error || 'Could not load the timeline');
      return;
    }
    setPosts(result.data?.posts || []);
  }, []);

  useEffect(() => { void load(tab); }, [tab, load]);

  useEffect(() => {
    socketManager.subscribeCommunity();
    const offFeed = socketManager.on<CommunityPost[]>('community:feed', (rows) => {
      if (!Array.isArray(rows) || rows.length === 0) return;
      setPosts((current) => {
        if (current.length === 0) return rows;
        const known = new Set(current.map((row) => row.id));
        const missing = rows.filter((row) => !known.has(row.id));
        if (missing.length === 0) return current;
        return [...current, ...missing].sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
      });
    });
    const offPost = socketManager.on<CommunityPost>('community:post', (post) => {
      if (!post || post.parentId || post.status !== 'published') return;
      setPendingPosts((current) => current.filter((row) => row.id !== post.id));
      setQueue((current) => current.filter((row) => row.id !== post.id));
      setPosts((current) => {
        if (current.some((row) => row.id === post.id)) return current;
        if (tab === 'following' && post.authorId !== store.state.user.id) return current;
        return [post, ...current];
      });
    });
    const offRemove = socketManager.on<{ id: string }>('community:remove', ({ id }) => {
      setPosts((current) => current.filter((row) => row.id !== id && row.repostOf?.id !== id));
      setPendingPosts((current) => current.filter((row) => row.id !== id));
      setQueue((current) => current.filter((row) => row.id !== id));
    });
    const offLike = socketManager.on<{ id: string; likes: number }>('community:like', ({ id, likes }) => {
      setPosts((current) => patchRow(current, id, { likes }));
    });
    const offPoll = socketManager.on<{ id: string; poll: CommunityPoll }>('community:poll', ({ id, poll }) => {
      setPosts((current) => patchRow(current, id, { poll }));
    });
    const offReview = socketManager.on<{
      id: string; status: string; agree: number; disagree: number; needed: number;
    }>('community:review', ({ id, status, agree, disagree, needed }) => {
      const withTally = (row: CommunityPost): CommunityPost => (
        row.review ? { ...row, review: { ...row.review, agree, disagree } } : row
      );
      if (status !== 'pending') {
        setQueue((current) => current.filter((row) => row.id !== id));
        setPendingPosts((current) => current.filter((row) => row.id !== id));
        return;
      }
      if (!queueIds.current.includes(id)) {
        void communityApi.reviewQueue().then((result) => {
          if (!result.ok) return;
          setQueue(result.data?.posts || []);
          setQueueOnline(Number(result.data?.online) || 0);
        });
      }
      setQueue((current) => current.map((row) => (row.id === id
        ? { ...withTally(row), needed: Number(needed) || row.needed }
        : row)));
      setPendingPosts((current) => current.map((row) => (row.id === id ? withTally(row) : row)));
    });
    const offReward = socketManager.on<{ id: string; rewardPoints: number }>('community:reward', ({ id, rewardPoints }) => {
      setPosts((current) => patchRow(current, id, { rewardPoints }));
    });
    // A broadcast tip carries only the rail total that changed — the viewer's
    // own share is their business, so it is carried over rather than zeroed.
    const offTip = socketManager.on<{ id: string; tips: { total?: number; onchainTotal?: number } }>('community:tip', ({ id, tips }) => {
      const withTip = (post: CommunityPost): CommunityPost => (post.id !== id
        ? post
        : {
          ...post,
          tips: {
            ...post.tips,
            ...(typeof tips?.total === 'number' ? { total: tips.total } : {}),
            ...(typeof tips?.onchainTotal === 'number' ? { onchainTotal: tips.onchainTotal } : {}),
          },
        });
      setPosts((current) => current.map((row) => {
        if (row.id === id) return withTip(row);
        if (row.repostOf?.id === id) return { ...row, repostOf: withTip(row.repostOf) };
        return row;
      }));
    });
    return () => {
      offFeed(); offPost(); offRemove(); offLike(); offPoll();
      offReview(); offReward(); offTip();
    };
  }, [tab]);

  const loadMore = async () => {
    if (loadingMore || posts.length === 0) return;
    setLoadingMore(true);
    const before = posts[posts.length - 1].ts;
    const result = await communityApi.feed({
      before,
      ...(tab === 'following' ? { tab: 'following' as const } : {}),
    });
    setLoadingMore(false);
    if (!result.ok) {
      toast(result.error || 'Could not load more', false);
      return;
    }
    const incoming = result.data?.posts || [];
    setPosts((current) => {
      const known = new Set(current.map((row) => row.id));
      return [...current, ...incoming.filter((row) => !known.has(row.id))];
    });
  };

  const updateRow = (next: CommunityPost) => {
    setPosts((current) => current.map((row) => (row.id === next.id ? next : row)));
  };

  const removeRow = (id: string) => {
    setPosts((current) => current.filter((row) => row.id !== id));
  };

  return (
    <CommunityLayout rail navigate={navigate}>
      <CommunityHeader title="Home" subtitle="The Mallchain community, live" />

      <div className="cm-tabs" role="tablist" aria-label="Timeline">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'for-you'}
          className={'cm-tab' + (tab === 'for-you' ? ' active' : '')}
          onClick={() => setTab('for-you')}
        >
          For you
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'following'}
          className={'cm-tab' + (tab === 'following' ? ' active' : '')}
          onClick={() => setTab('following')}
        >
          Connections
        </button>
      </div>

      <Composer
        name={user.name || 'You'}
        avatarUrl={user.avatarUrl}
        avatarId={user.id}
        onPosted={(post) => {
          if (post.status === 'pending') {
            setPendingPosts((current) => (current.some((row) => row.id === post.id) ? current : [...current, post]));
            return;
          }
          setPosts((current) => (current.some((row) => row.id === post.id) ? current : [post, ...current]));
        }}
      />

      {pendingPosts.length > 0 && (
        <section className="cm-review-section" aria-label="Your posts under review">
          <div className="cm-review-section-head">
            <h2>{pendingPosts.length > 1 ? 'Your posts are under review' : 'Your post is under review'}</h2>
            <span>
              {pendingNeeded} agree {pendingNeeded === 1 ? 'vote' : 'votes'} needed
              {' · '}{pendingOnline} online now
            </span>
          </div>
          {pendingPosts.map((post) => (
            <PostCard
              key={post.id}
              post={post}
              navigate={navigate}
              onChange={(next) => setPendingPosts((current) => current.map((row) => (row.id === next.id ? next : row)))}
              onRemoved={(id) => setPendingPosts((current) => current.filter((row) => row.id !== id))}
            />
          ))}
        </section>
      )}

      {queue.length > 0 && (
        <section className="cm-queue-section" aria-label="Posts waiting on the community">
          <div className="cm-review-section-head">
            <h2>Vote on new posts</h2>
            <span>{queueOnline} online now · agree or disagree to decide what reaches the feed</span>
          </div>
          {queue.map((entry) => (
            <PostCard
              key={entry.id}
              post={entry}
              navigate={navigate}
              reviewNeeded={entry.needed}
              onChange={(next) => setQueue((current) => current.map((row) => (row.id === next.id
                ? { ...row, ...next, needed: row.needed }
                : row)))}
              onRemoved={(id) => setQueue((current) => current.filter((row) => row.id !== id))}
              onBlocked={(authorId) => setQueue((current) => current.filter((row) => row.authorId !== authorId))}
            />
          ))}
        </section>
      )}

      {loading ? (
        <StreamLoading />
      ) : error ? (
        <div className="cm-error">
          <p>{error}</p>
          <button type="button" className="cm-pill" onClick={() => void load(tab)}>Try again</button>
        </div>
      ) : posts.length === 0 ? (
        tab === 'following' ? (
          <EmptyStream
            icon="👥"
            title="Nothing here yet"
            message="Connect with people to see their posts in this timeline."
          />
        ) : (
          <EmptyStream
            icon="✨"
            title="The stream is quiet"
            message="Be the first to post something to the Mallchain community."
          />
        )
      ) : (
        <>
          {posts.map((post) => (
            <PostCard
              key={post.id}
              post={post}
              navigate={navigate}
              onChange={updateRow}
              onRemoved={removeRow}
              onBlocked={(authorId) => setPosts((current) => current.filter((row) => row.authorId !== authorId && row.repostOf?.authorId !== authorId))}
            />
          ))}
          <button
            type="button"
            className="cm-load-more"
            onClick={() => void loadMore()}
            disabled={loadingMore}
          >
            {loadingMore ? <Loader2 size={16} className="cm-spin" aria-hidden="true" /> : null}
            Show more
          </button>
        </>
      )}
    </CommunityLayout>
  );
}
