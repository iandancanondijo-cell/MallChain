/**
 * KYC API contract. Multipart uploads deliberately go through the shared API
 * client so cookie auth, CSRF attachment/refresh-and-retry, 401 handling, and
 * FormData boundary behavior stay identical to every other mutating request.
 */
import { config } from './config';
import { api, type ApiResult } from './api';

export const KYC_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const KYC_DOCUMENT_TYPES = ['image/png', 'image/jpeg', 'application/pdf'] as const;
export type KycDocumentType = (typeof KYC_DOCUMENT_TYPES)[number];
export const KYC_DOCUMENT_ACCEPT = KYC_DOCUMENT_TYPES.join(',');
export type KycDocumentSide = 'front' | 'back' | 'document';

export interface UploadDocumentResponse {
  ok: boolean;
  documentRef: string;
}

export interface KycStatusResponse {
  /** 'draft' = only wizard progress saved via PATCH /kyc/draft, nothing submitted yet */
  status: 'not_submitted' | 'draft' | 'pending' | 'approved' | 'rejected' | 'review';
  kycId?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  submittedAt?: string;
  reviewedAt?: string | null;
  notes?: string;
  /** Legacy single-document submissions (deprecated schema) — usually false now. */
  hasDocument?: boolean;
  /** Front of the ID (new dual-side submissions — what new users upload). */
  hasFrontDocument?: boolean;
  /** Back of the ID. */
  hasBackDocument?: boolean;
  personal?: { firstName: string; lastName: string; dateOfBirth: string; nationality: string };
  address?: { address: string; city: string; country: string; postalCode: string; phoneNumber: string };
  identity?: { idType: string; idNumber: string; idExpiry: string };
  financial?: { occupation: string; sourceOfFunds: string; annualIncome: string; politicalExposure: boolean };
}

export interface KycSubmissionPayload {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  nationality: string;
  address: string;
  city: string;
  country: string;
  postalCode: string;
  phoneNumber: string;
  idType: string;
  idNumber: string;
  idExpiry: string;
  idDocumentUrl?: string;
  idFrontUrl?: string;
  idBackUrl?: string;
  occupation: string;
  sourceOfFunds: string;
  annualIncome: string;
  politicalExposure: boolean;
}

/** Accept both wizard shapes without ever forwarding account/auth fields. */
export type KycSubmissionFields = Omit<KycSubmissionPayload, 'idDocumentUrl' | 'idFrontUrl' | 'idBackUrl'> &
  Partial<Pick<KycSubmissionPayload, 'idDocumentUrl' | 'idFrontUrl' | 'idBackUrl'>>;

export interface SubmitKycResponse {
  ok: boolean;
  success: boolean;
  kycId: string;
  riskLevel: 'low' | 'medium' | 'high';
  status: 'pending';
  checks?: Record<string, unknown>;
}

const MIME_ALIASES: Record<string, KycDocumentType> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'application/x-pdf': 'application/pdf',
};

const EXTENSION_TYPES: Record<string, KycDocumentType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  pdf: 'application/pdf',
};

export type KycDocumentValidation =
  | { file: File; error?: never }
  | { file?: never; error: string };

/**
 * Client-side guard for fast, specific feedback. This is not a security
 * boundary: the server repeats size/MIME checks and validates byte signatures.
 */
export function validateKycDocumentFile(file: File): KycDocumentValidation {
  const declared = file.type.toLowerCase();
  const extension = file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() : undefined;
  // Some mobile pickers omit MIME or use legacy aliases. Normalize only when
  // the filename supplies an unambiguous supported extension.
  const normalized = declared
    ? MIME_ALIASES[declared] || declared
    : extension ? EXTENSION_TYPES[extension] : undefined;

  if (!normalized || !KYC_DOCUMENT_TYPES.includes(normalized as KycDocumentType)) {
    return { error: 'Unsupported format. Choose a PNG, JPG, or PDF file.' };
  }
  if (file.size === 0) {
    return { error: 'The selected file is empty. Choose a PNG, JPG, or PDF file.' };
  }
  if (file.size > KYC_DOCUMENT_MAX_BYTES) {
    return { error: 'That file is larger than 10 MB. Choose a smaller PNG, JPG, or PDF.' };
  }

  if (normalized === declared) return { file };
  try {
    return {
      file: new File([file], file.name, { type: normalized, lastModified: file.lastModified }),
    };
  } catch {
    return { error: 'This browser could not prepare the file for upload. Try a different browser or file.' };
  }
}

/**
 * Build an explicit KYC-only submission payload. Passwords, OTPs, referral
 * codes, selfie data, and display-only filenames must never reach this API.
 * Passports have no meaningful back side, so they retain the legacy single-
 * document field while also exposing the photo page through idFrontUrl.
 */
export function buildKycSubmissionPayload(data: KycSubmissionFields): KycSubmissionPayload {
  const payload: KycSubmissionPayload = {
    firstName: data.firstName.trim(),
    lastName: data.lastName.trim(),
    dateOfBirth: data.dateOfBirth,
    nationality: data.nationality,
    address: data.address.trim(),
    city: data.city.trim(),
    country: data.country,
    postalCode: data.postalCode.trim(),
    phoneNumber: data.phoneNumber.trim(),
    idType: data.idType,
    idNumber: data.idNumber.trim(),
    idExpiry: data.idExpiry,
    occupation: data.occupation.trim(),
    sourceOfFunds: data.sourceOfFunds,
    annualIncome: data.annualIncome,
    politicalExposure: data.politicalExposure,
  };

  if (data.idType === 'passport') {
    const photoPage = data.idDocumentUrl || data.idFrontUrl;
    if (photoPage) {
      payload.idDocumentUrl = photoPage;
      payload.idFrontUrl = photoPage;
    }
  } else if (data.idFrontUrl || data.idBackUrl) {
    if (data.idFrontUrl) payload.idFrontUrl = data.idFrontUrl;
    if (data.idBackUrl) payload.idBackUrl = data.idBackUrl;
  } else if (data.idDocumentUrl) {
    // Backwards compatibility for a resumed legacy draft.
    payload.idDocumentUrl = data.idDocumentUrl;
  }

  return payload;
}

const FIELD_LABELS: Record<string, string> = {
  idDocumentUrl: 'Document',
  idFrontUrl: 'Front of ID',
  idBackUrl: 'Back of ID',
  firstName: 'First name',
  lastName: 'Last name',
  dateOfBirth: 'Date of birth',
  idExpiry: 'Expiry date',
};

function formatKycError(result: ApiResult, fallback: string): string {
  if (Array.isArray(result.details)) {
    const messages = result.details
      .filter((detail): detail is { field?: string; message?: string } =>
        !!detail && typeof detail === 'object' && typeof (detail as { message?: unknown }).message === 'string')
      .map((detail) => {
        const label = detail.field ? FIELD_LABELS[detail.field] : undefined;
        return label ? `${label}: ${detail.message}` : detail.message;
      });
    if (messages.length > 0) return messages.join(' ');
  }
  if (result.code === 413) {
    return 'The document is larger than the 10 MB upload limit. Choose a smaller file.';
  }
  if (result.code === 403 && result.error === 'invalid or missing CSRF token') {
    return 'Your secure session needs to be refreshed. Reload the page and try again.';
  }
  if (!result.code && /failed to fetch|network|load failed|connection/i.test(result.error || '')) {
    return 'Could not reach the verification service. Check your connection and try again.';
  }
  if (result.error && result.error !== 'validation_failed') return result.error;
  return fallback;
}

export const kycApi = {
  async getStatus(): Promise<ApiResult<KycStatusResponse>> {
    const result = await api.get<KycStatusResponse>('/api/kyc/status');
    if (result.ok) return result;
    return { ...result, error: formatKycError(result, 'Failed to load KYC status') };
  },

  /** Upload one ID side. The returned ref is an opaque on-disk filename. */
  async uploadDocument(file: File, side: KycDocumentSide = 'document'): Promise<ApiResult<UploadDocumentResponse>> {
    const validation = validateKycDocumentFile(file);
    if (validation.error) return { ok: false, error: validation.error };

    const form = new FormData();
    form.append('document', validation.file);
    form.append('side', side);
    const result = await api.upload<UploadDocumentResponse>('/api/kyc/document', form);
    if (!result.ok) {
      return { ...result, error: formatKycError(result, 'Document upload failed. Please try again.') };
    }
    if (!result.data?.documentRef) {
      return { ok: false, error: 'The upload completed without a document reference. Please try again.' };
    }
    return result;
  },

  /** Fetch an uploaded document as a blob URL for authenticated display. */
  async fetchDocumentBlobUrl(kycId: string, side: KycDocumentSide = 'front', reason?: string): Promise<ApiResult<string>> {
    const base = config.apiBaseUrl.replace(/\/$/, '');
    const params = new URLSearchParams();
    params.set('side', side);
    if (reason?.trim()) params.set('reason', reason.trim());
    const qs = `?${params.toString()}`;
    try {
      const res = await fetch(`${base}/api/kyc/document/${kycId}${qs}`, { credentials: 'include' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const rawError = data?.error;
        const result: ApiResult = {
          ok: false,
          code: res.status,
          error: typeof rawError === 'string' ? rawError : rawError?.message,
        };
        return { ...result, error: formatKycError(result, 'Failed to load document') };
      }
      const blob = await res.blob();
      return { ok: true, data: URL.createObjectURL(blob) };
    } catch (e) {
      const result: ApiResult = { ok: false, error: (e as Error).message || 'Failed to load document' };
      return { ...result, error: formatKycError(result, 'Failed to load document') };
    }
  },

  async submit(data: KycSubmissionPayload): Promise<ApiResult<SubmitKycResponse>> {
    const result = await api.post<SubmitKycResponse>('/api/kyc/submit', data);
    if (result.ok) return result;
    return { ...result, error: formatKycError(result, 'KYC submission failed. Please try again.') };
  },
};
