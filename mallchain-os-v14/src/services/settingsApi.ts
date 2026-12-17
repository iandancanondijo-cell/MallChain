/** Real user settings API — wraps backend/src/routes/settings.js. */
import { api } from './api';
import { type ApiResult } from './api';

export interface UserSettingsData {
  prefs: { accent: string; currency: string; lang: string; theme: string };
  notifications: {
    email: { transactions: boolean; campaigns: boolean; governance: boolean; marketing: boolean; security: boolean; badgeAlerts: boolean };
    push: { transactions: boolean; campaigns: boolean; governance: boolean; marketing: boolean; security: boolean; badgeAlerts: boolean };
    sms: { transactions: boolean; campaigns: boolean; governance: boolean; marketing: boolean; security: boolean; badgeAlerts: boolean };
    whatsapp: { transactions: boolean; campaigns: boolean; governance: boolean; marketing: boolean; security: boolean; badgeAlerts: boolean };
    frequency: string;
  };
  contactInfo: {
    phoneNumber: string | null;
    phoneVerified: boolean;
    phoneVerifiedAt: string | null;
    whatsappOptIn: boolean;
    whatsappOptInAt: string | null;
    emailVerified: boolean;
    emailVerifiedAt: string | null;
  };
  security: {
    twoFactorEnabled: boolean;
    // null = the account has no preference and the deployment's
    // SESSION_TTL_MIN decides. backend/src/utils/sessionPolicy.js.
    sessionTimeout: number | null;
    loginNotifications: boolean;
    deviceManagement: boolean;
    trustedDevices: string[];
  };
  privacy: { profileVisibility: string; showActivity: boolean; showBalance: boolean; allowMessages: boolean; dataSharing: boolean };
  display: { compactMode: boolean; showBalances: boolean; defaultView: string; itemsPerPage: number };
  learning?: { completed: number[] };
}

export interface ContactInfo {
  phoneNumber: string | null;
  phoneVerified: boolean;
  phoneVerifiedAt: string | null;
  whatsappOptIn: boolean;
  whatsappOptInAt: string | null;
  phonePaymentsEnabled?: boolean;
  emailVerified: boolean;
  emailVerifiedAt: string | null;
}

interface Envelope<T> { ok: boolean; data?: T; error?: string; }
async function unwrap<T>(promise: Promise<ApiResult<Envelope<T>>>): Promise<ApiResult<T>> {
  const result = await promise;
  if (!result.ok) return { ok: false, error: result.error, code: result.code };
  if (result.data && result.data.ok === false) return { ok: false, error: result.data.error || 'Request failed' };
  return { ok: true, data: result.data?.data as T };
}

class SettingsApi {
  async get(): Promise<ApiResult<UserSettingsData>> {
    return unwrap(api.get('/api/settings'));
  }

  /**
   * `PUT /api/settings` merges per section — routes/settings.js Object.assigns
   * each of prefs / notifications / security / privacy / display onto the stored
   * document — and answers with the whole saved document. So a caller may send
   * one key inside one section instead of re-sending a section it never touched,
   * and a patch that omits a section leaves that section alone.
   */
  async update(patch: {
    prefs?: Partial<UserSettingsData['prefs']>;
    notifications?: Partial<UserSettingsData['notifications']>;
    security?: Partial<UserSettingsData['security']>;
    privacy?: Partial<UserSettingsData['privacy']>;
    display?: Partial<UserSettingsData['display']>;
    learning?: Partial<NonNullable<UserSettingsData['learning']>>;
  }): Promise<ApiResult<UserSettingsData>> {
    return unwrap(api.put('/api/settings', patch));
  }

  async reset(): Promise<ApiResult<UserSettingsData>> {
    return unwrap(api.post('/api/settings/reset', {}));
  }

  /** Generates a real TOTP secret to enroll — not active until enable2fa() verifies a code from it. */
  async setup2fa(): Promise<ApiResult<{ secret: string; otpauthUrl: string }>> {
    return unwrap(api.post('/api/settings/security/2fa/setup', {}));
  }

  async enable2fa(code: string): Promise<ApiResult<{ enabled: boolean; backupCodes: string[] }>> {
    return unwrap(api.post('/api/settings/security/2fa/enable', { code }));
  }

  /** Requires a valid current TOTP or backup code as re-auth before disabling. */
  async disable2fa(code: string): Promise<ApiResult<{ enabled: boolean }>> {
    return unwrap(api.post('/api/settings/security/2fa/disable', { code }));
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<ApiResult<{ changed: boolean }>> {
    return unwrap(api.post('/api/settings/security/change-password', { currentPassword, newPassword }));
  }

  // ── Contact info & notification channels ──

  async getContact(): Promise<ApiResult<ContactInfo>> {
    return unwrap(api.get('/api/settings/contact'));
  }

  async updateContact(patch: { phoneNumber?: string | null; whatsappOptIn?: boolean; phonePaymentsEnabled?: boolean }): Promise<ApiResult<ContactInfo>> {
    return unwrap(api.put('/api/settings/contact', patch));
  }

  /**
   * Asks the SMS provider to deliver a 6-digit code to the saved number.
   * The digits never come back in this response — an earlier "dev mode" build
   * returned them, which made phone verification a formality for anyone with
   * the Network tab open. 503 means the provider refused; no code exists then.
   */
  async sendPhoneOtp(): Promise<ApiResult<{ sent: boolean; expiresAt: string; message: string }>> {
    return unwrap(api.post('/api/settings/contact/phone/send-otp', {}));
  }

  async verifyPhone(otp: string): Promise<ApiResult<{ verified: boolean; phoneNumber: string }>> {
    return unwrap(api.post('/api/settings/contact/phone/verify', { otp }));
  }

  async optInWhatsApp(): Promise<ApiResult<{ whatsappOptIn: boolean }>> {
    return unwrap(api.post('/api/settings/contact/whatsapp/opt-in', {}));
  }

  async optOutWhatsApp(): Promise<ApiResult<{ whatsappOptIn: boolean }>> {
    return unwrap(api.post('/api/settings/contact/whatsapp/opt-out', {}));
  }

  // ── Social accounts ──

  async getSocialAccounts(): Promise<ApiResult<Array<{ platform: string; handle?: string; connected: boolean; url?: string; lastConnected?: string }>>> {
    return unwrap(api.get('/api/settings/social'));
  }

  async updateSocialAccount(platform: string, handle: string): Promise<ApiResult<{ platform: string; handle: string; connected: boolean }>> {
    return unwrap(api.post(`/api/settings/social/${platform}`, { handle }));
  }

  async removeSocialAccount(platform: string): Promise<ApiResult<{ removed: boolean }>> {
    return unwrap(api.delete(`/api/settings/social/${platform}`));
  }
}

export const settingsApi = new SettingsApi();
