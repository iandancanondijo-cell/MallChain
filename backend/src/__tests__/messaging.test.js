const request = require('supertest');
const express = require('express');

jest.mock('../models/user', () => ({ findOne: jest.fn(), findById: jest.fn() }));
jest.mock('../models/Conversation', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../models/Message', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn(),
  create: jest.fn(),
  updateMany: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../middleware/auth', () =>
  jest.fn((req, res, next) => {
    req.user = { _id: 'me1' };
    next();
  })
);

const User = require('../models/user');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const messagingRoutes = require('../routes/messaging');

// The recipient-id path validates a real Mongo id, so the fixture is one.
const THEM_ID = 'a1b2c3d4e5f60718293a4b5c';

describe('messaging routes', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/messaging', messagingRoutes);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    delete global.io;
  });

  test('POST /conversations creates a new conversation when none exists', async () => {
    User.findOne.mockResolvedValue({ _id: 'them1', email: 'them@x.com', username: 'them' });
    Conversation.findOne.mockResolvedValue(null);
    Conversation.create.mockResolvedValue({ _id: 'conv1' });

    const res = await request(app).post('/api/messaging/conversations').send({ recipientEmail: 'them@x.com' });

    expect(res.status).toBe(200);
    expect(Conversation.create).toHaveBeenCalledWith({ participants: ['me1', 'them1'] });
    expect(res.body.conversation).toMatchObject({ id: 'conv1', name: 'them' });
  });

  test('POST /conversations returns the existing conversation instead of duplicating it', async () => {
    User.findOne.mockResolvedValue({ _id: 'them1', email: 'them@x.com', username: 'them' });
    Conversation.findOne.mockResolvedValue({ _id: 'existing1' });

    const res = await request(app).post('/api/messaging/conversations').send({ recipientEmail: 'them@x.com' });

    expect(res.status).toBe(200);
    expect(Conversation.create).not.toHaveBeenCalled();
    expect(res.body.conversation.id).toBe('existing1');
  });

  test('POST /conversations 404s for an unknown recipient email', async () => {
    User.findOne.mockResolvedValue(null);

    const res = await request(app).post('/api/messaging/conversations').send({ recipientEmail: 'nobody@x.com' });

    expect(res.status).toBe(404);
  });

  test('POST /conversations accepts the author id a Community post carries', async () => {
    User.findById.mockResolvedValue({ _id: THEM_ID, username: 'them', avatarUrl: '/uploads/avatars/them.png' });
    Conversation.findOne.mockResolvedValue(null);
    Conversation.create.mockResolvedValue({ _id: 'conv1' });

    const res = await request(app).post('/api/messaging/conversations').send({ recipientId: THEM_ID });

    expect(res.status).toBe(200);
    expect(User.findById).toHaveBeenCalledWith(THEM_ID);
    expect(res.body.conversation).toMatchObject({ id: 'conv1', userId: THEM_ID, name: 'them', username: 'them', deleted: false });
  });

  test('POST /conversations with no recipient at all is a client error', async () => {
    const res = await request(app).post('/api/messaging/conversations').send({});
    expect(res.status).toBe(400);
  });

  test('an erased account is named Deleted account and its picture is never sent', async () => {
    User.findById.mockResolvedValue({
      _id: THEM_ID,
      username: 'gone',
      avatarUrl: '/uploads/avatars/gone.png',
      erasedAt: new Date(),
    });
    Conversation.findOne.mockResolvedValue(null);
    Conversation.create.mockResolvedValue({ _id: 'conv1' });

    const res = await request(app).post('/api/messaging/conversations').send({ recipientId: THEM_ID });

    expect(res.status).toBe(200);
    expect(res.body.conversation).toMatchObject({ name: 'Deleted account', username: null, avatarUrl: null, deleted: true });
  });

  test('POST /conversations/:id/messages rejects a sender who is not a participant', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['someoneElse', 'them1'] });

    const res = await request(app).post('/api/messaging/conversations/conv1/messages').send({ text: 'hi' });

    expect(res.status).toBe(403);
    expect(Message.create).not.toHaveBeenCalled();
  });

  test('POST /conversations/:id/messages persists the message and pushes it to the conversation room', async () => {
    const conversation = { _id: 'conv1', participants: ['me1', 'them1'], save: jest.fn().mockResolvedValue(undefined) };
    Conversation.findById.mockResolvedValue(conversation);
    Message.create.mockResolvedValue({ _id: 'msg1', text: 'hi', createdAt: new Date() });
    const emit = jest.fn();
    global.io = { to: jest.fn(() => ({ emit })) };

    const res = await request(app).post('/api/messaging/conversations/conv1/messages').send({ text: 'hi' });

    expect(res.status).toBe(200);
    expect(Message.create).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'conv1', senderId: 'me1', text: 'hi' }));
    expect(conversation.save).toHaveBeenCalled();
    expect(global.io.to).toHaveBeenCalledWith('conversation:conv1');
    expect(emit).toHaveBeenCalledWith('message:new', expect.objectContaining({ senderId: 'me1', text: 'hi' }));
    // the push payload must not hardcode from:'them' — see the comment in messaging.js
    expect(emit.mock.calls[0][1]).not.toHaveProperty('from');
  });

  test('POST /conversations/:id/messages rejects empty text', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });

    const res = await request(app).post('/api/messaging/conversations/conv1/messages').send({ text: '   ' });

    expect(res.status).toBe(400);
  });

  test('POST /conversations/:id/messages accepts an image with no text', async () => {
    const conversation = { _id: 'conv1', participants: ['me1', 'them1'], save: jest.fn().mockResolvedValue(undefined) };
    Conversation.findById.mockResolvedValue(conversation);
    Message.create.mockResolvedValue({ _id: 'msg2', text: '', createdAt: new Date() });
    const emit = jest.fn();
    global.io = { to: jest.fn(() => ({ emit })) };

    const res = await request(app)
      .post('/api/messaging/conversations/conv1/messages')
      .send({ attachment: { url: '/uploads/messages/me1-123-photo.jpg', name: 'photo.jpg', size: 1234 } });

    expect(res.status).toBe(200);
    expect(Message.create).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'conv1',
      senderId: 'me1',
      text: '',
      attachment: { url: '/uploads/messages/me1-123-photo.jpg', name: 'photo.jpg', size: 1234 },
    }));
    expect(emit).toHaveBeenCalledWith('message:new', expect.objectContaining({
      attachment: { url: '/uploads/messages/me1-123-photo.jpg', name: 'photo.jpg', size: 1234 },
    }));
    expect(res.body.message.attachment.url).toBe('/uploads/messages/me1-123-photo.jpg');
  });

  test('POST /conversations/:id/messages refuses an attachment outside the messages directory', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });

    const res = await request(app)
      .post('/api/messaging/conversations/conv1/messages')
      .send({ attachment: { url: '/uploads/documents/someones-kyc.pdf' } });

    expect(res.status).toBe(400);
    expect(Message.create).not.toHaveBeenCalled();
  });

  test('POST /conversations/:id/messages still requires text when no attachment is sent', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });

    const res = await request(app).post('/api/messaging/conversations/conv1/messages').send({});

    expect(res.status).toBe(400);
  });

  test('GET /conversations returns unread counts and last message per conversation', async () => {
    Conversation.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      populate: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: 'conv1', participants: [{ _id: 'me1' }, { _id: 'them1', username: 'them' }] },
      ]),
    });
    Message.findOne.mockReturnValue({ sort: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue({ text: 'hi', createdAt: new Date(), senderId: 'them1' }) });
    Message.countDocuments.mockResolvedValue(2);

    const res = await request(app).get('/api/messaging/conversations');

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ id: 'conv1', name: 'them', unread: 2 });
  });

  test('a conversation with an erased counterpart reads Deleted account, not their old name', async () => {
    Conversation.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      populate: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: 'conv1', participants: [{ _id: 'me1' }, { _id: 'them1', username: 'gone', avatarUrl: '/uploads/gone.png', erasedAt: new Date() }] },
      ]),
    });
    Message.findOne.mockReturnValue({ sort: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(null) });
    Message.countDocuments.mockResolvedValue(0);

    const res = await request(app).get('/api/messaging/conversations');

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ name: 'Deleted account', username: null, avatarUrl: null, deleted: true });
  });

  test('GET /conversations/:id reads only messages the caller has not hidden', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
    const lean = jest.fn().mockResolvedValue([
      { _id: 'msg1', senderId: 'them1', text: 'kept', createdAt: new Date(), deletedAt: null },
    ]);
    Message.find.mockReturnValue({ sort: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean });

    const res = await request(app).get('/api/messaging/conversations/conv1');

    expect(res.status).toBe(200);
    expect(Message.find).toHaveBeenCalledWith({ conversationId: 'conv1', hiddenFor: { $ne: 'me1' } });
    expect(res.body.messages).toEqual([
      expect.objectContaining({ id: 'msg1', from: 'them', text: 'kept', deleted: false }),
    ]);
  });

  test('GET /conversations/:id returns attachments and whether the other side has read an own message', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
    const lean = jest.fn().mockResolvedValue([
      {
        _id: 'msg1', senderId: 'me1', text: '', createdAt: new Date(), deletedAt: null,
        attachment: { url: '/uploads/messages/me1-1-photo.jpg', name: 'photo.jpg', size: 99 },
        readBy: ['me1', 'them1'],
      },
      { _id: 'msg2', senderId: 'me1', text: 'are you there?', createdAt: new Date(), deletedAt: null, readBy: ['me1'] },
    ]);
    Message.find.mockReturnValue({ sort: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean });

    const res = await request(app).get('/api/messaging/conversations/conv1');

    expect(res.status).toBe(200);
    expect(res.body.messages[0]).toMatchObject({
      from: 'me', text: '', seen: true,
      attachment: { url: '/uploads/messages/me1-1-photo.jpg', name: 'photo.jpg', size: 99 },
    });
    expect(res.body.messages[1]).toMatchObject({ from: 'me', seen: false, attachment: null });
  });

  test('PUT /conversations/:id/read marks only the counterpart\'s messages as read', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
    Message.updateMany.mockResolvedValue({});

    const res = await request(app).put('/api/messaging/conversations/conv1/read');

    expect(res.status).toBe(200);
    expect(Message.updateMany).toHaveBeenCalledWith(
      { conversationId: 'conv1', senderId: { $ne: 'me1' }, readBy: { $ne: 'me1' } },
      { $push: { readBy: 'me1' } }
    );
  });

  test('PUT /conversations/:id/read tells the open thread the messages were seen', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
    Message.updateMany.mockResolvedValue({ modifiedCount: 2 });
    const emit = jest.fn();
    global.io = { to: jest.fn(() => ({ emit })) };

    const res = await request(app).put('/api/messaging/conversations/conv1/read');

    expect(res.status).toBe(200);
    expect(global.io.to).toHaveBeenCalledWith('conversation:conv1');
    expect(emit).toHaveBeenCalledWith('message:read', expect.objectContaining({
      conversationId: 'conv1', readerId: 'me1', count: 2,
    }));
  });

  test('PUT /conversations/:id/read stays quiet when nothing new was read', async () => {
    Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
    Message.updateMany.mockResolvedValue({ modifiedCount: 0 });
    const emit = jest.fn();
    global.io = { to: jest.fn(() => ({ emit })) };

    const res = await request(app).put('/api/messaging/conversations/conv1/read');

    expect(res.status).toBe(200);
    expect(emit).not.toHaveBeenCalled();
  });

  describe('DELETE /conversations/:id/messages/:messageId', () => {
    const MESSAGE_ID = 'a1b2c3d4e5f60718293a4b60';

    test('delete-for-everyone wipes the sender\'s text, names the deleter, and pushes message:deleted', async () => {
      Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
      const save = jest.fn().mockResolvedValue(undefined);
      const fixture = {
        _id: MESSAGE_ID,
        senderId: 'me1',
        text: 'secret plan',
        attachment: { url: '/uploads/messages/me1-1-photo.jpg', name: 'photo.jpg', size: 9 },
        deletedAt: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        save,
      };
      Message.findOne.mockResolvedValue(fixture);
      const emit = jest.fn();
      global.io = { to: jest.fn(() => ({ emit })) };

      const res = await request(app).delete(`/api/messaging/conversations/conv1/messages/${MESSAGE_ID}`).send({ scope: 'all' });

      expect(res.status).toBe(200);
      expect(Message.findOne).toHaveBeenCalledWith({ _id: MESSAGE_ID, conversationId: 'conv1' });
      expect(save).toHaveBeenCalled();
      // The fixture user has no username/name, so the placeholder falls back to "user".
      expect(res.body.message).toMatchObject({ id: MESSAGE_ID, text: '[deleted by user]', deleted: true });
      // Deleting for everyone removes the image too, not only the text.
      expect(fixture.attachment).toBeNull();
      expect(global.io.to).toHaveBeenCalledWith('conversation:conv1');
      expect(emit).toHaveBeenCalledWith('message:deleted', expect.objectContaining({
        id: MESSAGE_ID, conversationId: 'conv1', text: '[deleted by user]', attachment: null,
      }));
    });

    test('delete-for-me hides the message for the caller only', async () => {
      Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
      Message.findOne.mockResolvedValue({ _id: MESSAGE_ID, senderId: 'them1', text: 'from the other side', deletedAt: null });
      Message.updateOne.mockResolvedValue({});
      const emit = jest.fn();
      global.io = { to: jest.fn(() => ({ emit })) };

      const res = await request(app).delete(`/api/messaging/conversations/conv1/messages/${MESSAGE_ID}`).send({ scope: 'me' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, scope: 'me', message: { id: MESSAGE_ID, hidden: true } });
      expect(Message.updateOne).toHaveBeenCalledWith({ _id: MESSAGE_ID }, { $addToSet: { hiddenFor: 'me1' } });
      // Pushed to the caller's own room, not the shared conversation room.
      expect(global.io.to).toHaveBeenCalledWith('user:me1');
      expect(emit).toHaveBeenCalledWith('message:hidden', expect.objectContaining({
        id: MESSAGE_ID, conversationId: 'conv1', userId: 'me1',
      }));
    });

    test('refuses to delete-for-everyone the other side\'s message', async () => {
      Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
      const save = jest.fn();
      Message.findOne.mockResolvedValue({ _id: MESSAGE_ID, senderId: 'them1', text: 'theirs', save });

      const res = await request(app).delete(`/api/messaging/conversations/conv1/messages/${MESSAGE_ID}`);

      expect(res.status).toBe(403);
      expect(save).not.toHaveBeenCalled();
    });

    test('is a no-op success when the message is already deleted', async () => {
      Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
      const save = jest.fn();
      Message.findOne.mockResolvedValue({
        _id: MESSAGE_ID, senderId: 'me1', text: '[deleted by user]', deletedAt: new Date(), save,
      });

      const res = await request(app).delete(`/api/messaging/conversations/conv1/messages/${MESSAGE_ID}`);

      expect(res.status).toBe(200);
      expect(save).not.toHaveBeenCalled();
    });

    test('404s for a message outside this conversation', async () => {
      Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });
      Message.findOne.mockResolvedValue(null);

      const res = await request(app).delete(`/api/messaging/conversations/conv1/messages/${MESSAGE_ID}`);

      expect(res.status).toBe(404);
    });

    test('400s for a malformed message id', async () => {
      Conversation.findById.mockResolvedValue({ _id: 'conv1', participants: ['me1', 'them1'] });

      const res = await request(app).delete('/api/messaging/conversations/conv1/messages/not-an-id');

      expect(res.status).toBe(400);
      expect(Message.findOne).not.toHaveBeenCalled();
    });
  });
});
