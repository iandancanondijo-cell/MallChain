/**
 * KYC API contract. Multipart uploads deliberately go through the shared API
 * client so cookie auth, CSRF refresh-and-retry, 401 handling, and FormData
 * boundary behavior stay identical to every other mutating request.
 */
import { config } from './config';
import { api, type ApiResult } from './api';
import type { KycServerVerdict } from './kycVerdict';

export const KYC_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Types the server accepts directly. */
export const KYC_DOCUMENT_TYPES = ['image/png', 'image/jpeg', 'application/pdf'] as const;
export type KycDocumentType = (typeof KYC_DOCUMENT_TYPES)[number];
/** Phone-camera formats we decode and re-encode to JPEG on this device. */
export const KYC_CONVERTIBLE_TYPES = ['image/webp', 'image/heic', 'image/heif'] as const;
export const KYC_DOCUMENT_ACCEPT = [...KYC_DOCUMENT_TYPES, ...KYC_CONVERTIBLE_TYPES].join(',');
export type KycDocumentSide = 'front' | 'back' | 'document';

export interface UploadDocumentResponse {
  ok: boolean;
  documentRef: string;
}

export interface SubmitKycResponse {
  success: boolean;
  kycId: string;
  status: 'pending';
  riskLevel: 'low' | 'medium' | 'high';
}

export type KycDocumentValidation =
  | { file: File; error?: never }
  | { file?: never; error: string };

const MIME_ALIASES: Record<string, KycDocumentType> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'application/x-pdf': 'application/pdf',
};

const EXTENSION_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  pdf: 'application/pdf',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
};

// Some Android/iOS pickers report a generic or empty type instead of the real
// one. Only for these ambiguous values is the filename extension trusted.
const GENERIC_MIME_TYPES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/x-octet-stream',
  'application/unknown',
  'application/x-unknown',
]);

function isAcceptedType(type: string): boolean {
  return (KYC_DOCUMENT_TYPES as readonly string[]).includes(type);
}

function isConvertibleType(type: string): boolean {
  return (KYC_CONVERTIBLE_TYPES as readonly string[]).includes(type);
}

/**
 * Client-side guard for fast, specific feedback. This is not a security
 * boundary: the server repeats size/MIME checks and validates byte signatures.
 */
export function validateKycDocumentFile(file: File): KycDocumentValidation {
  const declared = (file.type || '').toLowerCase();
  const extension = file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() : undefined;

  let normalized: string | undefined;
  const aliased = declared ? MIME_ALIASES[declared] || declared : undefined;
  if (aliased && (isAcceptedType(aliased) || isConvertibleType(aliased))) {
    normalized = aliased;
  } else if ((!declared || GENERIC_MIME_TYPES.has(declared)) && extension && EXTENSION_TYPES[extension]) {
    normalized = EXTENSION_TYPES[extension];
  }

  if (!normalized) {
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
 * Decodes an image the browser supports (WebP everywhere, HEIC on Safari) and
 * re-encodes it to JPEG so the server receives an accepted byte signature.
 */
async function convertImageToJpeg(file: File): Promise<File | null> {
  let source: CanvasImageSource | null = null;
  let width = 0;
  let height = 0;
  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file);
      source = bitmap;
      width = bitmap.width;
      height = bitmap.height;
    } else {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('image decode failed'));
          el.src = url;
        });
        source = img;
        width = img.naturalWidth;
        height = img.naturalHeight;
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    if (!source || !width || !height) return null;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, width, height);

    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((result) => resolve(result), 'image/jpeg', 0.92);
      } catch {
        resolve(null);
      }
    });
    if (!blob) return null;

    const base = file.name.replace(/\.[^.]+$/, '') || 'kyc-document';
    return new File([blob], `${base}.jpg`, { type: 'image/jpeg', lastModified: file.lastModified });
  } catch {
    return null;
  } finally {
    if (source && typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
      source.close();
    }
  }
}

/**
 * Validates a picked file and, when it is a phone-camera format the server does
 * not take directly, returns the JPEG the browser re-encoded it to.
 */
export async function normalizeKycDocumentForUpload(file: File): Promise<KycDocumentValidation> {
  const validation = validateKycDocumentFile(file);
  if (!validation.file) return validation;
  const candidate = validation.file;
  if (isAcceptedType(candidate.type)) return { file: candidate };
  if (!isConvertibleType(candidate.type)) {
    return { error: 'Unsupported format. Choose a PNG, JPG, or PDF file.' };
  }
  const jpeg = await convertImageToJpeg(candidate);
  if (!jpeg) {
    return {
      error: 'That photo format could not be prepared for upload. Choose a JPG or PNG image, or a PDF.',
    };
  }
  return { file: jpeg };
}

export interface KycStatusResponse {
  /** 'draft' = only wizard progress saved via PATCH /kyc/draft, nothing submitted yet */
  status: 'not_submitted' | 'draft' | 'pending' | 'approved' | 'rejected' | 'review';
  /**
   * The account's verification verdict, published by the server
   * (backend/src/middleware/requireKyc.js) — see services/kycVerdict.ts. This
   * is what decides whether a wallet may be linked, so nothing in the client
   * should re-derive it from `status` + `kycLevel` + `reviewedAt`; `status`
   * stays for the KYC wizard, which shows the document's own state.
   */
  verdict?: KycServerVerdict;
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
    const normalized = await normalizeKycDocumentForUpload(file);
    if (!normalized.file) return { ok: false, error: normalized.error };

    const form = new FormData();
    form.append('document', normalized.file);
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

  /** Fetches an uploaded document as a blob URL for display (auth-gated, not a public link).
   *  side defaults to 'front'. Pass 'back' / 'document' for the other side. */
  async fetchDocumentBlobUrl(kycId: string, side: 'front' | 'back' | 'document' = 'front', reason?: string): Promise<ApiResult<string>> {
    const base = config.apiBaseUrl.replace(/\/$/, '');
    const params = new URLSearchParams();
    params.set('side', side);
    if (reason?.trim()) params.set('reason', reason.trim());
    const qs = `?${params.toString()}`;
    try {
      const res = await fetch(`${base}/api/kyc/document/${kycId}${qs}`, { credentials: 'include' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        // Backend returns AppError as {error: {code, message, statusCode, ...}} or flat {error: "message"}
        const rawError = data?.error;
        const result: ApiResult<string> = {
          ok: false,
          code: res.status,
          error: typeof rawError === 'string' ? rawError : rawError?.message,
        };
        return { ...result, error: formatKycError(result, 'Failed to load document') };
      }
      const blob = await res.blob();
      return { ok: true, data: URL.createObjectURL(blob) };
    } catch (e) {
      const result: ApiResult<string> = { ok: false, error: (e as Error).message || 'Failed to load document' };
      return { ...result, error: formatKycError(result, 'Failed to load document') };
    }
  },

  async submit(data: Record<string, unknown>): Promise<ApiResult<SubmitKycResponse>> {
    const result = await api.post<SubmitKycResponse>('/api/kyc/submit', data);
    if (result.ok) return result;
    return { ...result, error: formatKycError(result, 'KYC submission failed. Please try again.') };
  },
};
