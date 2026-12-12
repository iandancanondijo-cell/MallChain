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
  return user.username || user.name || 'Member';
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
        const lastMessage = await Message.findOne({ conversationId: c._id }).sort({ createdAt: -1 }).lean();
        const unread = await Message.countDocuments({
          conversationId: c._id,
          senderId: { $ne: req.user._id },
          readBy: { $ne: req.user._id },
        });
        return {
          id: c._id,
          userId: other ? String(other._id) : null,
          name: displayName(other),
          username: other?.erasedAt ? null : other?.username || null,
          avatarUrl: other?.erasedAt ? null : other?.avatarUrl || null,
          deleted: Boolean(other?.erasedAt),
          unread,
          lastMessage: lastMessage ? { text: lastMessage.text, ts: lastMessage.createdAt, mine: String(lastMessage.senderId) === String(req.user._id) } : null,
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
    const messages = await Message.find({ conversationId: req.conversation._id })
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();

    res.json({
      id: req.conversation._id,
      messages: messages.map((m) => ({
        id: m._id,
        from: String(m.senderId) === String(req.user._id) ? 'me' : 'them',
        text: m.text,
        ts: m.createdAt,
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
    const { text } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Message text required' });
    }

    const message = await Message.create({
      conversationId: req.conversation._id,
      senderId: req.user._id,
      text: text.trim(),
      readBy: [req.user._id],
    });

    req.conversation.lastMessageAt = new Date();
    await req.conversation.save();

    // Note: no "from" field here — the socket room broadcasts to every
    // subscriber including the sender's own open tab, so "them" would be
    // wrong for the sender. Clients derive from/me by comparing senderId.
    const payload = { id: message._id, conversationId: req.conversation._id, senderId: req.user._id, text: message.text, ts: message.createdAt };
    if (global.io) {
      global.io.to(`conversation:${req.conversation._id}`).emit('message:new', payload);
    }

    res.json({ success: true, message: { id: message._id, from: 'me', text: message.text, ts: message.createdAt } });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('messaging', 'error sending message', error);
    res.status(500).json({ error: 'Failed to send message' });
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
    await Message.updateMany(
      { conversationId: req.conversation._id, senderId: { $ne: req.user._id }, readBy: { $ne: req.user._id } },
      { $push: { readBy: req.user._id } }
    );
    res.json({ success: true, message: 'Marked as read' });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('messaging', 'error marking as read', error);
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

module.exports = router;
