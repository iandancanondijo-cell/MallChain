import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { toast } from '../../components/ui';
import { AccountPicture } from '../../components/WalletIdentity';
import { chatApi, type ChatConversation, type ChatMessage } from '../../services/chatApi';
import { socketManager, type ChatMessageData } from '../../services/socket';
import { store } from '../../store/store';
import { timeAgo } from '../../services/notificationFeed';
import { ArrowLeft, Send, SquarePen } from 'lucide-react';
import './Community.css';

/** A "Message" click on a feed row: open (or start) the chat with that account. */
export interface ChatOpenRequest {
  userId: string;
  name: string;
  /** Changes on every request so re-clicking the same author re-opens their chat. */
  nonce: number;
}

function upsertConversation(prev: ChatConversation[], conv: ChatConversation): ChatConversation[] {
  const idx = prev.findIndex((c) => c.id === conv.id);
  if (idx === -1) return [conv, ...prev];
  const merged = { ...prev[idx], ...conv, lastMessage: conv.lastMessage ?? prev[idx].lastMessage ?? null };
  return [merged, ...prev.filter((_, i) => i !== idx)];
}

function bumpConversation(
  prev: ChatConversation[],
  conversationId: string,
  lastMessage: { text: string; ts: string; mine: boolean },
  reading: boolean
): ChatConversation[] {
  const idx = prev.findIndex((c) => c.id === conversationId);
  if (idx === -1) return prev;
  const conv = prev[idx];
  const unread = lastMessage.mine || reading ? 0 : conv.unread + 1;
  const updated = { ...conv, unread, lastMessage };
  return [updated, ...prev.filter((_, i) => i !== idx)];
}

/**
 * CommunityChat — the private half of Community: two accounts, one thread,
 * nobody else. The open stream is where anything can be said to everyone; this
 * pane is where two people talk to each other, and the server enforces that
 * (every read, write and socket subscription is participant-checked).
 *
 * Layout mirrors the chat apps people already know: the recent chats list on
 * the left, the open thread on the right, and on a phone the thread takes the
 * screen with a back control to the list.
 */
export default function CommunityChat({ openWith }: { openWith?: ChatOpenRequest | null }) {
  const myId = store.state.user.id;

  const [convs, setConvs] = useState<ChatConversation[]>([]);
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [threadState, setThreadState] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [starting, setStarting] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  const activeRef = useRef<string | null>(activeId);
  activeRef.current = activeId;
  const myRef = useRef(myId);
  myRef.current = myId;

  const loadList = useCallback(async () => {
    setListState('loading');
    const res = await chatApi.list();
    if (res.ok && res.data) {
      setConvs(res.data);
      setListState('ready');
    } else {
      setListState('error');
    }
  }, []);

  useEffect(() => { loadList(); }, [loadList]);

  const openConversation = useCallback((id: string | null) => {
    setActiveId(id);
    if (!id) return;
    setConvs((prev) => prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)));
    void chatApi.markRead(id);
  }, []);

  // A feed "Message" click: start (or return) the chat with that account and
  // land on it. Keyed on the nonce so the same author can be re-opened.
  useEffect(() => {
    if (!openWith) return;
    let alive = true;
    setStarting(true);
    void chatApi.start({ recipientId: openWith.userId }).then((res) => {
      if (!alive) return;
      setStarting(false);
      if (res.ok && res.data) {
        setConvs((prev) => upsertConversation(prev, res.data!.conversation));
        openConversation(res.data.conversation.id);
      } else {
        toast(res.error || 'Could not open that chat', false);
      }
    });
    return () => { alive = false; };
  }, [openWith?.nonce, openConversation]);

  // Open thread: load its messages, join its room while it is on screen.
  useEffect(() => {
    if (!activeId) {
      setMessages([]);
      setThreadState('idle');
      return;
    }
    let alive = true;
    setThreadState('loading');
    void chatApi.thread(activeId).then((res) => {
      if (!alive) return;
      if (res.ok && res.data) {
        setMessages(res.data.messages);
        setThreadState('ready');
      } else {
        toast(res.error || 'That chat did not load', false);
        setThreadState('ready');
      }
    });
    socketManager.subscribeConversation(activeId);
    return () => {
      alive = false;
      socketManager.unsubscribeConversation(activeId);
    };
  }, [activeId]);

  // One live listener for every thread: it lands in the open one, or bumps the
  // row in the list. Only this account's own tabs are in the room, so me/them
  // is decided here by comparing the sender.
  useEffect(() => {
    const off = socketManager.onMessageNew((m: ChatMessageData) => {
      const mine = String(m.senderId) === String(myRef.current);
      const reading = m.conversationId === activeRef.current;
      const row: ChatMessage = { id: m.id, from: mine ? 'me' : 'them', text: m.text, ts: m.ts };
      if (reading) {
        setMessages((prev) => (prev.some((x) => x.id === row.id) ? prev : [...prev, row]));
        if (!mine) void chatApi.markRead(m.conversationId);
      }
      setConvs((prev) =>
        bumpConversation(prev, m.conversationId, { text: m.text, ts: m.ts, mine }, reading)
      );
    });
    return off;
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages.length, activeId]);

  const send = async () => {
    const body = draft.trim();
    if (!body || !activeId || sending) return;
    setSending(true);
    const res = await chatApi.send(activeId, body);
    setSending(false);
    if (res.ok && res.data) {
      const message = res.data.message;
      setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]));
      setDraft('');
      setConvs((prev) => bumpConversation(prev, activeId, { text: body, ts: message.ts, mine: true }, true));
    } else {
      toast(res.error || 'Failed to send', false);
    }
  };

  const startByUsername = async (e: FormEvent) => {
    e.preventDefault();
    const username = newName.trim();
    if (!username || starting) return;
    setStarting(true);
    const res = await chatApi.start({ recipientUsername: username });
    setStarting(false);
    if (res.ok && res.data) {
      setConvs((prev) => upsertConversation(prev, res.data!.conversation));
      setNewName('');
      setNewOpen(false);
      openConversation(res.data.conversation.id);
    } else {
      toast(res.error || 'No account with that username', false);
    }
  };

  const active = convs.find((c) => c.id === activeId) || null;

  return (
    <div className={'cmt-chat' + (activeId ? ' open' : '')}>
      <aside className="cmt-conv-pane" aria-label="Chats">
        <div className="cmt-conv-head">
          <h2>Chats</h2>
          <button type="button" className="cmt-newchat-btn" onClick={() => setNewOpen((v) => !v)}>
            <SquarePen size={14} aria-hidden="true" /> New chat
          </button>
        </div>

        {newOpen && (
          <form className="cmt-newchat" onSubmit={startByUsername}>
            <input
              className="input"
              placeholder="Username"
              aria-label="Username"
              value={newName}
              maxLength={64}
              onChange={(e) => setNewName(e.target.value)}
            />
            <div className="cmt-newchat-actions">
              <button className="btn btn-primary btn-sm" type="submit" disabled={!newName.trim() || starting}>
                {starting ? 'Opening…' : 'Start chat'}
              </button>
              <button className="btn btn-ghost btn-sm" type="button" onClick={() => { setNewOpen(false); setNewName(''); }}>
                Cancel
              </button>
            </div>
          </form>
        )}

        {listState === 'loading' ? (
          <p className="cmt-chat-note">Loading chats…</p>
        ) : listState === 'error' ? (
          <div className="cmt-chat-note">
            <p>Your chats did not load.</p>
            <button className="btn btn-ghost btn-sm" type="button" onClick={loadList}>Try again</button>
          </div>
        ) : convs.length === 0 ? (
          <p className="cmt-chat-note">
            No chats yet. Start one from any post with <b>Message</b>, or by username.
          </p>
        ) : (
          <ul className="cmt-convs">
            {convs.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  className={'cmt-conv' + (c.id === activeId ? ' on' : '')}
                  onClick={() => openConversation(c.id)}
                >
                  <AccountPicture
                    avatarUrl={c.avatarUrl}
                    name={c.name}
                    size={38}
                    className={c.deleted ? 'cmt-ghost' : ''}
                  />
                  <span className="cmt-conv-body">
                    <span className="cmt-conv-top">
                      <b className="cmt-conv-name">{c.name}</b>
                      <time dateTime={c.lastMessage?.ts}>{c.lastMessage ? timeAgo(c.lastMessage.ts) : ''}</time>
                    </span>
                    <span className="cmt-conv-bottom">
                      <span className="cmt-conv-last">
                        {c.lastMessage ? (c.lastMessage.mine ? 'You: ' : '') + c.lastMessage.text : 'No messages yet'}
                      </span>
                      {c.unread > 0 && <span className="cmt-unread">{c.unread}</span>}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      <section className="cmt-thread" aria-label="Open chat">
        {!active ? (
          <div className="cmt-thread-empty">
            <p><b>Pick a chat to read it.</b></p>
            <p>Only the two of you can see what is written here.</p>
          </div>
        ) : (
          <>
            <header className="cmt-thread-head">
              <button
                type="button"
                className="cmt-back"
                aria-label="Back to chats"
                onClick={() => openConversation(null)}
              >
                <ArrowLeft size={16} aria-hidden="true" />
              </button>
              <AccountPicture
                avatarUrl={active.avatarUrl}
                name={active.name}
                size={32}
                className={active.deleted ? 'cmt-ghost' : ''}
              />
              <div className="cmt-thread-who">
                <b>{active.name}</b>
                {active.username && <span className="cmt-thread-handle">@{active.username}</span>}
                {active.deleted && <span className="cmt-thread-gone">This account was deleted</span>}
              </div>
            </header>

            <div className="cmt-msgs">
              {threadState === 'loading' ? (
                <p className="cmt-chat-note">Loading the chat…</p>
              ) : messages.length === 0 ? (
                <p className="cmt-chat-note">No messages yet. Say hello.</p>
              ) : (
                messages.map((m) => (
                  <div key={m.id} className={'cmt-msg ' + (m.from === 'me' ? 'mine' : 'theirs')}>
                    <span className="cmt-bubble">{m.text}</span>
                    <time dateTime={m.ts} title={new Date(m.ts).toLocaleString()}>{timeAgo(m.ts)}</time>
                  </div>
                ))
              )}
              <div ref={endRef} />
            </div>

            <form className="cmt-chat-composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
              <input
                className="input cmt-chat-input"
                placeholder="Write a message"
                aria-label="Write a message"
                value={draft}
                maxLength={1000}
                onChange={(e) => setDraft(e.target.value)}
              />
              <button className="btn btn-primary btn-sm" type="submit" disabled={!draft.trim() || sending}>
                <Send size={14} /> {sending ? 'Sending…' : 'Send'}
              </button>
            </form>
          </>
        )}
      </section>
    </div>
  );
}
