/**
 * EDU — user-posted educational resources others can browse and download.
 * Posting needs a dedicated fetch() call, not api.post(), because api.post()
 * (services/api.ts) unconditionally sets Content-Type: application/json,
 * which breaks a multipart FormData boundary — same reason kycApi.ts does
 * its own upload this way.
 */
import { config } from './config';
import { api, type ApiResult } from './api';
import { authService } from './auth';

export type EduCategory =
  | 'blockchain-basics'
  | 'tokenomics'
  | 'security'
  | 'governance'
  | 'validators'
  | 'general';

export interface EduChainInfo {
  status: 'pending' | 'registered' | 'failed';
  recordId: string;
  version: number;
  error?: string;
}

export interface EduResource {
  id: string;
  authorId: string;
  authorName: string;
  title: string;
  description: string;
  category: EduCategory;
  fileName: string;
  fileSizeBytes: number;
  mimeType: string;
  downloadCount: number;
  viewCount: number;
  docId: string;
  previousResourceId: string | null;
  chain: EduChainInfo;
  createdAt: string;
  updatedAt: string;
}

export interface EduListResponse {
  resources: EduResource[];
  pagination: { page: number; limit: number; total: number; pages: number };
  categories: EduCategory[];
}

export interface EduVerifyResponse {
  verified: boolean;
  reason?: 'not-anchored' | 'chain-unreachable' | 'chain-record-missing';
  unmodifiedSinceUpload: boolean;
  currentHash: string;
  uploadedHash: string;
  chain: { status: EduChainInfo['status']; recordId?: string; version?: number; onChainHash?: string; error?: string };
}

export interface RewardRates {
  viewRewardKes: number;
  viewRewardMlpts: number;
  downloadRewardKes: number;
  downloadRewardMlpts: number;
  mallpointPriceKes: number;
}

export interface EduCertificate {
  code: string;
  hash: string;
  issuedAt: string;
  chain: {
    status: 'pending' | 'registered' | 'failed';
    recordId?: string;
    error?: string;
  };
}

export interface EduEnrollment {
  id: string;
  courseId: string;
  status: 'enrolled' | 'completed';
  completedResourceIds: string[];
  enrolledAt: string;
  completedAt: string | null;
  certificate: EduCertificate | null;
}

export interface EduCourseSummary {
  id: string;
  authorId: string;
  authorName: string;
  title: string;
  description: string;
  category: EduCategory;
  resourceCount: number;
  enrollmentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface EduCourseDetail extends EduCourseSummary {
  resources: EduResource[];
  enrollment: EduEnrollment | null;
}

export interface EduCertificateVerify {
  code: string;
  hash: string;
  recipientName: string;
  courseId: string;
  courseTitle: string;
  issuedAt: string;
  completedAt: string;
  valid: boolean;
  onChainVerified: boolean;
  reason?: string;
  chain: EduCertificate['chain'];
}

export interface ViewTrackResponse {
  rewarded: boolean;
  reason?: string;
  rewardMlpts?: number;
  rewardKes?: number;
}

function apiBase(): string {
  return config.apiBaseUrl.replace(/\/$/, '');
}

export const eduApi = {
  async list(opts: { page?: number; limit?: number; category?: EduCategory } = {}): Promise<ApiResult<EduListResponse>> {
    const params = new URLSearchParams();
    if (opts.page) params.set('page', String(opts.page));
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.category) params.set('category', opts.category);
    const qs = params.toString();
    return api.get<EduListResponse>(`/api/edu${qs ? `?${qs}` : ''}`);
  },

  async get(id: string): Promise<ApiResult<{ resource: EduResource }>> {
    return api.get<{ resource: EduResource }>(`/api/edu/${id}`);
  },

  async post(input: { file: File; title: string; description?: string; category: EduCategory; previousResourceId?: string }): Promise<ApiResult<{ resource: EduResource }>> {
    const csrfToken = await authService.getCsrfToken();
    const form = new FormData();
    form.append('file', input.file);
    form.append('title', input.title);
    form.append('description', input.description || '');
    form.append('category', input.category);
    if (input.previousResourceId) form.append('previousResourceId', input.previousResourceId);

    try {
      const res = await fetch(`${apiBase()}/api/edu`, {
        method: 'POST',
        credentials: 'include',
        headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : undefined,
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const rawError = data?.error;
        const errorMessage = typeof rawError === 'string' ? rawError : rawError?.message || `Upload failed (${res.status})`;
        return { ok: false, error: errorMessage };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: (e as Error).message || 'Upload failed' };
    }
  },

  async remove(id: string): Promise<ApiResult<{ ok: true }>> {
    return api.del<{ ok: true }>(`/api/edu/${id}`);
  },

  /** Recomputes the file's current hash and checks it against the on-chain record. */
  async verify(id: string): Promise<ApiResult<EduVerifyResponse>> {
    return api.get<EduVerifyResponse>(`/api/edu/${id}/verify`);
  },

  /** This document's full version lineage, oldest-first. */
  async history(id: string): Promise<ApiResult<{ versions: EduResource[] }>> {
    return api.get<{ versions: EduResource[] }>(`/api/edu/${id}/history`);
  },

  /** Direct download URL — no auth needed, safe to navigate to or set as an <a href>. */
  downloadUrl(id: string): string {
    return `${apiBase()}/api/edu/${id}/download`;
  },

  /** Authenticated download — fetches the file as a blob and triggers a browser download. */
  async download(id: string, fileName: string): Promise<void> {
    const res = await fetch(`${apiBase()}/api/edu/${id}/download`, { credentials: 'include' });
    if (!res.ok) throw new Error('Download failed');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  /** Record a view on a resource and reward the author (7 KES / 3.5 MLPTS). */
  async trackView(id: string): Promise<ApiResult<ViewTrackResponse>> {
    return api.post<ViewTrackResponse>(`/api/edu/${id}/view`, {});
  },

  /** Fetch the current reward rates for display. */
  async getRewardRates(): Promise<ApiResult<{ rates: RewardRates }>> {
    return api.get<{ rates: RewardRates }>('/api/edu/rewards/rates');
  },

  async listCourses(opts: { page?: number; limit?: number; category?: EduCategory } = {}): Promise<ApiResult<{ courses: EduCourseSummary[]; pagination: { page: number; limit: number; total: number; pages: number } }>> {
    const params = new URLSearchParams();
    if (opts.page) params.set('page', String(opts.page));
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.category) params.set('category', opts.category);
    const qs = params.toString();
    return api.get(`/api/edu/courses${qs ? `?${qs}` : ''}`);
  },

  async getCourse(id: string): Promise<ApiResult<{ course: EduCourseDetail }>> {
    return api.get<{ course: EduCourseDetail }>(`/api/edu/courses/${id}`);
  },

  async createCourse(input: { title: string; description?: string; category: EduCategory; resourceIds: string[] }): Promise<ApiResult<{ course: EduCourseSummary }>> {
    return api.post<{ course: EduCourseSummary }>('/api/edu/courses', {
      title: input.title,
      description: input.description || '',
      category: input.category,
      resourceIds: input.resourceIds,
    });
  },

  async removeCourse(id: string): Promise<ApiResult<{ ok: true }>> {
    return api.del<{ ok: true }>(`/api/edu/courses/${id}`);
  },

  async enrollCourse(id: string): Promise<ApiResult<{ enrollment: EduEnrollment }>> {
    return api.post<{ enrollment: EduEnrollment }>(`/api/edu/courses/${id}/enroll`, {});
  },

  async completeCourseResource(courseId: string, resourceId: string): Promise<ApiResult<{ enrollment: EduEnrollment; certificateIssued: boolean }>> {
    return api.post<{ enrollment: EduEnrollment; certificateIssued: boolean }>(`/api/edu/courses/${courseId}/progress`, { resourceId });
  },

  async verifyCertificate(code: string): Promise<ApiResult<{ certificate: EduCertificateVerify }>> {
    return api.get<{ certificate: EduCertificateVerify }>(`/api/edu/certificates/${encodeURIComponent(code)}`);
  },
};
