jest.mock('../models/Notification', () => ({
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../models/user', () => ({
  findById: jest.fn(),
}));
jest.mock('../models/notificationPreferences', () => ({
  findOne: jest.fn(),
}));
jest.mock('../models/UserSettings', () => ({
  findOne: jest.fn(),
}));
jest.mock('../services/notificationCatalogue', () => ({
  templateByEvent: new Map(),
  templates: [],
  templateById: new Map(),
}));
jest.mock('../utils/fieldEncryption', () => ({
  decryptField: (v) => v,
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/brevoService', () => ({
  sendEmail: jest.fn(),
  sendSMS: jest.fn(),
  sendWhatsApp: jest.fn(),
  complianceFooter: jest.fn(() => '<footer/>'),
}));

const Notification = require('../models/Notification');
const NotificationPreferences = require('../models/notificationPreferences');
const UserSettings = require('../models/UserSettings');
const { sendEmail } = require('../services/brevoService');
const { sendSMS } = require('../services/brevoService');
const { notify, notifyUser } = require('../services/notify');

// services/notificationPolicy.js reads the per-user switches as
//   UserSettings.findOne({ userId }).select('notifications contactInfo').lean()
// so the mock has to be chainable through select(). A bare { lean } looked
// fine while the policy read settings directly, but with select() in the
// chain it threw inside getUserSettings, which fail-opens to null — i.e.
// every preference test below silently ran on defaults (email on, SMS off),
// so the "explicitly disabled" cases could never fail for the right reason.
function settingsQuery(doc) {
  return { select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(doc) };
}

describe('notify()', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete global.io;
  });

  test('persists the notification and pushes it to the user\'s socket room when global.io exists', async () => {
    const doc = { _id: 'n1', type: 'system', title: 'Approved', message: 'nice', data: undefined, read: false, createdAt: new Date() };
    Notification.create.mockResolvedValue(doc);
    const emit = jest.fn();
    global.io = { to: jest.fn(() => ({ emit })) };

    const result = await notify('user1', { kind: 'mines', title: 'Approved', body: 'nice' });

    expect(Notification.create).toHaveBeenCalledWith({ userId: 'user1', type: 'system', title: 'Approved', message: 'nice', data: undefined });
    expect(global.io.to).toHaveBeenCalledWith('user:user1');
    expect(emit).toHaveBeenCalledWith('notification', expect.objectContaining({ _id: 'n1', title: 'Approved', message: 'nice' }));
    expect(result).toBe(doc);
  });

  test('still persists when global.io is unset (no socket server in this process)', async () => {
    const doc = { _id: 'n1', type: 'system', title: 'X', message: '', data: undefined, read: false, createdAt: new Date() };
    Notification.create.mockResolvedValue(doc);

    const result = await notify('user1', { title: 'X' });

    expect(result).toBe(doc);
  });

  test('swallows a DB failure instead of throwing — a notification must never break the calling action', async () => {
    Notification.create.mockRejectedValue(new Error('db down'));

    await expect(notify('user1', { title: 'X' })).resolves.toBeNull();
  });

  test('no-ops without throwing when userId or title is missing', async () => {
    await expect(notify(null, { title: 'X' })).resolves.toBeNull();
    await expect(notify('user1', { title: '' })).resolves.toBeNull();
    expect(Notification.create).not.toHaveBeenCalled();
  });
});

describe('notifyUser()', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete global.io;
    Notification.create.mockResolvedValue({ _id: 'n1', type: 'system', title: 'Badge earned', message: 'nice', data: undefined, read: false, createdAt: new Date() });
    NotificationPreferences.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
  });

  test('always writes the in-app notification regardless of preferences', async () => {
    UserSettings.findOne.mockReturnValue(settingsQuery(null));

    await notifyUser({ _id: 'user1', email: 'a@b.com' }, { title: 'Badge earned', body: 'nice' });

    expect(Notification.create).toHaveBeenCalledWith({ userId: 'user1', type: 'system', title: 'Badge earned', message: 'nice', data: undefined });
  });

  test('sends email when badgeAlerts is enabled (or unset, defaulting on) and the user has an email', async () => {
    UserSettings.findOne.mockReturnValue(settingsQuery(null));

    await notifyUser({ _id: 'user1', email: 'a@b.com' }, { title: 'Badge earned', body: 'nice' });

    expect(sendEmail).toHaveBeenCalledWith(
      'a@b.com',
      '[Mallchain] Badge earned',
      expect.stringContaining('Badge earned'),
    );
  });

  test('does not send email when the user has explicitly disabled badgeAlerts for email', async () => {
    UserSettings.findOne.mockReturnValue(settingsQuery({ notifications: { email: { badgeAlerts: false } } }));

    await notifyUser({ _id: 'user1', email: 'a@b.com' }, { title: 'Badge earned', body: 'nice' });

    expect(sendEmail).not.toHaveBeenCalled();
  });

  test('sends SMS only when explicitly enabled (defaults off, unlike email)', async () => {
    UserSettings.findOne.mockReturnValue(settingsQuery(null));

    await notifyUser({ _id: 'user1', phone: '254700000000' }, { title: 'Badge earned', body: 'nice' });
    expect(sendSMS).not.toHaveBeenCalled();

    UserSettings.findOne.mockReturnValue(settingsQuery({ notifications: { sms: { badgeAlerts: true } } }));
    await notifyUser({ _id: 'user1', phone: '254700000000' }, { title: 'Badge earned', body: 'nice' });
    expect(sendSMS).toHaveBeenCalledWith('254700000000', 'Mallchain: Badge earned — nice');
  });

  test('never throws even if UserSettings lookup fails', async () => {
    UserSettings.findOne.mockImplementation(() => { throw new Error('db down'); });

    await expect(notifyUser({ _id: 'user1', email: 'a@b.com' }, { title: 'X', body: 'y' })).resolves.toBeUndefined();
  });

  test('records the email it actually sent on the notification row', async () => {
    UserSettings.findOne.mockReturnValue(settingsQuery(null));
    sendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' });

    await notifyUser({ _id: 'user1', email: 'a@b.com' }, { kind: 'mines', title: 'Reviewer term ended', body: 'Stake returned' });

    // Wallet-affecting notices are audited from these rows: an email that went
    // out but is not recorded reads as "the user was never told".
    expect(Notification.findByIdAndUpdate).toHaveBeenCalledWith('n1', {
      channels: { email: true, sms: false, whatsapp: false, inApp: true },
      deliveryStatus: { email: 'sent', sms: 'skipped', whatsapp: 'skipped' },
    });
  });

  test('records a rejected send as failed instead of leaving it on the default "skipped"', async () => {
    UserSettings.findOne.mockReturnValue(settingsQuery(null));
    sendEmail.mockResolvedValue({ success: false, error: 'provider rejected the payload' });

    await notifyUser({ _id: 'user1', email: 'a@b.com' }, { title: 'X', body: 'y' });

    expect(Notification.findByIdAndUpdate).toHaveBeenCalledWith('n1', {
      channels: { email: true, sms: false, whatsapp: false, inApp: true },
      deliveryStatus: { email: 'failed', sms: 'skipped', whatsapp: 'skipped' },
    });
  });

  test('leaves the row alone when no channel was attempted', async () => {
    UserSettings.findOne.mockReturnValue(settingsQuery({ notifications: { email: { badgeAlerts: false } } }));

    await notifyUser({ _id: 'user1', email: 'a@b.com' }, { title: 'X', body: 'y' });

    expect(sendEmail).not.toHaveBeenCalled();
    expect(Notification.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('no-ops without throwing when user or title is missing', async () => {
    await expect(notifyUser(null, { title: 'X' })).resolves.toBeUndefined();
    await expect(notifyUser({ _id: 'user1' }, { title: '' })).resolves.toBeUndefined();
    expect(Notification.create).not.toHaveBeenCalled();
  });
});
