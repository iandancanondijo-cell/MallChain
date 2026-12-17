/**
 * #/community/messages — direct messages. Two-pane on desktop (threads left,
 * conversation right), one pane on phones with a back button.
 *
 * Live pushes: `subscribe:conversation` joins `conversation:<id>` and the
 * server broadcasts `message:new` to it (see routes/messaging.js).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, Loader2, Plus, Send, MessageSquare, Trash2, ImagePlus, X,
} from 'lucide-react';
import { Modal, toast } from '../../components/ui';
import {
  messagingApi, type ConversationMessage, type ConversationSummary,
  type DeletedMessage, type HiddenMessage, type IncomingMessage, type MessageAttachment,
  type MessageRead,
} from '../../services/messagingApi';
import { socketManager } from '../../services/socket';
import { resolveAssetUrl } from '../../services/assets';
import { store } from '../../store/store';
import {
  Avatar, CommunityHeader, CommunityLayout, EmptyStream, StreamLoading, timeAgo,
} from './CommunityCommon';

export default function CommunityMessages({
  navigate, initialConversationId,
}: { navigate: (p: string) => void; initialConversationId?: string }) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [activeId, setActiveId] = useState<string | null>(initialConversationId || null);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [attachment, setAttachment] = useState<MessageAttachment | null>(null);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [sending, setSending] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatName, setNewChatName] = useState('');
  const [starting, setStarting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<ConversationMessage | null>(null);
  const [deleting, setDeleting] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadList = useCallback(async () => {
    const result = await messagingApi.conversations();
    setListLoading(false);
    if (!result.ok) {
      toast(result.error || 'Could not load your messages', false);
      return;
    }
    setConversations(result.data || []);
  }, []);

  useEffect(() => { void loadList(); }, [loadList]);

  const openConversation = useCallback(async (id: string) => {
    setActiveId(id);
    setThreadLoading(true);
    setMessages([]);
    setAttachment(null);
    const result = await messagingApi.thread(id);
    setThreadLoading(false);
    if (!result.ok) {
      toast(result.error || 'Could not open this conversation', false);
      return;
    }
    setMessages(result.data?.messages || []);
    setConversations((current) => current.map((row) => (row.id === id ? { ...row, unread: 0 } : row)));
    void messagingApi.markRead(id);
  }, []);

  useEffect(() => {
    if (initialConversationId) void openConversation(initialConversationId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialConversationId]);

  // Join the active thread's room so pushes arrive while it is open.
  useEffect(() => {
    if (!activeId) return;
    socketManager.subscribeConversation(activeId);
    return () => socketManager.unsubscribeConversation(activeId);
  }, [activeId]);

  /** Apply a delete-for-everyone locally — thread bubble plus the list preview if latest. */
  const applyDeleted = useCallback((id: string, text: string, ts: string) => {
    setMessages((current) => current.map((row) => (row.id === id
      ? { ...row, text, deleted: true, attachment: null }
      : row)));
    setConversations((current) => current.map((row) => {
      if (row.id !== activeId || !row.lastMessage) return row;
      if (new Date(row.lastMessage.ts).getTime() !== new Date(ts).getTime()) return row;
      return { ...row, lastMessage: { ...row.lastMessage, text } };
    }));
  }, [activeId]);

  const confirmDeleteMessage = async (scope: 'me' | 'all') => {
    if (!confirmDelete || !activeId || deleting) return;
    const target = confirmDelete;
    setDeleting(true);
    const result = await messagingApi.deleteMessage(activeId, target.id, scope);
    setDeleting(false);
    if (!result.ok) {
      toast(result.error || 'Could not delete the message', false);
      return;
    }
    setConfirmDelete(null);
    if (scope === 'me') {
      setMessages((current) => current.filter((row) => row.id !== target.id));
      void loadList();
      return;
    }
    // The server writes the placeholder naming the deleter; take it from the
    // response so the bubble updates even if the socket push is delayed.
    applyDeleted(target.id, result.data?.message?.text || '[message deleted]', target.ts);
  };

  // One listener for the page; it reads the active id from state at call time.
  useEffect(() => {
    const off = socketManager.on<IncomingMessage>('message:new', (payload) => {
      if (!payload?.conversationId) return;
      setConversations((current) => {
        const known = current.find((row) => row.id === payload.conversationId);
        if (!known) {
          void loadList();
          return current;
        }
        const isActive = payload.conversationId === activeId;
        return current
          .map((row) => (row.id === payload.conversationId
            ? {
              ...row,
              unread: isActive ? 0 : row.unread + 1,
              lastMessage: { text: payload.text, attachment: Boolean(payload.attachment), ts: payload.ts, mine: false },
            }
            : row))
          .sort((a, b) => {
            const at = a.lastMessage ? new Date(a.lastMessage.ts).getTime() : 0;
            const bt = b.lastMessage ? new Date(b.lastMessage.ts).getTime() : 0;
            return bt - at;
          });
      });
      if (payload.conversationId === activeId) {
        setMessages((current) => (current.some((row) => row.id === payload.id)
          ? current
          : [...current, {
            id: payload.id, from: 'them', text: payload.text,
            attachment: payload.attachment || null, ts: payload.ts,
          }]));
        void messagingApi.markRead(payload.conversationId);
      }
    });
    const offDeleted = socketManager.on<DeletedMessage>('message:deleted', (payload) => {
      if (!payload?.conversationId || payload.conversationId !== activeId) return;
      applyDeleted(payload.id, payload.text, payload.ts);
    });
    // Pushed to this user's own room when they delete a message for themselves
    // (possibly from another tab). The row leaves the thread and the preview
    // is re-read because the server may now surface an earlier message.
    const offHidden = socketManager.on<HiddenMessage>('message:hidden', (payload) => {
      if (!payload?.id) return;
      if (payload.conversationId === activeId) {
        setMessages((current) => current.filter((row) => row.id !== payload.id));
      }
      setConversations((current) => current.map((row) => (row.id === payload.conversationId
        ? { ...row, unread: 0 }
        : row)));
      void loadList();
    });
    // The counterpart opened the thread: every own bubble already delivered
    // turns to Seen. Our own read-marking is ignored — it says nothing about
    // whether they have seen ours.
    const offRead = socketManager.on<MessageRead>('message:read', (payload) => {
      if (!payload?.conversationId || payload.conversationId !== activeId) return;
      if (payload.readerId === store.state.user.id) return;
      setMessages((current) => current.map((row) => (row.from === 'me' && !row.deleted
        ? { ...row, seen: true }
        : row)));
    });
    return () => { off(); offDeleted(); offHidden(); offRead(); };
  }, [activeId, loadList, applyDeleted]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages]);

  const addAttachment = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setUploadingAttachment(true);
    const uploaded = await messagingApi.uploadImage(file);
    setUploadingAttachment(false);
    if (fileRef.current) fileRef.current.value = '';
    if (!uploaded.ok) {
      toast(uploaded.error, false);
      return;
    }
    setAttachment(uploaded.attachment);
  };

  const send = async () => {
    const text = draft.trim();
    if ((!text && !attachment) || !activeId || sending || uploadingAttachment) return;
    setSending(true);
    const result = await messagingApi.send(activeId, text, attachment || undefined);
    setSending(false);
    if (!result.ok) {
      toast(result.error || 'Could not send the message', false);
      return;
    }
    setDraft('');
    setAttachment(null);
    const message = result.data?.message;
    if (message) {
      // The server pushes `message:new` to the sender's own room too, and that
      // echo can land before this response — if the row already exists it was
      // added as "them", so overwrite it with the authoritative "me" copy.
      setMessages((current) => (current.some((row) => row.id === message.id)
        ? current.map((row) => (row.id === message.id ? { ...row, ...message } : row))
        : [...current, message]));
      setConversations((current) => current.map((row) => (row.id === activeId
        ? { ...row, lastMessage: { text: message.text, attachment: Boolean(message.attachment), ts: message.ts, mine: true } }
        : row)));
    }
  };

  const startChat = async () => {
    const username = newChatName.trim().replace(/^@/, '');
    if (!username) return;
    setStarting(true);
    const result = await messagingApi.start({ recipientUsername: username });
    setStarting(false);
    if (!result.ok || !result.data?.conversation) {
      toast(result.error || 'No user found with that name', false);
      return;
    }
    const conversation = result.data.conversation;
    setNewChatOpen(false);
    setNewChatName('');
    setConversations((current) => (current.some((row) => row.id === conversation.id)
      ? current
      : [conversation, ...current]));
    void openConversation(conversation.id);
  };

  const active = conversations.find((row) => row.id === activeId) || null;

  return (
    <CommunityLayout navigate={navigate} className="cm-dm-page">
      <CommunityHeader
        title="Messages"
        subtitle={active ? active.name : 'Private conversations'}
        onBack={activeId ? () => setActiveId(null) : () => navigate('/community')}
      >
        <button type="button" className="cm-pill cm-pill--ghost" onClick={() => setNewChatOpen(true)}>
          <Plus size={14} aria-hidden="true" /> New message
        </button>
      </CommunityHeader>

      <div className={'cm-dm' + (activeId ? ' cm-dm--open' : '')}>
        <section className="cm-dm-list" aria-label="Conversations">
          {listLoading ? (
            <StreamLoading />
          ) : conversations.length === 0 ? (
            <EmptyStream
              icon="✉️"
              title="No messages yet"
              message="Open someone's profile and tap the message icon, or start a chat by username."
            />
          ) : conversations.map((conversation) => (
            <button
              key={conversation.id}
              type="button"
              className={'cm-dm-item' + (conversation.id === activeId ? ' active' : '')}
              onClick={() => void openConversation(conversation.id)}
            >
              <Avatar name={conversation.name} avatarUrl={conversation.avatarUrl} id={conversation.userId || conversation.id} size={46} />
              <span className="cm-dm-item-body">
                <span className="cm-dm-item-head">
                  <strong>{conversation.name}</strong>
                  {conversation.lastMessage && <time>{timeAgo(conversation.lastMessage.ts)}</time>}
                </span>
                {conversation.username && conversation.username !== conversation.name && <small>@{conversation.username}</small>}
                <span className="cm-dm-preview">
                  {conversation.lastMessage
                    ? `${conversation.lastMessage.mine ? 'You: ' : ''}${conversation.lastMessage.text
                      || (conversation.lastMessage.attachment ? 'Photo' : '')}`
                    : 'No messages yet'}
                </span>
              </span>
              {conversation.unread > 0 && <span className="cm-dm-unread">{conversation.unread}</span>}
            </button>
          ))}
        </section>

        <section className="cm-dm-thread" aria-label="Conversation">
          {!activeId ? (
            <div className="cm-dm-placeholder">
              <MessageSquare size={30} aria-hidden="true" />
              <h3>Select a conversation</h3>
              <p>Pick a chat on the left, or start a new one.</p>
            </div>
          ) : threadLoading ? (
            <StreamLoading />
          ) : (
            <>
              <div className="cm-dm-messages" role="log" aria-live="polite">
                {messages.length === 0 ? (
                  <p className="cm-dm-empty-line">
                    This is the beginning of your conversation{active ? ` with ${active.name}` : ''}.
                  </p>
                ) : messages.map((message) => (
                  <div
                    key={message.id}
                    className={'cm-bubble-row' + (message.from === 'me' ? ' cm-bubble-row--me' : '')}
                  >
                    {!message.deleted && (
                      <button
                        type="button"
                        className="cm-bubble-del"
                        aria-label="Delete message"
                        title="Delete message"
                        onClick={() => setConfirmDelete(message)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    )}
                    <div className={'cm-bubble' + (message.from === 'me' ? ' cm-bubble--me' : '') + (message.deleted ? ' cm-bubble--deleted' : '')}>
                      {!message.deleted && message.attachment?.url && resolveAssetUrl(message.attachment.url) && (
                        <img
                          className="cm-bubble-img"
                          src={resolveAssetUrl(message.attachment.url)!.url}
                          alt={message.attachment.name || 'Attached image'}
                          loading="lazy"
                        />
                      )}
                      {message.text && <p>{message.text}</p>}
                      <span className="cm-bubble-meta">
                        <time dateTime={message.ts}>{timeAgo(message.ts)}</time>
                        {message.from === 'me' && !message.deleted && (
                          <span className={'cm-bubble-seen' + (message.seen ? ' seen' : '')}>
                            {message.seen ? 'Seen' : 'Sent'}
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                ))}
                <div ref={endRef} />
              </div>
              <div className="cm-dm-compose-wrap">
                {attachment && resolveAssetUrl(attachment.url) && (
                  <div className="cm-attach-preview">
                    <img src={resolveAssetUrl(attachment.url)!.url} alt="" />
                    <span>{attachment.name || 'Image'}</span>
                    <button
                      type="button"
                      aria-label="Remove attachment"
                      onClick={() => setAttachment(null)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                )}
                <form
                  className="cm-dm-compose"
                  onSubmit={(e) => { e.preventDefault(); void send(); }}
                >
                  <input
                    ref={fileRef}
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={(e) => void addAttachment(e.target.files)}
                  />
                  <button
                    type="button"
                    className="cm-dm-attach"
                    aria-label="Attach an image"
                    title="Attach an image"
                    onClick={() => fileRef.current?.click()}
                    disabled={sending || uploadingAttachment}
                  >
                    {uploadingAttachment
                      ? <Loader2 size={18} className="cm-spin" aria-hidden="true" />
                      : <ImagePlus size={18} aria-hidden="true" />}
                  </button>
                  <input
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder={attachment ? 'Add a caption (optional)' : 'Start a new message'}
                    aria-label="Message"
                    maxLength={2000}
                  />
                  <button
                    type="submit"
                    className="cm-pill cm-pill--primary"
                    disabled={(!draft.trim() && !attachment) || sending || uploadingAttachment}
                  >
                    {sending ? <Loader2 size={15} className="cm-spin" aria-hidden="true" /> : <Send size={15} aria-hidden="true" />}
                    Send
                  </button>
                </form>
              </div>
            </>
          )}
          {activeId && (
            <button type="button" className="cm-dm-back" onClick={() => setActiveId(null)}>
              <ArrowLeft size={15} aria-hidden="true" /> All conversations
            </button>
          )}
        </section>
      </div>

      {newChatOpen && (
        <Modal title="New message" onClose={() => setNewChatOpen(false)}>
          <form
            className="cm-new-chat"
            onSubmit={(e) => { e.preventDefault(); void startChat(); }}
          >
            <label htmlFor="cm-new-chat-name">Username</label>
            <input
              id="cm-new-chat-name"
              value={newChatName}
              onChange={(e) => setNewChatName(e.target.value)}
              placeholder="@username"
              autoFocus
            />
            <div className="cm-new-chat-foot">
              <button type="button" className="cm-pill cm-pill--ghost" onClick={() => setNewChatOpen(false)}>Cancel</button>
              <button type="submit" className="cm-pill cm-pill--primary" disabled={!newChatName.trim() || starting}>
                {starting ? <Loader2 size={14} className="cm-spin" aria-hidden="true" /> : null}
                Open chat
              </button>
            </div>
          </form>
        </Modal>
      )}

      {confirmDelete && (
        <Modal title="Delete message" onClose={() => setConfirmDelete(null)}>
          <p className="cm-delete-copy">
            <strong>Delete for me</strong> hides this message from your view only — the other
            person still sees it. <strong>Delete for everyone</strong> replaces it with a note
            naming you, for both of you. Neither can be undone.
          </p>
          <div className="cm-new-chat-foot">
            <button type="button" className="cm-pill cm-pill--ghost" onClick={() => setConfirmDelete(null)}>Cancel</button>
            <button type="button" className="cm-pill cm-pill--ghost" onClick={() => void confirmDeleteMessage('me')} disabled={deleting}>
              {deleting ? <Loader2 size={14} className="cm-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
              Delete for me
            </button>
            {confirmDelete.from === 'me' && (
              <button type="button" className="cm-pill cm-pill--danger" onClick={() => void confirmDeleteMessage('all')} disabled={deleting}>
                <Trash2 size={14} aria-hidden="true" />
                Delete for everyone
              </button>
            )}
          </div>
        </Modal>
      )}
    </CommunityLayout>
  );
}
