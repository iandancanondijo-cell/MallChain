/**
 * p2p chat API — wraps backend/src/routes/messaging.js.
 *
 * This is the private counterpart to communityApi: a conversation has exactly
 * two participants and the server refuses every read, write and socket
 * subscription from anyone else. Wire names come from the routes — `mine` and
 * `from` are answered per requester there (the thread read), while the socket
 * `message:new` payload carries `senderId` and the client decides me/them.
 */
import { api, type ApiResult } from './api';

export interface ChatConversation {
  id: string;
  /** The other participant — null only if their row is somehow gone. */
  userId: string | null;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  /** The other participant deleted their account; the thread stays readable. */
  deleted: boolean;
  unread: number;
  /** Absent on a freshly started chat — the list read is what fills it in. */
  lastMessage?: { text: string; ts: string; mine: boolean } | null;
}

export interface ChatMessage {
  id: string;
  from: 'me' | 'them';
  text: string;
  ts: string;
}

class ChatApi {
  /** The signed-in account's conversations, most recently active first. */
  list(): Promise<ApiResult<ChatConversation[]>> {
    return api.get('/api/messaging/conversations');
  }

  thread(id: string): Promise<ApiResult<{ id: string; messages: ChatMessage[] }>> {
    return api.get(`/api/messaging/conversations/${encodeURIComponent(id)}`);
  }

  send(id: string, text: string): Promise<ApiResult<{ success: boolean; message: ChatMessage }>> {
    return api.post(`/api/messaging/conversations/${encodeURIComponent(id)}/messages`, { text });
  }

  markRead(id: string): Promise<ApiResult<{ success: boolean }>> {
    return api.put(`/api/messaging/conversations/${encodeURIComponent(id)}/read`, {});
  }

  /**
   * Start (or return) the conversation with one person. `recipientId` is what
   * a Community post already carries; the username path serves the "new chat"
   * form. Both resolve to the same conversation — never two threads with one
   * person.
   */
  start(recipient: { recipientId?: string; recipientUsername?: string }): Promise<ApiResult<{ success: boolean; conversation: ChatConversation }>> {
    return api.post('/api/messaging/conversations', recipient);
  }
}

export const chatApi = new ChatApi();
