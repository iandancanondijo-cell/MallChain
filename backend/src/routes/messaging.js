/**
 * Messaging/Chat routes — real Conversation/Message persistence + Socket.IO
 * room-based delivery (see index.js's `subscribe:conversation` handler).
 */
const express = require('express');
const router = express.Router();
const logger = require('../utils/logger')
const auth = require('../middleware/auth');
const User = require('../models/user');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const { blindIndex } = require('../utils/fieldEncryption');
const { respondDriverError } = require('../utils/respondFailure');
const { isBlockedPair } = require('../services/communityBlocks');

/** The other party's id in a two-person conversation, from one side. */
function otherParticipant(conversation, userId) {
  return (conversation.participants || []).find((p) => String(p._id || p) !== String(userId));
}

async function requireParticipant(req, res, next) {
  try {
    const conversation = await Conversation.findById(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
    if (!conversation.participants.some((p) => String(p) === String(req.user._id))) {
      return res.status(403).json({ error: 'Not a participant in this conversation' });
    }
    req.conversation = conversation;
    next();
  } catch (error) {
    if (respondDriverError(res, error)) return;
    res.status(500).json({ error: 'Failed to load conversation' });
  }
}

/**
 * The one name a reader sees for the other side of a conversation.
 *
 * An erased account answers "Deleted account" from its anonymized row
 * (`erasedAt`), matching the Community stream — the thread survives, the
 * person on the other end does not. Email is encrypted at rest and is not a
 * display name, so it is not consulted here.
 */
function displayName(user) {
  if (!user) return 'Member';
  if (user.erasedAt) return 'Deleted account';
  return String(user.username || '').trim() || 'Member';
}

/**
 * GET /api/messaging/conversations - List user's conversations
 */
router.get('/conversations', auth, async (req, res) => {
  try {
    // Each conversation below fires two more queries (last message + unread
    // count) inside Promise.all — unbounded here means unbounded query
    // fan-out too, not just an unbounded response payload.
    const conversations = await Conversation.find({ participants: req.user._id })
      .sort({ lastMessageAt: -1 })
      .limit(50)
      .populate('participants', 'username name avatarUrl erasedAt')
      .lean();

    const result = await Promise.all(
      conversations.map(async (c) => {
        const other = c.participants.find((p) => String(p._id) !== String(req.user._id));
        const lastMessage = await Message.findOne({
          conversationId: c._id,
          hiddenFor: { $ne: req.user._id },
        }).sort({ createdAt: -1 }).lean();
        const unread = await Message.countDocuments({
          conversationId: c._id,
          senderId: { $ne: req.user._id },
          readBy: { $ne: req.user._id },
          hiddenFor: { $ne: req.user._id },
        });
        return {
          id: c._id,
          userId: other ? String(other._id) : null,
          name: displayName(other),
          username: other?.erasedAt ? null : other?.username || null,
          avatarUrl: other?.erasedAt ? null : other?.avatarUrl || null,
          deleted: Boolean(other?.erasedAt),
          unread,
          lastMessage: lastMessage ? {
            text: lastMessage.text,
            attachment: Boolean(lastMessage.attachment?.url),
            ts: lastMessage.createdAt,
            mine: String(lastMessage.senderId) === String(req.user._id),
          } : null,
        };
      })
    );

    res.json(result);
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('messaging', 'error fetching conversations', error);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
});

/**
 * GET /api/messaging/conversations/:id - Get conversation messages
 */
router.get('/conversations/:id', auth, requireParticipant, async (req, res) => {
  try {
    const messages = await Message.find({
      conversationId: req.conversation._id,
      hiddenFor: { $ne: req.user._id },
    })
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();

    res.json({
      id: req.conversation._id,
      messages: messages.map((m) => ({
        id: m._id,
        from: String(m.senderId) === String(req.user._id) ? 'me' : 'them',
        text: m.text,
        attachment: !m.deletedAt && m.attachment?.url ? {
          url: m.attachment.url,
          name: m.attachment.name || '',
          size: Number(m.attachment.size) || 0,
        } : null,
        ts: m.createdAt,
        deleted: Boolean(m.deletedAt),
        // Read by anyone other than the sender — for own rows that is the
        // recipient, so the sender's bubble can show Seen.
        seen: (m.readBy || []).some((id) => String(id) !== String(m.senderId)),
      })),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('messaging', 'error fetching conversation', error);
    res.status(500).json({ error: 'Failed to fetch conversation' });
  }
});

/**
 * POST /api/messaging/conversations/:id/messages - Send message
 */
router.post('/conversations/:id/messages', auth, requireParticipant, async (req, res) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';

    // An image may stand alone; only an empty message with no attachment is
    // rejected. The URL prefix is the one routes/upload.js writes, so a DM can
    // never point at another user's avatar, a KYC document, or an off-site URL.
    let attachment = null;
    const raw = req.body?.attachment;
    if (raw) {
      const url = typeof raw === 'string' ? raw : raw.url;
      if (!/^\/uploads\/messages\/[A-Za-z0-9._-]+$/.test(String(url || ''))) {
        return res.status(400).json({ error: 'Attachment must be an uploaded message image' });
      }
      attachment = {
        url: String(url),
        name: String((typeof raw === 'object' && raw.name) || '').slice(0, 120),
        size: Number((typeof raw === 'object' && raw.size) || 0) || 0,
      };
    }

    if (!text && !attachment) {
      return res.status(400).json({ error: 'Message text required' });
    }

    // A block is mutual for messaging: whichever side raised it, neither party
    // delivers to the other. The existing thread stays readable but closed.
    const otherId = otherParticipant(req.conversation, req.user._id);
    if (otherId && await isBlockedPair(req.user._id, otherId._id || otherId)) {
      return res.status(403).json({ error: 'Messaging is unavailable between these accounts' });
    }

    const message = await Message.create({
      conversationId: req.conversation._id,
      senderId: req.user._id,
      text,
      attachment,
      readBy: [req.user._id],
    });

    req.conversation.lastMessageAt = new Date();
    await req.conversation.save();

    // Note: no "from" field here — the socket room broadcasts to every
    // subscriber including the sender's own open tab, so "them" would be
    // wrong for the sender. Clients derive from/me by comparing senderId.
    const payload = {
      id: message._id,
      conversationId: req.conversation._id,
      senderId: req.user._id,
      text: message.text,
      attachment: attachment && { url: attachment.url, name: attachment.name, size: attachment.size },
      ts: message.createdAt,
    };
    if (global.io) {
      global.io.to(`conversation:${req.conversation._id}`).emit('message:new', payload);
    }

    res.json({ success: true, message: { id: message._id, from: 'me', text: message.text, attachment: payload.attachment, ts: message.createdAt } });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('messaging', 'error sending message', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

/**
 * DELETE /api/messaging/conversations/:id/messages/:messageId — delete a
 * message for yourself (`scope: 'me'`) or for everyone (`scope: 'all'`).
 *
 * "For me" hides the row only from the caller: it is added to `hiddenFor`,
 * filtered out of every read, and pushed to the caller's own tabs as
 * `message:hidden`. Any participant may do this to any message, their own or
 * the other side's.
 *
 * "For everyone" is the sender's alone: the row survives in place so both ends
 * keep their order, and its body is replaced with a placeholder that names who
 * deleted it. Open tabs update through `message:deleted`. Repeating either call
 * is a no-op success.
 */
router.delete('/conversations/:id/messages/:messageId', auth, requireParticipant, async (req, res) => {
  try {
    const { messageId } = req.params;
    if (!/^[0-9a-fA-F]{24}$/.test(String(messageId))) {
      return res.status(400).json({ error: 'Invalid message id' });
    }
    const scope = req.body?.scope === 'me' ? 'me' : 'all';
    const message = await Message.findOne({ _id: messageId, conversationId: req.conversation._id });
    if (!message) return res.status(404).json({ error: 'Message not found' });
    const mine = String(message.senderId) === String(req.user._id);

    if (scope === 'me') {
      await Message.updateOne({ _id: message._id }, { $addToSet: { hiddenFor: req.user._id } });
      if (global.io) {
        global.io.to(`user:${req.user._id}`).emit('message:hidden', {
          id: message._id,
          conversationId: req.conversation._id,
          userId: String(req.user._id),
        });
      }
      return res.json({ success: true, scope: 'me', message: { id: message._id, hidden: true } });
    }

    if (!mine) {
      return res.status(403).json({ error: 'You can only delete your own messages for everyone' });
    }

    if (!message.deletedAt) {
      const deleter = String(req.user.username || '').trim() || 'user';
      message.text = `[deleted by ${deleter}]`;
      message.attachment = null;
      message.deletedAt = new Date();
      await message.save();
      if (global.io) {
        global.io.to(`conversation:${req.conversation._id}`).emit('message:deleted', {
          id: message._id,
          conversationId: req.conversation._id,
          text: message.text,
          attachment: null,
          ts: message.createdAt,
        });
      }
    }

    res.json({ success: true, scope: 'all', message: { id: message._id, text: message.text, deleted: true } });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('messaging', 'error deleting message', error);
    res.status(500).json({ error: 'Failed to delete message' });
  }
});

/**
 * POST /api/messaging/conversations - Start (or return existing) conversation
 *
 * The recipient is named three ways because each caller knows a different
 * thing: a chat picked from the Community stream knows the author's id, the
 * "new chat" form takes a username, and older callers send an email. All three
 * resolve to the same User row — never to two different conversations with the
 * same person.
 */
router.post('/conversations', auth, async (req, res) => {
  try {
    const { recipientId, recipientUsername, recipientEmail } = req.body || {};
    if (!recipientId && !recipientUsername && !recipientEmail) {
      return res.status(400).json({ error: 'recipientId, recipientUsername or recipientEmail required' });
    }

    let recipient = null;
    if (recipientId) {
      if (!/^[0-9a-fA-F]{24}$/.test(String(recipientId))) {
        return res.status(400).json({ error: 'Invalid recipient id' });
      }
      recipient = await User.findById(String(recipientId));
    } else if (recipientUsername) {
      recipient = await User.findOne({ username: String(recipientUsername).trim() });
    } else {
      const normalizedEmail = String(recipientEmail).toLowerCase().trim();
      recipient = await User.findOne({ email_blind: blindIndex(normalizedEmail) });
    }
    if (!recipient) {
      return res.status(404).json({ error: 'No user found with that name' });
    }
    if (String(recipient._id) === String(req.user._id)) {
      return res.status(400).json({ error: 'Cannot start a conversation with yourself' });
    }
    if (await isBlockedPair(req.user._id, recipient._id)) {
      return res.status(403).json({ error: 'Messaging is unavailable between these accounts' });
    }

    let conversation = await Conversation.findOne({
      participants: { $all: [req.user._id, recipient._id], $size: 2 },
    });
    if (!conversation) {
      conversation = await Conversation.create({ participants: [req.user._id, recipient._id] });
    }

    res.json({
      success: true,
      conversation: {
        id: conversation._id,
        userId: String(recipient._id),
        name: displayName(recipient),
        username: recipient.erasedAt ? null : recipient.username || null,
        avatarUrl: recipient.erasedAt ? null : recipient.avatarUrl || null,
        deleted: Boolean(recipient.erasedAt),
        unread: 0,
      },
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('messaging', 'error creating conversation', error);
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

/**
 * PUT /api/messaging/conversations/:id/read - Mark conversation as read
 */
router.put('/conversations/:id/read', auth, requireParticipant, async (req, res) => {
  try {
    const result = await Message.updateMany(
      { conversationId: req.conversation._id, senderId: { $ne: req.user._id }, readBy: { $ne: req.user._id } },
      { $push: { readBy: req.user._id } }
    );
    // Only a reader who actually consumed new rows moves the Seen tick; the
    // sender's open tab listens in the same room and marks its own bubbles.
    if (result?.modifiedCount > 0 && global.io) {
      global.io.to(`conversation:${req.conversation._id}`).emit('message:read', {
        conversationId: String(req.conversation._id),
        readerId: String(req.user._id),
        count: result.modifiedCount,
        ts: new Date(),
      });
    }
    res.json({ success: true, message: 'Marked as read' });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('messaging', 'error marking as read', error);
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

module.exports = router;
