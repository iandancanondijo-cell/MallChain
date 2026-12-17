/**
 * One row in the stream. Handles every X interaction — like, repost (plain and
 * quote), reply, bookmark, share, poll voting and delete — optimistically, and
 * propagates the patched row upward so a list stays consistent.
 *
 * Broadcast rows carry viewer fields as false; this component keeps its own
 * truth after a toggle rather than trusting the next push for those booleans.
 */
import { useEffect, useRef, useState } from 'react';
import {
  Heart, MessageCircle, Repeat2, Bookmark, Share, MoreHorizontal,
  Trash2, Quote, Loader2, Link2, Award, Ban, Clock, ThumbsUp, ThumbsDown, HandCoins,
} from 'lucide-react';
import { toast } from '../../components/ui';
import {
  communityApi, type CommunityPoll, type CommunityPost, type CommunityReviewVote,
} from '../../services/communityApi';
import { store } from '../../store/store';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { sendMallcoinTransfer } from '../../services/mallcoinTx';
import { resolveAssetUrl } from '../../services/assets';
import Composer from './Composer';
import { Avatar, RichText, fullDate, timeAgo } from './CommunityCommon';

function formatCount(n: number): string {
  if (n <= 0) return '';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

function shareUrl(postId: string): string {
  return `${window.location.origin}${window.location.pathname}#/community/post/${postId}`;
}

function formatRemaining(ms: number): string {
  const total = Math.ceil(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * One idempotency key per tip attempt. It is generated when the panel opens and
 * kept until the tip settles, so a double-clicked Send or a retry after a dead
 * response is the same tip on the server rather than a second transfer.
 */
function newTipKey(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  return `tip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatMlcns(n: number): string {
  return n.toFixed(6).replace(/\.?0+$/, '') || '0';
}

const TIP_MIN = 0.01;
const TIP_MAX = 100;
const TIP_PRESETS = [1, 5, 10];
const TIP_MLCNS_DECIMALS = 6;

export default function PostCard({
  post, navigate, onChange, onRemoved, onBlocked, detail, reviewNeeded,
}: {
  post: CommunityPost;
  navigate: (p: string) => void;
  onChange?: (next: CommunityPost) => void;
  onRemoved?: (id: string) => void;
  /** Fired when the viewer blocks this post's author, so a list can drop their rows. */
  onBlocked?: (authorId: string) => void;
  detail?: boolean;
  /** The agree threshold for a pending row; renders vote buttons when set. */
  reviewNeeded?: number;
}) {
  const [row, setRow] = useState(post);
  useEffect(() => setRow(post), [post]);

  // Mirrors `row` so patchTarget can hand the parent the next value outside the
  // setRow updater — calling a parent setState from inside another component's
  // updater is the "update a component while rendering a different component"
  // warning, and without it an async action's rollback would still be built
  // from the closure captured before its own optimistic patch.
  const rowRef = useRef(row);
  rowRef.current = row;

  const me = store.state.user;
  const isRepost = row.kind === 'repost' && Boolean(row.repostOf);
  const target: CommunityPost = isRepost && row.repostOf ? row.repostOf : row;
  const [busy, setBusy] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [repostMenu, setRepostMenu] = useState(false);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);
  const [tipRail, setTipRail] = useState<'mlpts' | 'mcns'>('mlpts');
  const [tipAmount, setTipAmount] = useState('');
  const [tipMemo, setTipMemo] = useState('');
  const [tipError, setTipError] = useState('');
  const tipKeyRef = useRef('');
  // Set after an on-chain broadcast so a confirm retry reuses the same hash
  // instead of signing and sending a second transfer.
  const tipMlcnsPendingRef = useRef<{ postId: string; key: string; txHash: string; amount: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const canModerate = me.role === 'admin' || me.role === 'superadmin';
  const canDelete = row.authorId === me.id || canModerate;
  // The server refuses to repost your own post, so the action must not be
  // offered — quoting your own post stays available from the … menu instead.
  const canRepost = target.authorId !== me.id;
  // Tipping yourself is the server's 400; the deleted-account author has no
  // wallet to receive points, so neither account is offered the button.
  const canTip = target.authorId !== me.id && !target.deleted;
  const tips = {
    total: target.tips?.total ?? 0,
    myTotal: target.tips?.myTotal ?? 0,
    onchainTotal: target.tips?.onchainTotal ?? 0,
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  /** Patch the row being acted on — nested when this is a repost pointer. */
  const patchTarget = (patch: Partial<CommunityPost>) => {
    const current = rowRef.current;
    const next = current.kind === 'repost' && current.repostOf
      ? { ...current, repostOf: { ...current.repostOf, ...patch } }
      : { ...current, ...patch };
    rowRef.current = next;
    setRow(next);
    onChange?.(next);
  };

  const like = async () => {
    if (busy) return;
    setBusy('like');
    const wasLiked = target.liked;
    const wasCount = target.likes;
    patchTarget({ liked: !wasLiked, likes: wasCount + (wasLiked ? -1 : 1) });
    const result = await communityApi.like(target.id);
    setBusy(null);
    if (!result.ok) {
      patchTarget({ liked: wasLiked, likes: wasCount });
      toast(result.error || 'Could not like this post', false);
      return;
    }
    patchTarget({ liked: Boolean(result.data?.liked), likes: Number(result.data?.likes) || 0 });
  };

  const bookmark = async () => {
    if (busy) return;
    setBusy('bookmark');
    const was = target.bookmarked;
    patchTarget({ bookmarked: !was });
    const result = await communityApi.bookmark(target.id);
    setBusy(null);
    if (!result.ok) {
      patchTarget({ bookmarked: was });
      toast(result.error || 'Could not save this post', false);
      return;
    }
    patchTarget({ bookmarked: Boolean(result.data?.bookmarked) });
    toast(result.data?.bookmarked ? 'Added to your bookmarks' : 'Removed from bookmarks');
  };

  const repost = async () => {
    if (busy) return;
    setBusy('repost');
    setRepostMenu(false);
    const was = target.reposted;
    const count = target.reposts;
    patchTarget({ reposted: !was, reposts: Math.max(0, count + (was ? -1 : 1)) });
    const result = await communityApi.repost(target.id);
    setBusy(null);
    if (!result.ok) {
      patchTarget({ reposted: was, reposts: count });
      toast(result.error || 'Could not repost', false);
      return;
    }
    patchTarget({ reposted: Boolean(result.data?.reposted), reposts: Number(result.data?.reposts) || 0 });
    toast(result.data?.reposted ? 'Reposted' : 'Repost removed');
  };

  const remove = async () => {
    setMenuOpen(false);
    if (busy) return;
    setBusy('delete');
    const result = await communityApi.remove(row.id);
    setBusy(null);
    if (!result.ok) {
      toast(result.error || 'Could not delete this post', false);
      return;
    }
    onRemoved?.(row.id);
    toast('Post deleted');
  };

  const copyLink = async () => {
    setMenuOpen(false);
    try {
      await navigator.clipboard.writeText(shareUrl(target.id));
      toast('Link copied');
    } catch {
      toast('Could not copy the link', false);
    }
  };

  const vote = async (option: number) => {
    if (busy || !target.poll || target.poll.myVote !== null) return;
    setBusy('poll');
    const result = await communityApi.vote(target.id, option);
    setBusy(null);
    if (!result.ok) {
      toast(result.error || 'Could not record your vote', false);
      return;
    }
    if (result.data?.poll) patchTarget({ poll: result.data.poll });
  };

  const toggleTip = () => {
    if (busy) return;
    // The key is minted once per open panel: closing and reopening without
    // sending is still "no tip", so it is only retired after a success.
    if (!tipKeyRef.current) tipKeyRef.current = newTipKey();
    setTipError('');
    setTipOpen((open) => !open);
  };

  const finishTip = () => {
    setTipOpen(false);
    setTipAmount('');
    setTipMemo('');
    tipKeyRef.current = '';
    tipMlcnsPendingRef.current = null;
  };

  const sendMlptsTip = async (value: number) => {
    setBusy('tip');
    setTipError('');
    const result = await communityApi.tip(target.id, {
      amount: value,
      memo: tipMemo.trim() || undefined,
      key: tipKeyRef.current || newTipKey(),
    });
    setBusy(null);
    if (!result.ok) {
      // `wallet_required` and `insufficient_mlpts` both arrive as a code plus a
      // readable message — the message is what a user can act on.
      setTipError(result.serverMessage || result.error || 'Could not send the tip.');
      return;
    }
    if (result.data?.tips) patchTarget({ tips: result.data.tips });
    finishTip();
    const who = target.username ? `@${target.username}` : target.author;
    toast(`Tipped ${value.toFixed(2)} MLPTS to ${who}`);
  };

  const sendOnchainTip = async (value: number) => {
    const key = tipKeyRef.current || newTipKey();
    tipKeyRef.current = key;
    setBusy('tip');
    setTipError('');
    try {
      const pending = tipMlcnsPendingRef.current;
      const reuse = pending && pending.postId === target.id && pending.key === key && pending.amount === value;
      let txHash: string;
      if (reuse) {
        txHash = pending.txHash;
      } else {
        const targetRes = await communityApi.tipTarget(target.id);
        if (!targetRes.ok || !targetRes.data?.target?.address) {
          setTipError(targetRes.serverMessage || targetRes.error || 'Could not prepare the on-chain tip.');
          return;
        }
        const fromAddress = store.state.wallet.address;
        if (!fromAddress) {
          setTipError('Connect a wallet on this device before tipping on-chain.');
          return;
        }
        const mnemonic = await requestMnemonic();
        if (!mnemonic) return;
        const note = tipMemo.trim();
        const prefix = targetRes.data.target.memoPrefix || `tip-post:${target.id}`;
        const memo = `${prefix}${note ? `: ${note}` : ''}`.slice(0, 140);
        const transfer = await sendMallcoinTransfer({
          mnemonic,
          fromAddress,
          toAddress: targetRes.data.target.address,
          amountMlcns: value,
          memo,
        });
        txHash = transfer.txHash;
        tipMlcnsPendingRef.current = { postId: target.id, key, txHash, amount: value };
      }
      const result = await communityApi.tipOnchain(target.id, {
        txHash,
        amount: value,
        memo: tipMemo.trim() || undefined,
        key,
      });
      if (!result.ok) {
        const notIndexed = result.error === 'tx_not_found';
        setTipError(notIndexed
          ? 'Your transfer is on chain; the node has not indexed it yet. Send tip again in a few seconds to confirm it without paying twice.'
          : (result.serverMessage || result.error || 'Could not record the on-chain tip.'));
        return;
      }
      if (result.data?.tips) patchTarget({ tips: result.data.tips });
      finishTip();
      const who = target.username ? `@${target.username}` : target.author;
      toast(`Tipped ${formatMlcns(value)} MLCNS on-chain to ${who}`);
    } catch (error) {
      setTipError(error instanceof Error ? error.message : 'Could not send the tip on-chain.');
    } finally {
      setBusy(null);
    }
  };

  const sendTip = async () => {
    if (busy) return;
    const value = Number(tipAmount);
    if (!Number.isFinite(value) || value < TIP_MIN || value > TIP_MAX) {
      setTipError(`Enter an amount between ${TIP_MIN} and ${TIP_MAX} ${tipRail === 'mcns' ? 'MLCNS' : 'MLPTS'}.`);
      return;
    }
    if (tipRail === 'mcns') {
      if (Math.abs(Math.round(value * 10 ** TIP_MLCNS_DECIMALS) - value * 10 ** TIP_MLCNS_DECIMALS) > 1e-9) {
        setTipError('MLCNS tips support at most 6 decimal places.');
        return;
      }
      await sendOnchainTip(value);
      return;
    }
    if (Math.abs(Math.round(value * 100) - value * 100) > 1e-9) {
      setTipError('MLPTS tips support at most 2 decimal places.');
      return;
    }
    await sendMlptsTip(value);
  };

  const openThread = () => navigate(`/community/post/${target.id}`);
  const openProfile = (id: string) => navigate(`/community/u/${id}`);

  const poll: CommunityPoll | null = target.poll;
  const pollClosed = poll?.endsAt ? new Date(poll.endsAt).getTime() < Date.now() : false;
  const showPollResults = Boolean(poll && (poll.myVote !== null || pollClosed));

  const quoted = row.kind === 'quote' && row.repostOf ? row.repostOf : null;

  const pending = row.status === 'pending';
  const review = pending ? row.review : null;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!pending || !review?.endsAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pending, review?.endsAt]);
  const msLeft = review?.endsAt ? Math.max(0, new Date(review.endsAt).getTime() - now) : 0;

  const castVote = async (choice: CommunityReviewVote) => {
    if (busy || !review) return;
    setBusy('vote');
    const result = await communityApi.voteReview(target.id, choice);
    setBusy(null);
    if (!result.ok) {
      toast(result.error || 'Could not record your vote', false);
      return;
    }
    const data = result.data;
    if (data?.status !== 'pending') {
      patchTarget({ status: data?.status || 'published' });
      onRemoved?.(row.id);
      return;
    }
    patchTarget({
      review: {
        agree: Number(data?.agree) || 0,
        disagree: Number(data?.disagree) || 0,
        myVote: choice,
        endsAt: data?.endsAt || null,
      },
    });
  };

  const blockAuthor = async () => {
    setMenuOpen(false);
    if (busy) return;
    setBusy('block');
    const result = await communityApi.block(target.authorId);
    setBusy(null);
    if (!result.ok) {
      toast(result.error || 'Could not block this account', false);
      return;
    }
    toast(result.data?.blocked ? 'Account blocked' : 'Account unblocked');
    if (result.data?.blocked) onBlocked?.(target.authorId);
  };

  return (
    <article className={`cm-post${detail ? ' cm-post--detail' : ''}`} aria-label={`Post by ${target.author}`}>
      {isRepost && (
        <div className="cm-repost-tag">
          <Repeat2 size={14} aria-hidden="true" />
          <a href={`#/community/u/${row.authorId}`}>{row.author}</a> reposted
        </div>
      )}

      <div className="cm-post-grid">
        <a
          className="cm-avatar-link"
          href={target.deleted ? undefined : `#/community/u/${target.authorId}`}
          onClick={(e) => { if (!target.deleted) { e.preventDefault(); openProfile(target.authorId); } }}
          tabIndex={target.deleted ? -1 : 0}
          aria-label={`${target.author}'s profile`}
        >
          <Avatar name={target.author} avatarUrl={target.avatarUrl} id={target.authorId} size={detail ? 48 : 44} />
        </a>

        <div className="cm-post-main">
          <header className="cm-post-head">
            <a
              href={target.deleted ? undefined : `#/community/u/${target.authorId}`}
              className="cm-post-name"
              onClick={(e) => { if (!target.deleted) { e.preventDefault(); openProfile(target.authorId); } }}
            >
              {target.author}
            </a>
            {target.username && target.username !== target.author && <span className="cm-post-handle">@{target.username}</span>}
            <span className="cm-dot" aria-hidden="true">·</span>
            {pending ? (
              <span className="cm-post-time" title={fullDate(target.ts)}>{timeAgo(target.ts)}</span>
            ) : (
              <a className="cm-post-time" href={`#/community/post/${target.id}`} title={fullDate(target.ts)}>
                {timeAgo(target.ts)}
              </a>
            )}
            <div className="cm-post-menu-wrap" ref={menuRef}>
              <button
                type="button"
                className="cm-icon-btn cm-post-menu-btn"
                aria-label="Post actions"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((open) => !open)}
              >
                <MoreHorizontal size={17} aria-hidden="true" />
              </button>
              {menuOpen && (
                <div className="cm-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => void copyLink()}>
                    <Link2 size={15} aria-hidden="true" /> Copy link
                  </button>
                  {target.authorId !== me.id && !target.deleted && !pending && (
                    <button type="button" role="menuitem" className="danger" onClick={() => void blockAuthor()}>
                      <Ban size={15} aria-hidden="true" /> Block {target.username ? `@${target.username}` : target.author}
                    </button>
                  )}
                  {!canRepost && !pending && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setMenuOpen(false); setQuoteOpen(true); }}
                    >
                      <Quote size={15} aria-hidden="true" /> Quote post
                    </button>
                  )}
                  {canDelete && (
                    <button type="button" role="menuitem" className="danger" onClick={() => void remove()}>
                      <Trash2 size={15} aria-hidden="true" /> Delete post
                    </button>
                  )}
                </div>
              )}
            </div>
          </header>

          {row.text.trim() && (
            <p className="cm-post-text"><RichText text={row.text} /></p>
          )}

          {row.media.length > 0 && (
            <div className={`cm-media cm-media--n${row.media.length}`}>
              {row.media.map((url) => {
                const asset = resolveAssetUrl(url);
                return asset ? (
                  <figure key={url} className="cm-media-item">
                    <img src={asset.url} alt="" loading="lazy" />
                  </figure>
                ) : null;
              })}
            </div>
          )}

          {poll && (
            <div className="cm-poll" aria-label="Poll">
              {poll.options.map((option, index) => {
                const pct = poll.total > 0 ? Math.round((option.votes / poll.total) * 100) : 0;
                return showPollResults ? (
                  <div key={index} className={'cm-poll-option cm-poll-option--result' + (poll.myVote === index ? ' mine' : '')}>
                    <span className="cm-poll-fill" style={{ width: `${pct}%` }} aria-hidden="true" />
                    <span className="cm-poll-label">{option.text}</span>
                    <span className="cm-poll-pct">{pct}%</span>
                  </div>
                ) : (
                  <button key={index} type="button" className="cm-poll-option" onClick={() => void vote(index)} disabled={busy === 'poll'}>
                    {option.text}
                  </button>
                );
              })}
              <div className="cm-poll-meta">
                {poll.total} {poll.total === 1 ? 'vote' : 'votes'}
                {' · '}
                {pollClosed ? 'Final results' : `Closes ${fullDate(poll.endsAt)}`}
              </div>
            </div>
          )}

          {review && (
            <div className="cm-review" aria-live="polite">
              <div className="cm-review-head">
                <Clock size={14} aria-hidden="true" />
                <strong>Community review</strong>
                <span className="cm-review-time">{msLeft > 0 ? `${formatRemaining(msLeft)} left` : 'Closing'}</span>
              </div>
              <div className="cm-review-counts">
                <span className="cm-review-agree"><ThumbsUp size={13} aria-hidden="true" /> {review.agree} agree</span>
                <span className="cm-review-disagree"><ThumbsDown size={13} aria-hidden="true" /> {review.disagree} against</span>
                {typeof reviewNeeded === 'number' && (
                  <span className="cm-review-needed">{reviewNeeded} needed to publish</span>
                )}
              </div>
              {typeof reviewNeeded === 'number' ? (
                <div className="cm-review-vote">
                  <button
                    type="button"
                    className={'cm-vote cm-vote--agree' + (review.myVote === 'agree' ? ' active' : '')}
                    aria-pressed={review.myVote === 'agree'}
                    disabled={busy === 'vote'}
                    onClick={() => void castVote('agree')}
                  >
                    {busy === 'vote' ? <Loader2 size={14} className="cm-spin" aria-hidden="true" /> : <ThumbsUp size={14} aria-hidden="true" />}
                    Agree
                  </button>
                  <button
                    type="button"
                    className={'cm-vote cm-vote--disagree' + (review.myVote === 'disagree' ? ' active' : '')}
                    aria-pressed={review.myVote === 'disagree'}
                    disabled={busy === 'vote'}
                    onClick={() => void castVote('disagree')}
                  >
                    <ThumbsDown size={14} aria-hidden="true" />
                    Disagree
                  </button>
                </div>
              ) : (
                <p className="cm-review-hint">
                  If the room agrees before the window closes, this post goes live. Otherwise it is withdrawn and you are notified.
                </p>
              )}
            </div>
          )}

          {quoted && (
            <a className="cm-quoted cm-quoted--inline" href={`#/community/post/${quoted.id}`}>
              <div className="cm-quoted-head">
                <Avatar name={quoted.author} avatarUrl={quoted.avatarUrl} id={quoted.authorId} size={20} />
                <strong>{quoted.author}</strong>
                {quoted.username && quoted.username !== quoted.author && <span>@{quoted.username}</span>}
                <span className="cm-dot" aria-hidden="true">·</span>
                <span>{timeAgo(quoted.ts)}</span>
              </div>
              <p><RichText text={quoted.text} /></p>
              {quoted.media[0] && resolveAssetUrl(quoted.media[0]) && (
                <img src={resolveAssetUrl(quoted.media[0])!.url} alt="" loading="lazy" />
              )}
            </a>
          )}

          {!detail && !isRepost && row.kind === 'reply' && (
            <span className="cm-reply-context">Reply</span>
          )}

          {!pending && (
          <footer className="cm-actions">
            <button
              type="button"
              className="cm-action"
              onClick={openThread}
              aria-label={`${target.replies} replies`}
              title="Reply"
            >
              <MessageCircle size={18} aria-hidden="true" />
              <span>{formatCount(target.replies)}</span>
            </button>

            {canRepost && (
              <div className="cm-action-wrap">
                <button
                  type="button"
                  className={'cm-action cm-action--repost' + (target.reposted ? ' active' : '')}
                  onClick={() => setRepostMenu((open) => !open)}
                  aria-label={`${target.reposts} reposts`}
                  aria-expanded={repostMenu}
                  title="Repost"
                  disabled={busy === 'repost'}
                >
                  {busy === 'repost' ? <Loader2 size={18} className="cm-spin" aria-hidden="true" /> : <Repeat2 size={18} aria-hidden="true" />}
                  <span>{formatCount(target.reposts)}</span>
                </button>
                {repostMenu && (
                  <div className="cm-menu cm-menu--repost" role="menu">
                    <button type="button" role="menuitem" onClick={() => void repost()}>
                      <Repeat2 size={15} aria-hidden="true" /> {target.reposted ? 'Undo repost' : 'Repost'}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setRepostMenu(false); setQuoteOpen(true); }}
                    >
                      <Quote size={15} aria-hidden="true" /> Quote post
                    </button>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              className={'cm-action cm-action--like' + (target.liked ? ' active' : '')}
              onClick={() => void like()}
              aria-pressed={target.liked}
              aria-label={`${target.likes} likes`}
              title="Like"
              disabled={busy === 'like'}
            >
              <Heart size={18} fill={target.liked ? 'currentColor' : 'none'} aria-hidden="true" />
              <span>{formatCount(target.likes)}</span>
            </button>

            {canTip && (
              <button
                type="button"
                className={'cm-action cm-action--tip' + (tips.total > 0 || tips.onchainTotal > 0 ? ' active' : '')}
                onClick={toggleTip}
                aria-expanded={tipOpen}
                aria-label={tips.total > 0 || tips.onchainTotal > 0
                  ? `${tips.total} MLPTS${tips.onchainTotal > 0 ? ` and ${formatMlcns(tips.onchainTotal)} MLCNS` : ''} tipped`
                  : 'Tip the author'}
                title="Tip the author"
                disabled={busy === 'tip'}
              >
                <HandCoins size={18} aria-hidden="true" />
                <span>{formatCount(tips.total)}</span>
              </button>
            )}

            <button
              type="button"
              className={'cm-action cm-action--bookmark' + (target.bookmarked ? ' active' : '')}
              onClick={() => void bookmark()}
              aria-pressed={target.bookmarked}
              aria-label={target.bookmarked ? 'Remove bookmark' : 'Bookmark'}
              title="Bookmark"
              disabled={busy === 'bookmark'}
            >
              <Bookmark size={18} fill={target.bookmarked ? 'currentColor' : 'none'} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="cm-action"
              onClick={() => void copyLink()}
              aria-label="Copy link"
              title="Copy link"
            >
              <Share size={17} aria-hidden="true" />
            </button>
          </footer>
          )}

          {!pending && tipOpen && canTip && (
            <div className="cm-tip" role="group" aria-label="Send a tip">
              <div className="cm-tip-head">
                <HandCoins size={16} aria-hidden="true" />
                <strong>Tip {target.username ? `@${target.username}` : target.author}</strong>
                <span className="cm-tip-balance">
                  {tipRail === 'mcns'
                    ? `On-chain ${Number(store.state.balances.MALL || 0).toFixed(2)} MLCNS`
                    : `You have ${store.state.balances.MLPTS.toFixed(2)} MLPTS`}
                </span>
              </div>
              <div className="cm-tip-rails" role="group" aria-label="Tip currency">
                <button
                  type="button"
                  className={'cm-tip-rail' + (tipRail === 'mlpts' ? ' active' : '')}
                  aria-pressed={tipRail === 'mlpts'}
                  onClick={() => { setTipRail('mlpts'); setTipError(''); }}
                >
                  MLPTS
                </button>
                <button
                  type="button"
                  className={'cm-tip-rail' + (tipRail === 'mcns' ? ' active' : '')}
                  aria-pressed={tipRail === 'mcns'}
                  onClick={() => { setTipRail('mcns'); setTipError(''); }}
                >
                  MLCNS on-chain
                </button>
              </div>
              {tipRail === 'mcns' && (
                <p className="cm-tip-hint">
                  Signed in your wallet and sent straight to the author&apos;s address; recorded on this post once the node confirms it.
                </p>
              )}
              <div className="cm-tip-amounts">
                {TIP_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={'cm-tip-preset' + (Number(tipAmount) === preset ? ' active' : '')}
                    onClick={() => { setTipAmount(String(preset)); setTipError(''); }}
                  >
                    {preset}
                  </button>
                ))}
                <input
                  className="cm-tip-input"
                  inputMode="decimal"
                  placeholder="Custom"
                  aria-label={`Tip amount in ${tipRail === 'mcns' ? 'MLCNS' : 'MLPTS'}`}
                  value={tipAmount}
                  onChange={(event) => {
                    setTipAmount(event.target.value.replace(/[^0-9.]/g, ''));
                    setTipError('');
                  }}
                />
                <span className="cm-tip-unit">{tipRail === 'mcns' ? 'MLCNS' : 'MLPTS'}</span>
              </div>
              <input
                className="cm-tip-memo"
                placeholder="Add a note (optional)"
                aria-label="Tip note"
                maxLength={120}
                value={tipMemo}
                onChange={(event) => setTipMemo(event.target.value)}
              />
              {tipError && <p className="cm-tip-error" role="alert">{tipError}</p>}
              <div className="cm-tip-actions">
                <button
                  type="button"
                  className="cm-pill cm-pill--ghost cm-pill--sm"
                  onClick={() => setTipOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="cm-pill cm-pill--primary cm-pill--sm"
                  onClick={() => void sendTip()}
                  disabled={busy === 'tip'}
                >
                  {busy === 'tip'
                    ? <Loader2 size={14} className="cm-spin" aria-hidden="true" />
                    : <HandCoins size={14} aria-hidden="true" />}
                  Send tip
                </button>
              </div>
            </div>
          )}

          {!pending && (target.rewardPoints > 0 || tips.total > 0 || tips.onchainTotal > 0) && (
            <div className="cm-earned">
              {target.rewardPoints > 0 && (
                <div className="cm-reward" title="Mallpoints this post has earned from engagements">
                  <Award size={14} aria-hidden="true" />
                  <strong>{target.rewardPoints.toFixed(2)}</strong>
                  <span>MLPTS earned</span>
                </div>
              )}
              {tips.total > 0 && (
                <div
                  className="cm-reward cm-reward--tips"
                  title={tips.myTotal > 0 ? `You have tipped ${tips.myTotal.toFixed(2)} MLPTS` : 'Tips from readers'}
                >
                  <HandCoins size={14} aria-hidden="true" />
                  <strong>{tips.total.toFixed(2)}</strong>
                  <span>MLPTS tipped</span>
                  {tips.myTotal > 0 && <em className="cm-tips-mine">you sent {tips.myTotal.toFixed(2)}</em>}
                </div>
              )}
              {tips.onchainTotal > 0 && (
                <div className="cm-reward cm-reward--tips" title="MLCNS tipped on-chain">
                  <HandCoins size={14} aria-hidden="true" />
                  <strong>{formatMlcns(tips.onchainTotal)}</strong>
                  <span>MLCNS tipped on-chain</span>
                </div>
              )}
            </div>
          )}

          {quoteOpen && (
            <div className="cm-quote-panel">
              <Composer
                name={me.name || 'You'}
                avatarUrl={me.avatarUrl}
                avatarId={me.id}
                quoteOf={target}
                compact
                autoFocus
                placeholder="Add a comment"
                onPosted={() => setQuoteOpen(false)}
                onCancel={() => setQuoteOpen(false)}
                submitLabel="Quote"
              />
            </div>
          )}
        </div>
      </div>
    </article>
  );
}
