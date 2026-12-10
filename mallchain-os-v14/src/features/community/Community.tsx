import { useCallback, useEffect, useRef, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import { AccountPicture } from '../../components/WalletIdentity';
import { communityApi, COMMUNITY_TEXT_LIMIT, type CommunityPost } from '../../services/communityApi';
import { socketManager, type CommunityPostData } from '../../services/socket';
import { useSocketStatus } from '../../hooks/useSocketStatus';
import { timeAgo } from '../../services/notificationFeed';
import CommunityChat, { type ChatOpenRequest } from './CommunityChat';
import { Heart, MessageCircle, Send, ArrowDown } from 'lucide-react';
import './Community.css';

const PAGE = 50;

/** How near the top of the page counts as "reading the newest posts". */
const AT_TOP_PX = 80;

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/** Newest first, no duplicates — a live post and the backlog page carry the same id. */
function mergePosts(existing: CommunityPost[], incoming: CommunityPost[]): CommunityPost[] {
  const seen = new Set(existing.map((p) => p.id));
  const fresh = incoming.filter((p) => !seen.has(p.id));
  if (!fresh.length) return existing;
  return [...existing, ...fresh].sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
}

/** The one label a kept post carries once its author has deleted their account. */
const ERASED_AUTHOR = 'Deleted account';

function eraseRows(rows: CommunityPost[], authorId: string): CommunityPost[] {
  return rows.map((p) =>
    p.authorId === authorId && !p.deleted
      ? { ...p, author: ERASED_AUTHOR, avatarUrl: null, deleted: true }
      : p
  );
}

/**
 * Community — one open stream every account both reads and writes, plus a
 * private chat pane for the conversations a post can start.
 *
 * There is no recipient picker on the stream because there is no "who": a post
 * goes to Mallchain. The page is fed by REST on mount and by the socket
 * afterwards, and both are needed — REST works when realtime is down, realtime
 * is what makes the space feel shared rather than polled.
 *
 * Live posts land at the top only while the reader is already at the top;
 * otherwise they queue behind a "new posts" control, because a stream that
 * inserts rows under someone mid-read moves the text they are looking at.
 *
 * A post whose author deleted their account stays exactly as written and reads
 * "Deleted account" — the account goes, the words stay.
 */
export default function Community() {
  useStoreVersion();
  const st = store.state;
  const socket = useSocketStatus();

  const [tab, setTab] = useState<'posts' | 'chats'>('posts');
  const [chatWith, setChatWith] = useState<ChatOpenRequest | null>(null);
  const [posts, setPosts] = useState<CommunityPost[]>([]);
  const [queued, setQueued] = useState<CommunityPost[]>([]);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [removing, setRemoving] = useState(false);
  const reasonRef = useRef<HTMLInputElement>(null);

  const myId = st.user.id;
  const isModerator = st.user.role === 'admin' || st.user.role === 'superadmin';
  const remaining = COMMUNITY_TEXT_LIMIT - text.length;

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await communityApi.list({ limit: PAGE });
    if (res.ok && res.data) {
      setPosts((prev) => mergePosts(res.data!.posts, prev));
      const oldest = res.data.posts[res.data.posts.length - 1];
      setOlderCursor(res.data.posts.length === PAGE && oldest ? oldest.ts : null);
    } else {
      setLoadError(res.error || 'The stream did not load.');
    }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!socketManager.isConnected()) socketManager.connect();
    socketManager.subscribeCommunity();

    // The join primer is the same window REST just read; merging rather than
    // assigning keeps a post made between the two requests.
    const offFeed = socketManager.onCommunityFeed((incoming) => {
      setPosts((prev) => mergePosts(prev, incoming));
    });
    const offPost = socketManager.onCommunityPost((post: CommunityPostData) => {
      setPosts((prev) => {
        if (prev.some((p) => p.id === post.id)) return prev;
        const next = mergePosts(prev, [post]);
        // Queued while the reader is away from the top, delivered now otherwise.
        if (window.scrollY <= AT_TOP_PX) return next;
        setQueued((q) => mergePosts(q, [post]));
        return prev;
      });
    });
    const offRemove = socketManager.onCommunityRemove(({ id }) => {
      setPosts((prev) => prev.filter((p) => p.id !== id));
      setQueued((q) => q.filter((p) => p.id !== id));
    });
    // A like travels as a count: every open feed moves the number, each reader
    // keeps their own heart from their own toggles.
    const offLike = socketManager.onCommunityLike(({ id, likes }) => {
      const withCount = (rows: CommunityPost[]) => rows.map((p) => (p.id === id ? { ...p, likes } : p));
      setPosts(withCount);
      setQueued(withCount);
    });
    // An account was erased: the rows it wrote relabel in place, text untouched.
    const offAnonymize = socketManager.onCommunityAnonymize(({ authorId }) => {
      setPosts((prev) => eraseRows(prev, authorId));
      setQueued((prev) => eraseRows(prev, authorId));
    });

    return () => {
      offFeed();
      offPost();
      offRemove();
      offLike();
      offAnonymize();
    };
  }, []);

  useEffect(() => {
    if (confirmId) reasonRef.current?.focus();
  }, [confirmId]);

  const publish = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    const res = await communityApi.publish(body);
    setSending(false);
    if (res.ok && res.data) {
      // The author's own copy is placed immediately, not left to the broadcast,
      // so the post never appears to have vanished between the request and the
      // socket echo. Deduping by id absorbs the echo when it arrives.
      setPosts((prev) => mergePosts(prev, [res.data!.post]));
      setText('');
    } else {
      toast(res.error || 'Failed to post', false);
    }
  };

  const toggleLike = async (id: string) => {
    const row = posts.find((p) => p.id === id) || queued.find((p) => p.id === id);
    if (!row) return;
    const before = { liked: row.liked, likes: row.likes };
    const after = { liked: !row.liked, likes: row.likes + (row.liked ? -1 : 1) };
    const paint = (rows: CommunityPost[]) => rows.map((p) => (p.id === id ? { ...p, ...after } : p));
    setPosts(paint);
    setQueued(paint);
    const res = await communityApi.like(id);
    if (res.ok && res.data) {
      const settle = (rows: CommunityPost[]) =>
        rows.map((p) => (p.id === id ? { ...p, liked: res.data!.liked, likes: res.data!.likes } : p));
      setPosts(settle);
      setQueued(settle);
    } else {
      const revert = (rows: CommunityPost[]) => rows.map((p) => (p.id === id ? { ...p, ...before } : p));
      setPosts(revert);
      setQueued(revert);
      toast(res.error || 'Failed to record the like', false);
    }
  };

  const messageAuthor = (p: CommunityPost) => {
    setChatWith({ userId: p.authorId, name: p.author, nonce: Date.now() });
    setTab('chats');
  };

  const removePost = async (id: string, byModerator: boolean) => {
    setRemoving(true);
    const res = await communityApi.remove(id, byModerator ? reason.trim() || undefined : undefined);
    setRemoving(false);
    setConfirmId(null);
    setReason('');
    if (res.ok) {
      setPosts((prev) => prev.filter((p) => p.id !== id));
      setQueued((q) => q.filter((p) => p.id !== id));
      toast(byModerator ? 'Post removed from the stream' : 'Post withdrawn');
    } else {
      toast(res.error || 'Failed to remove post', false);
    }
  };

  const loadOlder = async () => {
    if (!olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    const res = await communityApi.list({ limit: PAGE, before: olderCursor });
    if (res.ok && res.data) {
      setPosts((prev) => mergePosts(prev, res.data!.posts));
      const oldest = res.data.posts[res.data.posts.length - 1];
      setOlderCursor(res.data.posts.length === PAGE && oldest ? oldest.ts : null);
    } else {
      toast(res.error || 'Failed to load older posts', false);
    }
    setLoadingOlder(false);
  };

  const releaseQueued = () => {
    setPosts((prev) => mergePosts(prev, queued));
    setQueued([]);
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  };

  return (
    <div className="cmt-page">
      <div className="view-head">
        <h1 className="text-gradient">Community</h1>
        <span className="sub">
          {tab === 'chats'
            ? 'Private chats — only the two of you can read them'
            : socket.connected
              ? 'Live — every member sees posts as they land'
              : 'Loading posts from the server'}
        </span>
      </div>

      <div className="cmt-tabs" role="tablist" aria-label="Community sections">
        <button
          type="button"
          role="tab"
          id="cmt-tab-posts"
          aria-selected={tab === 'posts'}
          aria-controls="cmt-panel-posts"
          className={'cmt-tab' + (tab === 'posts' ? ' on' : '')}
          onClick={() => setTab('posts')}
        >
          Posts
        </button>
        <button
          type="button"
          role="tab"
          id="cmt-tab-chats"
          aria-selected={tab === 'chats'}
          aria-controls="cmt-panel-chats"
          className={'cmt-tab' + (tab === 'chats' ? ' on' : '')}
          onClick={() => setTab('chats')}
        >
          Chats
        </button>
      </div>

      {tab === 'posts' ? (
        <div id="cmt-panel-posts" role="tabpanel" aria-labelledby="cmt-tab-posts">
          <form
            className="card cmt-composer"
            onSubmit={(e) => { e.preventDefault(); publish(); }}
          >
            <div className="cmt-composer-row">
              <AccountPicture
                avatarUrl={st.user.avatarUrl}
                name={st.user.name}
                initial={st.user.avatarInitial}
                size={38}
              />
              <textarea
                id="cmt-text"
                className="input cmt-textarea"
                value={text}
                rows={3}
                maxLength={COMMUNITY_TEXT_LIMIT}
                aria-label="Say anything to Mallchain"
                placeholder="What is on your mind? This reaches every account on the platform."
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) publish();
                }}
              />
            </div>
            <div className="cmt-composer-foot">
              <span className={'cmt-count' + (remaining < 80 ? ' near' : '')} aria-live="polite">
                {remaining} characters left
              </span>
              <button className="btn btn-primary btn-sm" type="submit" disabled={!text.trim() || sending}>
                <Send size={14} /> {sending ? 'Posting…' : 'Post'}
              </button>
            </div>
          </form>

          {queued.length > 0 && (
            <button type="button" className="cmt-queue" onClick={releaseQueued}>
              <ArrowDown size={13} aria-hidden="true" />
              {queued.length} new {queued.length === 1 ? 'post' : 'posts'}
            </button>
          )}

          {loadError ? (
            <div className="card cmt-state">
              <p>{loadError}</p>
              <button className="btn btn-ghost btn-sm" type="button" onClick={load}>Try again</button>
            </div>
          ) : loading ? (
            <div className="card cmt-state"><p>Loading the stream…</p></div>
          ) : posts.length === 0 ? (
            <div className="card cmt-state">
              <p><b>Nothing has been posted yet.</b></p>
              <p>Say the first thing — everyone signed in will see it here.</p>
            </div>
          ) : (
            <ul className="cmt-feed">
              {posts.map((p) => {
                const mine = p.authorId === myId;
                const canRemove = mine || isModerator;
                return (
                  <li key={p.id}>
                    <article className={'cmt-post' + (mine ? ' mine' : '') + (p.deleted ? ' gone' : '')}>
                      <AccountPicture
                        avatarUrl={p.deleted ? null : p.avatarUrl}
                        name={p.author}
                        size={40}
                        className={p.deleted ? 'cmt-ghost' : ''}
                      />
                      <div className="cmt-post-body">
                        <div className="cmt-post-head">
                          <span className="cmt-author">{p.author}</span>
                          {mine && <span className="cmt-you">you</span>}
                          <time dateTime={p.ts} title={new Date(p.ts).toLocaleString()}>· {timeAgo(p.ts)}</time>
                        </div>
                        <p className="cmt-text">{p.text}</p>
                        {canRemove && confirmId === p.id && (
                          <div className="cmt-confirm">
                            <span>
                              {mine
                                ? 'Withdraw this post? It leaves the stream for everyone.'
                                : 'Remove this post from the stream for everyone?'}
                            </span>
                            {!mine && (
                              <input
                                ref={reasonRef}
                                className="input cmt-reason"
                                placeholder="Reason (kept in the audit chain)"
                                value={reason}
                                maxLength={300}
                                onChange={(e) => setReason(e.target.value)}
                              />
                            )}
                            <div className="cmt-confirm-actions">
                              <button
                                className="btn btn-primary btn-sm"
                                type="button"
                                disabled={removing}
                                onClick={() => removePost(p.id, !mine)}
                              >
                                {mine ? 'Withdraw' : 'Remove'}
                              </button>
                              <button
                                className="btn btn-ghost btn-sm"
                                type="button"
                                onClick={() => { setConfirmId(null); setReason(''); }}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                        <div className="cmt-actions">
                          <button
                            type="button"
                            className={'cmt-act cmt-heart' + (p.liked ? ' on' : '')}
                            aria-label={p.liked ? 'Unlike this post' : 'Like this post'}
                            aria-pressed={p.liked}
                            onClick={() => toggleLike(p.id)}
                          >
                            <Heart size={14} fill={p.liked ? 'currentColor' : 'none'} aria-hidden="true" />
                            <span className="cmt-likes">{p.likes}</span>
                          </button>
                          {!p.deleted && !mine && (
                            <button
                              type="button"
                              className="cmt-act"
                              onClick={() => messageAuthor(p)}
                            >
                              <MessageCircle size={14} aria-hidden="true" /> Message
                            </button>
                          )}
                          {canRemove && confirmId !== p.id && (
                            <button
                              type="button"
                              className="cmt-act cmt-remove"
                              onClick={() => setConfirmId(p.id)}
                              aria-label={mine ? 'Withdraw this post' : 'Remove this post'}
                            >
                              {mine ? 'Withdraw' : 'Remove'}
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  </li>
                );
              })}
            </ul>
          )}

          {olderCursor && !loadError && (
            <button className="btn btn-ghost btn-sm cmt-older" type="button" onClick={loadOlder} disabled={loadingOlder}>
              {loadingOlder ? 'Loading…' : 'Load older posts'}
            </button>
          )}
        </div>
      ) : (
        <div id="cmt-panel-chats" role="tabpanel" aria-labelledby="cmt-tab-chats">
          <CommunityChat openWith={chatWith} />
        </div>
      )}
    </div>
  );
}
