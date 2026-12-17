/** Self-service data rights — wraps backend/src/routes/gdpr.js (mounted at /api/gdpr). */
import { api, type ApiResult } from './api';

export interface EraseResult {
  ok: boolean;
  erasedAt?: string;
}

class GdprApi {
  /** Full account export as one JSON document (profile, settings, history references). */
  exportData(): Promise<ApiResult<Record<string, unknown>>> {
    return api.get('/api/gdpr/export');
  }

  /**
   * Irreversible erasure. Password-based accounts must re-confirm their
   * password; Google-only accounts have no password to check against and omit it.
   */
  deleteAccount(password?: string): Promise<ApiResult<EraseResult>> {
    return api.post('/api/gdpr/delete', password ? { password } : {});
  }
}

export const gdprApi = new GdprApi();
