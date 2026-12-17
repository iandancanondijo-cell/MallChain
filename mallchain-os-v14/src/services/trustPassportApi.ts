/** Portable Trust Passport — wraps backend/src/routes/trustPassport.js. */
import { api, type ApiResult } from './api';

export interface ReviewerClaims {
  active: boolean;
  reputation: number;
  votes: number;
  approvalRate: number;
}

export interface TrustClaims {
  verifiedKyc: boolean;
  kycLevel: number;
  accountAgeDays: number;
  tasksCompleted: number;
  badgeCount: number;
  reviewer: ReviewerClaims | null;
  fraudStatusClear: boolean;
  trustScore: number;
  scoreBasis: string;
}

export interface OwnTrustPassport {
  claims: TrustClaims;
  sharePath: string | null;
  views: number;
  sharedAt: string | null;
}

export interface PublicTrustPassport extends TrustClaims {
  sharedAt: string | null;
  views: number;
  scope: string;
}

export const trustPassportApi = {
  me(): Promise<ApiResult<OwnTrustPassport>> {
    return api.get('/api/trust-passport/me');
  },
  share(): Promise<ApiResult<{ success: boolean; token: string; sharePath: string; sharedAt: string }>> {
    return api.post('/api/trust-passport/share', {});
  },
  revoke(): Promise<ApiResult<{ success: boolean; revoked: boolean }>> {
    return api.del('/api/trust-passport/share');
  },
  public(token: string): Promise<ApiResult<{ passport: PublicTrustPassport }>> {
    return api.get(`/api/trust-passport/${encodeURIComponent(token)}`);
  },
};
