/**
 * One stream, no recipients.
 *
 * This page used to be a private inbox: a conversation list on the left, a thread
 * on the right, and a message that reached exactly one other account. The change
 * being pinned here is that the addressee is gone — a post belongs to the
 * platform, so the assertions are about *who can see* a post (everyone), how a
 * post arrives while you are reading (behind a control, never under your eyes),
 * and who may take one down (its author, or a moderator).
 *
 * The dedupe assertions matter more than they look: the page is fed twice, once
 * by REST on mount and once by the socket join primer, and the server also echoes
 * the author's own post back over the broadcast the author already inserted
 * locally. Without id-keyed merging the stream shows the same post twice.
 *
 * The deleted-account rule is pinned here too: a post outlives its author, the
 * byline reads "Deleted account", and the only thing that disappears is the
 * person (including the Message button — there is nobody left to message).
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import Community from './Community';
import { communityApi, type CommunityPost } from '../../services/communityApi';
import { socketManager } from '../../services/socket';
import { toast } from '../../components/ui';
import { store } from '../../store/store';

const h: {
  postHandler: ((post: CommunityPost) => void) | null;
  removeHandler: ((data: { id: string }) => void) | null;
  feedHandler: ((posts: CommunityPost[]) => void) | null;
  likeHandler: ((data: { id: string; likes: number }) => void) | null;
  anonymizeHandler: ((data: { authorId: string }) => void) | null;
} = { postHandler: null, removeHandler: null, feedHandler: null, likeHandler: null, anonymizeHandler: null };

vi.mock('../../services/communityApi', () => ({
  COMMUNITY_TEXT_LIMIT: 800,
  communityApi: { list: vi.fn(), publish: vi.fn(), like: vi.fn(), remove: vi.fn() },
}));

vi.mock('../../services/socket', () => ({
  socketManager: {
    isConnected: () => true,
    connect: vi.fn(),
    subscribeCommunity: vi.fn(),
    onCommunityFeed: (cb: (posts: CommunityPost[]) => void) => {
      h.feedHandler = cb;
      return () => { h.feedHandler = null; };
    },
    onCommunityPost: (cb: (post: CommunityPost) => void) => {
      h.postHandler = cb;
      return () => { h.postHandler = null; };
    },
    onCommunityRemove: (cb: (data: { id: string }) => void) => {
      h.removeHandler = cb;
      return () => { h.removeHandler = null; };
    },
    onCommunityLike: (cb: (data: { id: string; likes: number }) => void) => {
      h.likeHandler = cb;
      return () => { h.likeHandler = null; };
    },
    onCommunityAnonymize: (cb: (data: { authorId: string }) => void) => {
      h.anonymizeHandler = cb;
      return () => { h.anonymizeHandler = null; };
    },
  },
}));

// The chat pane has its own tests; here it only has to prove a feed "Message"
// click reaches it with the right account.
vi.mock('./CommunityChat', () => ({
  default: ({ openWith }: { openWith?: { name: string } | null }) => (
    <div data-testid="chat-pane">{openWith ? `chat with ${openWith.name}` : 'no chat open'}</div>
  ),
}));

// The picture-or-initials rule has its own tests; the stream only needs a node
// per post so author ordering stays observable.
vi.mock('../../components/WalletIdentity', () => ({
  AccountPicture: ({ name }: { name?: string | null }) => <span>{name}</span>,
}));

vi.mock('../../hooks/useSocketStatus', () => ({
  useSocketStatus: () => ({ connected: true, status: 'connected', subscriptions: ['community:feed'] }),
}));

vi.mock('../../components/ui', () => ({
  useStoreVersion: () => 0,
  toast: vi.fn(),
}));

const ME = 'u-me';

function post(id: string, authorId: string, author: string, text: string, minutesAgo = 0): CommunityPost {
  return {
    id,
    authorId,
    author,
    text,
    avatarUrl: null,
    ts: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    deleted: false,
    likes: 0,
    liked: false,
  };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
}

/** Put the viewport somewhere other than the top of the stream. */
function scrollAway() {
  Object.defineProperty(window, 'scrollY', { value: 400, writable: true, configurable: true });
}

function scrollToTop() {
  Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
}

function order(): string[] {
  return screen.getAllByRole('listitem').map((li) => li.querySelector('.cmt-text')?.textContent || '');
}

describe('Community stream', () => {
  beforeEach(() => {
    vi.mocked(communityApi.list).mockReset();
    vi.mocked(communityApi.publish).mockReset();
    vi.mocked(communityApi.like).mockReset();
    vi.mocked(communityApi.remove).mockReset();
    vi.mocked(toast).mockReset();
    h.postHandler = null;
    h.removeHandler = null;
    h.feedHandler = null;
    h.likeHandler = null;
    h.anonymizeHandler = null;
    scrollToTop();
    window.scrollTo = vi.fn() as never;
    Object.assign(store.state.user, { id: ME, role: 'user', authed: true });
  });

  afterEach(() => {
    Object.assign(store.state.user, { id: '', role: 'user', authed: false });
  });

  test('the page offers no recipient: a post is addressed to the platform', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({ ok: true, data: { posts: [] } });
    render(<Community />);
    await settle();

    expect(screen.getByRole('textbox')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/reaches every account on the platform/i)).toBeInTheDocument();
    // Nothing on an inbox could pick or name a second party.
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/search contacts|to:|recipient/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/conversation/i)).not.toBeInTheDocument();
  });

  test('an empty stream invites the first post rather than reading as broken', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({ ok: true, data: { posts: [] } });
    render(<Community />);
    await settle();

    expect(screen.getByText(/Nothing has been posted yet/i)).toBeInTheDocument();
    expect(screen.getByText(/everyone signed in will see it here/i)).toBeInTheDocument();
  });

  test('posts from several accounts render side by side, newest first', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: {
        posts: [
          post('p2', 'u-other', 'Biko', 'second thing said'),
          post('p1', 'u-third', 'Achieng', 'first thing said', 5),
        ],
      },
    });
    render(<Community />);
    await settle();

    // Author and text stay paired per row: a stream that shows the right posts
    // but the wrong names is worse than an empty one.
    expect(screen.getAllByRole('listitem').map((li) => [
      li.querySelector('.cmt-author')?.textContent,
      li.querySelector('.cmt-text')?.textContent,
    ])).toEqual([
      ['Biko', 'second thing said'],
      ['Achieng', 'first thing said'],
    ]);
  });

  test('the socket join primer does not duplicate rows REST already loaded', async () => {
    const rows = [post('p1', 'u-other', 'Biko', 'only post')];
    vi.mocked(communityApi.list).mockResolvedValue({ ok: true, data: { posts: rows } });
    render(<Community />);
    await settle();

    await act(async () => { h.feedHandler?.(rows); });

    expect(screen.getAllByText('only post')).toHaveLength(1);
  });

  test('a live post lands at the top while the reader is at the top', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p1', 'u-other', 'Biko', 'older post', 30)] },
    });
    render(<Community />);
    await settle();
    scrollToTop();

    await act(async () => { h.postHandler?.(post('p2', 'u-third', 'Achieng', 'brand new post')); });

    expect(order()).toEqual(['brand new post', 'older post']);
    // Nothing queued: the reader was already looking at the top.
    expect(screen.queryByRole('button', { name: /new posts?$/i })).not.toBeInTheDocument();
  });

  test('a live post that arrives mid-read waits behind a control', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p1', 'u-other', 'Biko', 'post i am reading', 30)] },
    });
    render(<Community />);
    await settle();
    scrollAway();

    await act(async () => { h.postHandler?.(post('p2', 'u-third', 'Achieng', 'post from above')); });

    // The reader's own position is untouched: the new row is not in the list yet.
    expect(order()).toEqual(['post i am reading']);
    const pill = screen.getByRole('button', { name: /1 new post/i });

    await act(async () => { fireEvent.click(pill); });
    expect(order()).toEqual(['post from above', 'post i am reading']);
    expect(window.scrollTo).toHaveBeenCalled();
  });

  test('two live posts while scrolled away collapse into one honest count', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({ ok: true, data: { posts: [] } });
    render(<Community />);
    await settle();
    scrollAway();

    await act(async () => { h.postHandler?.(post('p1', 'u-other', 'Biko', 'first queued')); });
    await act(async () => { h.postHandler?.(post('p2', 'u-third', 'Achieng', 'second queued')); });
    // Re-delivering one of them is what a reconnect does; it must not double-count.
    await act(async () => { h.postHandler?.(post('p1', 'u-other', 'Biko', 'first queued')); });

    const pill = screen.getByRole('button', { name: /2 new posts/i });
    await act(async () => { fireEvent.click(pill); });
    expect(order()).toEqual(['second queued', 'first queued']);
  });

  test('a removal broadcast takes the row out for everyone', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: {
        posts: [
          post('p1', 'u-other', 'Biko', 'staying'),
          post('p2', 'u-third', 'Achieng', 'being taken down'),
        ],
      },
    });
    render(<Community />);
    await settle();

    await act(async () => { h.removeHandler?.({ id: 'p2' }); });

    expect(screen.getByText('staying')).toBeInTheDocument();
    expect(screen.queryByText('being taken down')).not.toBeInTheDocument();
  });

  test('a deleted account keeps their post, exactly as written', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: {
        posts: [
          { ...post('p1', 'u-gone', 'Biko', 'still here after I left'), author: 'Deleted account', deleted: true },
        ],
      },
    });
    render(<Community />);
    await settle();

    // The words stay untouched; only the byline changes.
    expect(screen.getByText('still here after I left')).toBeInTheDocument();
    const li = screen.getAllByRole('listitem')[0];
    expect(li.querySelector('.cmt-author')?.textContent).toBe('Deleted account');
    expect(screen.queryByText('Biko')).not.toBeInTheDocument();
    // There is nobody left to message, so the button is gone — the heart stays,
    // because it belongs to the post, not to the person.
    expect(screen.queryByRole('button', { name: /Message/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Like this post' })).toBeInTheDocument();
  });

  test('an account erased mid-session relabels its rows in place', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p1', 'u-gone', 'Biko', 'their words')] },
    });
    render(<Community />);
    await settle();

    await act(async () => { h.anonymizeHandler?.({ authorId: 'u-gone' }); });

    const li = screen.getAllByRole('listitem')[0];
    expect(li.querySelector('.cmt-author')?.textContent).toBe('Deleted account');
    expect(screen.getByText('their words')).toBeInTheDocument();
  });

  test('a heart is one per account and the count is shared', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [{ ...post('p1', 'u-other', 'Biko', 'like me'), likes: 3, liked: false }] },
    });
    vi.mocked(communityApi.like).mockResolvedValue({
      ok: true,
      data: { success: true, id: 'p1', liked: true, likes: 4 },
    });
    render(<Community />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Like this post' }));
    await waitFor(() => expect(communityApi.like).toHaveBeenCalledWith('p1'));
    await settle();
    expect(screen.getByRole('button', { name: 'Unlike this post' })).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();

    // A count announced over the socket moves the number everywhere...
    await act(async () => { h.likeHandler?.({ id: 'p1', likes: 9 }); });
    expect(screen.getByText('9')).toBeInTheDocument();
    // ...but whose heart it is stays this reader's own answer.
    expect(screen.getByRole('button', { name: 'Unlike this post' })).toBeInTheDocument();
  });

  test('a rejected like rolls the heart back and says why', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [{ ...post('p1', 'u-other', 'Biko', 'like me'), likes: 3, liked: false }] },
    });
    vi.mocked(communityApi.like).mockResolvedValue({ ok: false, error: 'Too many requests' });
    render(<Community />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Like this post' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Too many requests', false));
    await settle();
    expect(screen.getByRole('button', { name: 'Like this post' })).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  test('Message jumps to a private chat with that account', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p1', 'u-other', 'Biko', 'say hi')] },
    });
    render(<Community />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: /Message/ }));

    expect(screen.getByRole('tab', { name: 'Chats' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('chat-pane')).toHaveTextContent('Biko');
  });

  test('an author withdraws their own post and it leaves the stream', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p1', ME, 'Me', 'something I said')] },
    });
    vi.mocked(communityApi.remove).mockResolvedValue({ ok: true, data: { success: true, removed: true, byModerator: false } });
    render(<Community />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Withdraw this post' }));
    expect(screen.getByText(/It leaves the stream for everyone/i)).toBeInTheDocument();
    // The author does not owe a reason; only a moderator's removal is audited
    // against one, so the field would be a false demand here.
    expect(screen.queryByPlaceholderText(/Reason \(kept in the audit chain\)/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    await waitFor(() => expect(communityApi.remove).toHaveBeenCalledWith('p1', undefined));
    await settle();
    expect(screen.queryByText('something I said')).not.toBeInTheDocument();
    expect(toast).toHaveBeenCalledWith('Post withdrawn');
  });

  test('a moderator removes someone else\u2019s post with a reason that reaches the server', async () => {
    Object.assign(store.state.user, { role: 'admin' });
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p9', 'u-other', 'Biko', 'against the rules')] },
    });
    vi.mocked(communityApi.remove).mockResolvedValue({ ok: true, data: { success: true, removed: true, byModerator: true } });
    render(<Community />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Remove this post' }));
    const reasonInput = screen.getByPlaceholderText(/Reason \(kept in the audit chain\)/);
    fireEvent.change(reasonInput, { target: { value: 'harassment' } });
    // The confirm panel focuses the reason field, so a moderator can type without
    // hunting for it — the reason is the audit record, not an optional extra.
    expect(reasonInput).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(communityApi.remove).toHaveBeenCalledWith('p9', 'harassment'));
    expect(toast).toHaveBeenCalledWith('Post removed from the stream');
  });

  test('signed-in members cannot take down anyone else\u2019s post', async () => {
    Object.assign(store.state.user, { role: 'user' });
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p9', 'u-other', 'Biko', 'not mine')] },
    });
    render(<Community />);
    await settle();

    expect(screen.getByText('not mine')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove this post|Withdraw this post/ })).not.toBeInTheDocument();
  });

  test('cancelling a removal leaves the post where it is', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p1', ME, 'Me', 'keep me')] },
    });
    render(<Community />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Withdraw this post' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByText('keep me')).toBeInTheDocument();
    expect(communityApi.remove).not.toHaveBeenCalled();
  });

  test('posting sends the trimmed text and clears the composer', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({ ok: true, data: { posts: [] } });
    vi.mocked(communityApi.publish).mockResolvedValue({
      ok: true,
      data: { success: true, post: post('p1', ME, 'Me', 'hello mallchain') },
    });
    render(<Community />);
    await settle();

    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: '  hello mallchain  ' } });
    fireEvent.click(screen.getByRole('button', { name: /Post/ }));

    await waitFor(() => expect(communityApi.publish).toHaveBeenCalledWith('hello mallchain'));
    // The author sees their own copy immediately rather than waiting on the
    // socket echo, so a slow broadcast never reads as a lost post.
    await settle();
    expect(screen.getByText('hello mallchain')).toBeInTheDocument();
    expect(box).toHaveValue('');
  });

  test('the composer caps at the server limit and refuses an empty post', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({ ok: true, data: { posts: [] } });
    render(<Community />);
    await settle();

    const box = screen.getByRole('textbox');
    expect(box).toHaveAttribute('maxlength', '800');
    expect(screen.getByText('800 characters left')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Post/ })).toBeDisabled();

    fireEvent.change(box, { target: { value: 'x'.repeat(790) } });
    expect(screen.getByText('10 characters left')).toBeInTheDocument();
  });

  test('a rejected post keeps the draft and reports the server reason', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({ ok: true, data: { posts: [] } });
    vi.mocked(communityApi.publish).mockResolvedValue({ ok: false, error: 'Too many posts, slow down' });
    render(<Community />);
    await settle();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'spam spam spam' } });
    fireEvent.click(screen.getByRole('button', { name: /Post/ }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Too many posts, slow down', false));
    expect(screen.getByRole('textbox')).toHaveValue('spam spam spam');
  });

  test('a failed load explains itself and offers to retry', async () => {
    vi.mocked(communityApi.list).mockResolvedValue({ ok: false, error: 'The stream did not load.' });
    render(<Community />);
    await settle();

    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('p1', 'u-other', 'Biko', 'recovered')] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('recovered')).toBeInTheDocument());
  });

  test('older pages load on demand and stop when a short page arrives', async () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      post(`p${i}`, 'u-other', 'Biko', `post number ${i}`, i + 1)
    );
    vi.mocked(communityApi.list).mockResolvedValue({ ok: true, data: { posts: many } });
    const { unmount } = render(<Community />);
    await settle();
    expect(screen.getByRole('button', { name: /Load older posts/ })).toBeInTheDocument();

    vi.mocked(communityApi.list).mockResolvedValue({
      ok: true,
      data: { posts: [post('old1', 'u-other', 'Biko', 'the oldest post')] },
    });
    fireEvent.click(screen.getByRole('button', { name: /Load older posts/ }));
    await waitFor(() => expect(communityApi.list).toHaveBeenCalledTimes(2));
    expect(vi.mocked(communityApi.list).mock.calls[1][0]).toMatchObject({
      limit: 50,
      before: many[many.length - 1].ts,
    });

    await settle();
    expect(screen.getByText('the oldest post')).toBeInTheDocument();
    // A page shorter than the requested size is the end of the stream.
    expect(screen.queryByRole('button', { name: /Load older posts/ })).not.toBeInTheDocument();
    unmount();
  });
});
