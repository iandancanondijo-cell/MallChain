/**
 * Real-time notification manager: broadcast fan-out over Socket.IO plus the
 * legacy `send` entry point that delegates to notificationEngine.
 *
 * Previously a stub whose `send()` resolved to nothing (no socket emit, no
 * persisted row), so any caller using it silently dropped the notification.
 * The server's audited notification path is services/notificationEngine.js;
 * this module exposes the transient broadcast/send helpers used by live
 * surfaces (block produced, tx confirmation) without duplicating persistence.
 */
const { notify } = require('./notificationEngine');

const MAX_HISTORY = 1000;

class NotificationManager {
  constructor() {
    this.notifications = [];
  }

  _record(notification) {
    this.notifications.unshift(notification);
    if (this.notifications.length > MAX_HISTORY) this.notifications.length = MAX_HISTORY;
    return notification;
  }

  generateId() {
    return `notif-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }

  broadcastNotification(data) {
    const notification = this._record({ id: this.generateId(), ...data, timestamp: Date.now() });
    if (global.io) global.io.emit('notification', notification);
    return notification;
  }

  sendToUser(userId, data) {
    const notification = this._record({
      id: this.generateId(),
      userId,
      ...data,
      timestamp: Date.now(),
    });
    if (global.io) global.io.to(`user:${userId}`).emit('notification', notification);
    return notification;
  }

  /** Persist (and socket-push) a notification for one user through the engine. */
  async send(userId, data = {}) {
    return notify(userId, data);
  }

  success(title, message, metadata = {}) {
    return this.broadcastNotification({ type: 'success', title, message, metadata });
  }

  error(title, message, metadata = {}) {
    return this.broadcastNotification({ type: 'error', title, message, metadata });
  }

  warning(title, message, metadata = {}) {
    return this.broadcastNotification({ type: 'warning', title, message, metadata });
  }

  info(title, message, metadata = {}) {
    return this.broadcastNotification({ type: 'info', title, message, metadata });
  }

  txConfirmed(txHash, amount, address, metadata = {}) {
    return this.success(
      'Transaction Confirmed',
      `${amount} transferred to ${String(address).slice(0, 12)}...`,
      { txHash, amount, address, ...metadata }
    );
  }

  txFailed(txHash, error, metadata = {}) {
    return this.error(
      'Transaction Failed',
      error || 'An error occurred while processing your transaction',
      { txHash, ...metadata }
    );
  }

  blockProduced(height, txCount) {
    return this.info('New Block', `Block #${height} with ${txCount} transactions`, { height, txCount });
  }

  getRecentNotifications(limit = 50) {
    return this.notifications.slice(0, limit);
  }

  getNotificationsForUser(userId, limit = 50) {
    return this.notifications
      .filter((n) => !n.userId || String(n.userId) === String(userId))
      .slice(0, limit);
  }

  clearOldNotifications(olderThanMs = 60 * 60 * 1000) {
    const cutoff = Date.now() - olderThanMs;
    this.notifications = this.notifications.filter((n) => n.timestamp > cutoff);
  }
}

const notificationManager = new NotificationManager();

module.exports = { notificationManager, NotificationManager };
