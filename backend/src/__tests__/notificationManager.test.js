jest.mock('../services/notificationEngine', () => ({
  notify: jest.fn(),
}));

const { notify } = require('../services/notificationEngine');
const { NotificationManager } = require('../services/notificationManager');

describe('NotificationManager', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete global.io;
  });

  test('send delegates to the unified notification engine', async () => {
    notify.mockResolvedValue({ _id: 'n1' });
    const manager = new NotificationManager();

    const result = await manager.send('user1', { kind: 'transaction', title: 'Paid', body: 'Done' });

    expect(notify).toHaveBeenCalledWith('user1', { kind: 'transaction', title: 'Paid', body: 'Done' });
    expect(result).toEqual({ _id: 'n1' });
  });

  test('broadcast emits to all sockets and keeps a bounded history', () => {
    const emit = jest.fn();
    global.io = { emit, to: jest.fn() };
    const manager = new NotificationManager();

    const n = manager.success('Title', 'Body');
    expect(emit).toHaveBeenCalledWith('notification', expect.objectContaining({ title: 'Title', type: 'success' }));
    expect(n.id).toMatch(/^notif-/);
    expect(manager.getRecentNotifications()).toHaveLength(1);
  });

  test('sendToUser emits on the user room', () => {
    const emitTo = jest.fn(() => ({ emit: jest.fn() }));
    const to = jest.fn(() => ({ emit: emitTo }));
    global.io = { emit: jest.fn(), to };
    const manager = new NotificationManager();

    manager.sendToUser('u42', { type: 'info', title: 'Hi', message: 'There' });

    expect(to).toHaveBeenCalledWith('user:u42');
    expect(emitTo).toHaveBeenCalledWith('notification', expect.objectContaining({ userId: 'u42', title: 'Hi' }));
    expect(manager.getNotificationsForUser('u42')).toHaveLength(1);
  });
});
