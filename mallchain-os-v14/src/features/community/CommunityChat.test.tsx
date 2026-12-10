/**
 * The private half of Community.
 *
 * The open stream is tested elsewhere; what is pinned here is that a p2p chat
 * stays *p2p* in behaviour and reads like the chat apps people already know:
 * a recent-chats list with last lines and unread counts, one thread on the
 * right, bubbles aligned by who wrote them, and a live message landing in the
 * open thread (or bumping the row) without a refetch.
 *
 * Every socket subscription is per-conversation and participant-checked on the
 * server — the client's job is only to join while the thread is open and drop
 * it when it closes.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import CommunityChat, { type ChatOpenRequest } from './CommunityChat';
import { chatApi, type ChatConversation, type ChatMessage } from '../../services/chatApi';
import { socketManager, type ChatMessageData } from '../../services/socket';
import { toast } from '../../components/ui';
import { store } from '../../store/store';

const h: {
  messageHandler: ((m: ChatMessageData) => void) | null;
} = { messageHandler: null };

vi.mock('../../services/chatApi', () => ({
  chatApi: {
    list: vi.fn(),
    thread: vi.fn(),
    send: vi.fn(),
    markRead: vi.fn(),
    start: vi.fn(),
  },
}));

vi.mock('../../services/socket', () => ({
  socketManager: {
    subscribeConversation: vi.fn(),
    unsubscribeConversation: vi.fn(),
    onMessageNew: (cb: (m: ChatMessageData) => void) => {
      h.messageHandler = cb;
      return () => { h.messageHandler = null; };
    },
  },
}));

// Nothing is asserted from the picture itself here; rendering the name again
// would collide with the row's own name in text queries.
vi.mock('../../components/WalletIdentity', () => ({
  AccountPicture: () => null,
}));

vi.mock('../../components/ui', () => ({
  useStoreVersion: () => 0,
  toast: vi.fn(),
}));

const ME = 'u-me';
const THEM = 'u-them';

function conv(id: string, name: string, extra: Partial<ChatConversation> = {}): ChatConversation {
  return {
    id,
    userId: THEM,
    name,
    username: name.toLowerCase(),
    avatarUrl: null,
    deleted: false,
    unread: 0,
    lastMessage: null,
    ...extra,
  };
}

function msg(id: string, from: 'me' | 'them', text: string, minutesAgo = 0): ChatMessage {
  return { id, from, text, ts: new Date(Date.now() - minutesAgo * 60_000).toISOString() };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
}

describe('Community p2p chat', () => {
  beforeEach(() => {
    vi.mocked(chatApi.list).mockReset();
    vi.mocked(chatApi.thread).mockReset();
    vi.mocked(chatApi.send).mockReset();
    vi.mocked(chatApi.markRead).mockReset();
    vi.mocked(chatApi.start).mockReset();
    vi.mocked(toast).mockReset();
    vi.mocked(socketManager.subscribeConversation).mockClear();
    vi.mocked(socketManager.unsubscribeConversation).mockClear();
    vi.mocked(chatApi.markRead).mockResolvedValue({ ok: true, data: { success: true } });
    h.messageHandler = null;
    Object.assign(store.state.user, { id: ME, role: 'user', authed: true });
  });

  afterEach(() => {
    Object.assign(store.state.user, { id: '', role: 'user', authed: false });
  });

  test('the list shows each chat with its last line and unread count', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({
      ok: true,
      data: [
        conv('c1', 'Biko', {
          unread: 2,
          lastMessage: { text: 'see you soon', ts: new Date().toISOString(), mine: false },
        }),
        conv('c2', 'Achieng', {
          lastMessage: { text: 'sent the receipt', ts: new Date().toISOString(), mine: true },
        }),
      ],
    });
    render(<CommunityChat />);
    await settle();

    expect(screen.getByText('Biko')).toBeInTheDocument();
    expect(screen.getByText('see you soon')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    // A row for what *I* sent says so — the reader is not guessing whose line it was.
    expect(screen.getByText('You: sent the receipt')).toBeInTheDocument();
  });

  test('opening a chat loads its messages, joins its room and marks it read', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({
      ok: true,
      data: [conv('c1', 'Biko', { unread: 2, lastMessage: { text: 'see you soon', ts: new Date().toISOString(), mine: false } })],
    });
    vi.mocked(chatApi.thread).mockResolvedValue({
      ok: true,
      data: { id: 'c1', messages: [msg('m1', 'them', 'hi there')] },
    });
    const { unmount } = render(<CommunityChat />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: /Biko/ }));
    await waitFor(() => expect(chatApi.thread).toHaveBeenCalledWith('c1'));
    await settle();

    expect(screen.getByText('hi there')).toBeInTheDocument();
    expect(socketManager.subscribeConversation).toHaveBeenCalledWith('c1');
    expect(chatApi.markRead).toHaveBeenCalledWith('c1');
    // The badge is what the read receipt is for.
    expect(screen.queryByText('2')).not.toBeInTheDocument();

    unmount();
    expect(socketManager.unsubscribeConversation).toHaveBeenCalledWith('c1');
  });

  test('sending puts the message in the thread and moves the row to the front', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({
      ok: true,
      data: [
        conv('c1', 'Biko'),
        conv('c2', 'Achieng', { lastMessage: { text: 'older chat', ts: new Date(Date.now() - 3_600_000).toISOString(), mine: false } }),
      ],
    });
    vi.mocked(chatApi.thread).mockResolvedValue({ ok: true, data: { id: 'c1', messages: [] } });
    vi.mocked(chatApi.send).mockResolvedValue({
      ok: true,
      data: { success: true, message: msg('m9', 'me', 'hello you') },
    });
    render(<CommunityChat />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: /Biko/ }));
    await settle();

    const box = screen.getByRole('textbox', { name: 'Write a message' });
    fireEvent.change(box, { target: { value: '  hello you  ' } });
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }));

    await waitFor(() => expect(chatApi.send).toHaveBeenCalledWith('c1', 'hello you'));
    await settle();
    expect(screen.getByText('hello you')).toBeInTheDocument();
    expect(box).toHaveValue('');
    expect(screen.getByText('You: hello you')).toBeInTheDocument();
  });

  test('a live message lands in the open thread and is marked read', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({ ok: true, data: [conv('c1', 'Biko')] });
    vi.mocked(chatApi.thread).mockResolvedValue({ ok: true, data: { id: 'c1', messages: [msg('m1', 'them', 'first')] } });
    render(<CommunityChat />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: /Biko/ }));
    await settle();

    await act(async () => {
      h.messageHandler?.({ id: 'm2', conversationId: 'c1', senderId: THEM, text: 'typing live', ts: new Date().toISOString() });
    });

    // In the thread (the chat row's last line shows it too, which is the point).
    const msgs = document.querySelector('.cmt-msgs') as HTMLElement;
    expect(within(msgs).getByText('typing live')).toBeInTheDocument();
    // Opening marks the backlog read; the live line is receipted too.
    await waitFor(() =>
      expect(vi.mocked(chatApi.markRead).mock.calls.filter((c) => c[0] === 'c1').length).toBeGreaterThanOrEqual(2)
    );
  });

  test('a live message for a chat that is not open bumps its row instead', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({
      ok: true,
      data: [conv('c1', 'Biko'), conv('c2', 'Achieng')],
    });
    render(<CommunityChat />);
    await settle();

    await act(async () => {
      h.messageHandler?.({ id: 'm2', conversationId: 'c1', senderId: THEM, text: 'are you there', ts: new Date().toISOString() });
    });

    expect(screen.getByText('are you there')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
  });

  test('the same message delivered twice is shown once', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({ ok: true, data: [conv('c1', 'Biko')] });
    vi.mocked(chatApi.thread).mockResolvedValue({ ok: true, data: { id: 'c1', messages: [] } });
    render(<CommunityChat />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: /Biko/ }));
    await settle();

    const live: ChatMessageData = { id: 'm2', conversationId: 'c1', senderId: THEM, text: 'only once', ts: new Date().toISOString() };
    await act(async () => { h.messageHandler?.(live); });
    await act(async () => { h.messageHandler?.(live); });

    // Once in the thread — the row's last line is the same message, not a second one.
    const msgs = document.querySelector('.cmt-msgs') as HTMLElement;
    expect(within(msgs).getAllByText('only once')).toHaveLength(1);
  });

  test('a Message click from the stream opens the chat with that account', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({ ok: true, data: [] });
    vi.mocked(chatApi.start).mockResolvedValue({ ok: true, data: { success: true, conversation: conv('c1', 'Biko') } });
    vi.mocked(chatApi.thread).mockResolvedValue({ ok: true, data: { id: 'c1', messages: [msg('m1', 'them', 'hey')] } });
    const openWith: ChatOpenRequest = { userId: THEM, name: 'Biko', nonce: 1 };
    render(<CommunityChat openWith={openWith} />);
    await settle();

    await waitFor(() => expect(chatApi.start).toHaveBeenCalledWith({ recipientId: THEM }));
    await settle();
    // The thread is on screen without hunting for it in the list.
    expect(screen.getByText('hey')).toBeInTheDocument();
  });

  test('a new chat can be started by username', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({ ok: true, data: [] });
    vi.mocked(chatApi.start).mockResolvedValue({ ok: true, data: { success: true, conversation: conv('c9', 'Wanjiku') } });
    vi.mocked(chatApi.thread).mockResolvedValue({ ok: true, data: { id: 'c9', messages: [] } });
    render(<CommunityChat />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: /New chat/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Username' }), { target: { value: 'wanjiku' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start chat' }));

    await waitFor(() => expect(chatApi.start).toHaveBeenCalledWith({ recipientUsername: 'wanjiku' }));
    await settle();
    // The new chat is both listed and open (name in the row and the thread head).
    expect(screen.getAllByText('Wanjiku').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('No messages yet. Say hello.')).toBeInTheDocument();
  });

  test('a chat with an erased account reads as Deleted account and says the account is gone', async () => {
    vi.mocked(chatApi.list).mockResolvedValue({
      ok: true,
      data: [conv('c1', 'Deleted account', { userId: 'u-gone', username: null, deleted: true })],
    });
    vi.mocked(chatApi.thread).mockResolvedValue({ ok: true, data: { id: 'c1', messages: [msg('m1', 'them', 'before I left')] } });
    render(<CommunityChat />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: /Deleted account/ }));
    await settle();

    expect(screen.getByText('before I left')).toBeInTheDocument();
    expect(screen.getByText('This account was deleted')).toBeInTheDocument();
  });
});
