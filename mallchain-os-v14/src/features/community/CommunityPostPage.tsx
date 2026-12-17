/**
 * #/community/post/:id — one post and its replies, oldest first, plus the
 * reply composer. Live replies and counter changes are applied from the same
 * socket events the timeline uses.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast, useStoreVersion } from '../../components/ui';
import { store } from '../../store/store';
import { socketManager } from '../../services/socket';
import {
  communityApi, type CommunityPoll, type CommunityPost,
} from '../../services/communityApi';
import Composer from './Composer';
import PostCard from './PostCard';
import {
  CommunityHeader, CommunityLayout, EmptyStream, StreamLoading,
} from './CommunityCommon';

export default function CommunityPostPage({ navigate, id }: { navigate: (p: string) => void; id: string }) {
  useStoreVersion();
  const user = store.state.user;
  const [post, setPost] = useState<CommunityPost | null>(null);
  const [replies, setReplies] = useState<CommunityPost[]>([]);
  const repliesRef = useRef<CommunityPost[]>([]);
  repliesRef.current = replies;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!/^[0-9a-fA-F]{24}$/.test(id)) {
      setLoading(false);
      setError('That post link is not valid.');
      return;
    }
    setLoading(true);
    setError(null);
    const result = await communityApi.thread(id);
    setLoading(false);
    if (!result.ok) {
      setError(result.error || 'Could not load this post');
      return;
    }
    if (!result.data?.post) {
      setError('This post is no longer available.');
      return;
    }
    setPost(result.data.post);
    setReplies(result.data.replies || []);
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!post) return;
    socketManager.subscribeCommunity();
    const rootId = post.rootId || post.id;
    const offPost = socketManager.on<CommunityPost>('community:post', (incoming) => {
      if (!incoming || !incoming.parentId) return;
      if (incoming.parentId !== post.id && incoming.parentId !== rootId && incoming.rootId !== rootId) return;
      if (repliesRef.current.some((row) => row.id === incoming.id)) return;
      setReplies((current) => [...current, incoming]);
      setPost((current) => (current ? { ...current, replies: current.replies + 1 } : current));
    });
    const offRemove = socketManager.on<{ id: string }>('community:remove', ({ id: removed }) => {
      if (removed === post.id) {
        setPost(null);
        setError('This post was deleted.');
        return;
      }
      setReplies((current) => current.filter((row) => row.id !== removed));
    });
    const offLike = socketManager.on<{ id: string; likes: number }>('community:like', ({ id: changed, likes }) => {
      setPost((current) => (current?.id === changed ? { ...current, likes } : current));
      setReplies((current) => current.map((row) => (row.id === changed ? { ...row, likes } : row)));
    });
    const offPoll = socketManager.on<{ id: string; poll: CommunityPoll }>('community:poll', ({ id: changed, poll }) => {
      setPost((current) => (current?.id === changed ? { ...current, poll } : current));
      setReplies((current) => current.map((row) => (row.id === changed ? { ...row, poll } : row)));
    });
    const offTip = socketManager.on<{ id: string; tips: { total?: number; onchainTotal?: number } }>('community:tip', ({ id: changed, tips }) => {
      const withTips = (row: CommunityPost): CommunityPost => (row.id === changed
        ? {
          ...row,
          tips: {
            ...row.tips,
            ...(typeof tips?.total === 'number' ? { total: tips.total } : {}),
            ...(typeof tips?.onchainTotal === 'number' ? { onchainTotal: tips.onchainTotal } : {}),
          },
        }
        : row);
      setPost((current) => (current ? withTips(current) : current));
      setReplies((current) => current.map(withTips));
    });
    return () => { offPost(); offRemove(); offLike(); offPoll(); offTip(); };
    // Re-subscribe only when the thread identity changes — patched rows come
    // through this same effect's own state, not a new handler set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [post?.id, post?.rootId]);

  const appendReply = (reply: CommunityPost) => {
    setReplies((current) => (current.some((row) => row.id === reply.id) ? current : [...current, reply]));
    setPost((current) => (current ? { ...current, replies: current.replies + 1 } : current));
    toast('Reply posted');
  };

  return (
    <CommunityLayout rail navigate={navigate}>
      <CommunityHeader
        title="Post"
        onBack={() => navigate('/community')}
        subtitle={post ? `${post.replies} ${post.replies === 1 ? 'reply' : 'replies'}` : undefined}
      />

      {loading ? (
        <StreamLoading />
      ) : error ? (
        <div className="cm-error">
          <p>{error}</p>
          <button type="button" className="cm-pill" onClick={() => navigate('/community')}>Back to the timeline</button>
        </div>
      ) : post ? (
        <>
          <PostCard
            post={post}
            navigate={navigate}
            detail
            onChange={(next) => setPost(next)}
            onRemoved={() => { setPost(null); setError('This post was deleted.'); }}
          />

          <Composer
            name={user.name || 'You'}
            avatarUrl={user.avatarUrl}
            avatarId={user.id}
            parentId={post.id}
            compact
            placeholder={`Reply to ${post.author}`}
            onPosted={appendReply}
          />

          <div className="cm-thread-sep" role="separator" />

          {replies.length === 0 ? (
            <EmptyStream icon="💬" title="No replies yet" message="Be the first to reply to this post." />
          ) : replies.map((reply) => (
            <PostCard
              key={reply.id}
              post={reply}
              navigate={navigate}
              onChange={(next) => setReplies((current) => current.map((row) => (row.id === next.id ? next : row)))}
              onRemoved={(removedId) => setReplies((current) => current.filter((row) => row.id !== removedId))}
            />
          ))}
        </>
      ) : null}
    </CommunityLayout>
  );
}
