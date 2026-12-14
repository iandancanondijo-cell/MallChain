/**
 * Typed wrappers around /api/messaging — the DM surface behind Community.
 *
 * Response shapes mirror backend/src/routes/messaging.js. Note the list route
 * answers a bare array, not `{ conversations }`.
 */
import { api, type ApiResult } from './api';

export interface MessageAttachment {
  url: string;
  name: string;
  size: number;
}

export interface ConversationSummary {
  id: string;
  userId: string | null;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  deleted: boolean;
  unread: number;
  lastMessage: { text: string; attachment: boolean; ts: string; mine: boolean } | null;
}

export interface ConversationMessage {
  id: string;
  from: 'me' | 'them';
  text: string;
  attachment: MessageAttachment | null;
  ts: string;
  deleted?: boolean;
  /** For own rows: the other side has opened the thread since this was sent. */
  seen?: boolean;
}

/** Server push shape for `message:new` — senderId is resolved client-side. */
export interface IncomingMessage {
  id: string;
  conversationId: string;
  senderId: string;
  text: string;
  attachment: MessageAttachment | null;
  ts: string;
}

/** Server push shape for `message:read` — the counterpart opened the thread. */
export interface MessageRead {
  conversationId: string;
  readerId: string;
  count: number;
  ts: string;
}

/** Server push shape for `message:deleted` — the row stays, its text does not. */
export interface DeletedMessage {
  id: string;
  conversationId: string;
  text: string;
  ts: string;
}

/** Server push shape for `message:hidden` — the row is gone for this reader. */
export interface HiddenMessage {
  id: string;
  conversationId: string;
  userId: string;
}

export const messagingApi = {
  conversations(): Promise<ApiResult<ConversationSummary[]>> {
    return api.get('/api/messaging/conversations');
  },

  thread(conversationId: string): Promise<ApiResult<{ id: string; messages: ConversationMessage[] }>> {
    return api.get(`/api/messaging/conversations/${encodeURIComponent(conversationId)}`);
  },

  send(
    conversationId: string,
    text: string,
    attachment?: MessageAttachment,
  ): Promise<ApiResult<{ success: boolean; message: ConversationMessage }>> {
    return api.post(`/api/messaging/conversations/${encodeURIComponent(conversationId)}/messages`, {
      text,
      ...(attachment ? { attachment } : {}),
    });
  },

  /** Upload one image to /uploads/messages and get its URL back. */
  async uploadImage(file: File): Promise<{ ok: true; attachment: MessageAttachment } | { ok: false; error: string }> {
    const form = new FormData();
    form.append('file', file);
    const result = await api.upload<MessageAttachment>('/api/upload/message', form);
    if (!result.ok) return { ok: false, error: result.error || 'Upload failed' };
    if (!result.data?.url) return { ok: false, error: 'Upload returned no URL' };
    return { ok: true, attachment: result.data };
  },

  deleteMessage(
    conversationId: string,
    messageId: string,
    scope: 'me' | 'all',
  ): Promise<ApiResult<{ success: boolean; scope: string; message?: { id: string; text?: string; deleted?: boolean; hidden?: boolean } }>> {
    return api.del(`/api/messaging/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`, { scope });
  },

  start(input: { recipientId?: string; recipientUsername?: string; recipientEmail?: string }): Promise<ApiResult<{ success: boolean; conversation: ConversationSummary }>> {
    return api.post('/api/messaging/conversations', input);
  },

  markRead(conversationId: string): Promise<ApiResult<{ success?: boolean }>> {
    return api.put(`/api/messaging/conversations/${encodeURIComponent(conversationId)}/read`);
  },
};
