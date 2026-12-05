import { beforeEach, describe, expect, test, vi } from 'vitest';
import { api } from './api';
import { kycApi, validateKycDocumentFile } from './kycApi';

vi.mock('./api', () => ({
  api: { get: vi.fn(), post: vi.fn(), upload: vi.fn() },
}));

const upload = vi.mocked(api.upload);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('KYC document API', () => {
  test('rejects unsupported and empty files before starting a request', () => {
    expect(validateKycDocumentFile(new File(['x'], 'id.txt', { type: 'text/plain' }))).toEqual({
      error: 'Unsupported format. Choose a PNG, JPG, or PDF file.',
    });
    expect(validateKycDocumentFile(new File([], 'id.png', { type: 'image/png' }))).toEqual({
      error: 'The selected file is empty. Choose a PNG, JPG, or PDF file.',
    });
    expect(upload).not.toHaveBeenCalled();
  });

  test('normalizes a mobile JPEG alias and uses the shared multipart client', async () => {
    upload.mockResolvedValue({ ok: true, data: { ok: true, documentRef: 'u1-id.jpg' } });
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'id.jpg', { type: 'image/jpg' });

    const result = await kycApi.uploadDocument(file, 'front');

    expect(result).toEqual({ ok: true, data: { ok: true, documentRef: 'u1-id.jpg' } });
    expect(upload).toHaveBeenCalledWith('/api/kyc/document', expect.any(FormData));
    const form = upload.mock.calls[0][1] as FormData;
    expect(form.get('side')).toBe('front');
    const sent = form.get('document') as File;
    expect(sent.name).toBe('id.jpg');
    expect(sent.type).toBe('image/jpeg');
  });

  test('surfaces the upload limit as an actionable message', async () => {
    upload.mockResolvedValue({ ok: false, code: 413, error: 'The document is larger than the 10 MB upload limit.' });
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'id.png', { type: 'image/png' });

    const result = await kycApi.uploadDocument(file, 'back');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('The document is larger than the 10 MB upload limit. Choose a smaller file.');
  });

  test('does not report success when the server omits the document reference', async () => {
    upload.mockResolvedValue({ ok: true, data: { ok: true } });
    const file = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'id.pdf', { type: 'application/pdf' });

    const result = await kycApi.uploadDocument(file);

    expect(result).toEqual({
      ok: false,
      error: 'The upload completed without a document reference. Please try again.',
    });
  });

  test('accepts a phone photo whose picker reported no or a generic MIME', () => {
    const generic = validateKycDocumentFile(
      new File([new Uint8Array([1])], 'front.jpg', { type: 'application/octet-stream' }),
    );
    expect(generic.file?.type).toBe('image/jpeg');
    expect(generic.file?.name).toBe('front.jpg');

    const noType = validateKycDocumentFile(new File([new Uint8Array([1])], 'back.png'));
    expect(noType.file?.type).toBe('image/png');
  });

  test('accepts WebP and HEIC so they can be converted before upload', () => {
    expect(
      validateKycDocumentFile(new File([new Uint8Array([1])], 'cam.webp', { type: 'image/webp' })).file?.type,
    ).toBe('image/webp');
    expect(
      validateKycDocumentFile(new File([new Uint8Array([1])], 'cam.heic', { type: 'image/heic' })).file?.type,
    ).toBe('image/heic');
  });

  test('still rejects a concrete unsupported image type even with a .jpg name', () => {
    expect(
      validateKycDocumentFile(new File([new Uint8Array([1])], 'anim.gif', { type: 'image/gif' })),
    ).toEqual({ error: 'Unsupported format. Choose a PNG, JPG, or PDF file.' });
  });

  test('sends a generic-MIME JPEG as image/jpeg', async () => {
    upload.mockResolvedValue({ ok: true, data: { ok: true, documentRef: 'u1-front.jpg' } });
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'front.jpg', { type: 'application/octet-stream' });

    const result = await kycApi.uploadDocument(file, 'front');

    expect(result.ok).toBe(true);
    const form = upload.mock.calls[0][1] as FormData;
    const sent = form.get('document') as File;
    expect(sent.type).toBe('image/jpeg');
  });
});
