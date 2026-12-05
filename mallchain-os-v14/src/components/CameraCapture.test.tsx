import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CameraCapture from './CameraCapture';
import { kycApi } from '../services/kycApi';

vi.mock('../services/kycApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/kycApi')>();
  return { ...actual, kycApi: { uploadDocument: vi.fn() } };
});

const upload = vi.mocked(kycApi.uploadDocument);
const blobFns = ['createObjectURL', 'revokeObjectURL'] as const;
let savedBlobDescriptors: Array<[typeof blobFns[number], PropertyDescriptor | undefined]> = [];
let savedMediaDevices: PropertyDescriptor | undefined;
let savedSecureContext: PropertyDescriptor | undefined;
let savedPlay: PropertyDescriptor | undefined;
let previewCount = 0;
const revoked: string[] = [];

function installBlobUrls() {
  savedBlobDescriptors = blobFns.map(
    (key) => [key, Object.getOwnPropertyDescriptor(URL, key)] as [typeof blobFns[number], PropertyDescriptor | undefined],
  );
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: () => `blob:kyc-preview-${++previewCount}`,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: (url?: string | URL) => { revoked.push(String(url)); },
  });
}

function restoreBlobUrls() {
  for (const [key, descriptor] of savedBlobDescriptors) {
    if (descriptor) Object.defineProperty(URL, key, descriptor);
    else delete (URL as unknown as Record<string, unknown>)[key];
  }
}

function fileInput(container: HTMLElement) {
  const input = container.querySelector<HTMLInputElement>('input[type=file]');
  if (!input) throw new Error('KYC file input was not rendered');
  return input;
}

function pick(container: HTMLElement, file: File) {
  const input = fileInput(container);
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  fireEvent.change(input);
}

function syntheticPng() {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'synthetic-id.png', { type: 'image/png' });
}

beforeEach(() => {
  vi.clearAllMocks();
  previewCount = 0;
  revoked.length = 0;
  installBlobUrls();

  savedMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
  savedSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  savedPlay = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'play');
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
});

afterEach(() => {
  cleanup();
  restoreBlobUrls();
  if (savedMediaDevices) Object.defineProperty(navigator, 'mediaDevices', savedMediaDevices);
  else delete (navigator as unknown as Record<string, unknown>).mediaDevices;
  if (savedSecureContext) Object.defineProperty(window, 'isSecureContext', savedSecureContext);
  else delete (window as unknown as Record<string, unknown>).isSecureContext;
  if (savedPlay) Object.defineProperty(HTMLMediaElement.prototype, 'play', savedPlay);
  else delete (HTMLMediaElement.prototype as unknown as Record<string, unknown>).play;
});

describe('CameraCapture', () => {
  test('attaches the acquired stream only after the video element mounts', async () => {
    const stop = vi.fn();
    // happy-dom's srcObject setter enforces instanceof MediaStream even though
    // its implementation does not provide getTracks(), so add the track API
    // the component uses to this real test-environment stream.
    const stream = new MediaStream();
    Object.defineProperty(stream, 'getTracks', { value: () => [{ stop }] });
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValue(stream);

    render(<CameraCapture side="front" onUploaded={vi.fn()} onClear={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open camera' }));

    const video = await screen.findByLabelText('Live camera preview');
    await waitFor(() => expect(video.srcObject).toBe(stream));
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: false }));
  });

  test('retains a picked image preview, reports upload state, and revokes its object URL', async () => {
    const onUploaded = vi.fn();
    const onUploadingChange = vi.fn();
    upload.mockResolvedValue({ ok: true, data: { ok: true, documentRef: 'u1-synthetic.png' } });
    const { container } = render(
      <CameraCapture side="front" onUploaded={onUploaded} onClear={vi.fn()} onUploadingChange={onUploadingChange} />,
    );

    await act(async () => { pick(container, syntheticPng()); });

    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith('u1-synthetic.png', 'synthetic-id.png'));
    expect(screen.getByAltText('front of ID preview')).toHaveAttribute('src', 'blob:kyc-preview-1');
    expect(onUploadingChange.mock.calls).toEqual([[true], [false]]);
    cleanup();
    expect(revoked).toContain('blob:kyc-preview-1');
  });

  test('keeps a failed selection so the user can retry the same upload', async () => {
    const onUploaded = vi.fn();
    upload
      .mockResolvedValueOnce({ ok: false, error: 'Upload failed. Please try again.' })
      .mockResolvedValueOnce({ ok: true, data: { ok: true, documentRef: 'u1-retry.png' } });
    const { container } = render(<CameraCapture side="back" onUploaded={onUploaded} onClear={vi.fn()} />);

    await act(async () => { pick(container, syntheticPng()); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Upload failed. Please try again.');
    expect(screen.getByAltText('back of ID preview')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Try upload again' }));
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith('u1-retry.png', 'synthetic-id.png'));
    expect(upload).toHaveBeenCalledTimes(2);
  });

  test('shows a safe PDF card instead of trying to render it as an image', async () => {
    upload.mockResolvedValue({ ok: true, data: { ok: true, documentRef: 'u1-synthetic.pdf' } });
    const file = new File(['%PDF-1.7\nsynthetic'], 'synthetic-id.pdf', { type: 'application/pdf' });
    const { container } = render(<CameraCapture side="front" onUploaded={vi.fn()} onClear={vi.fn()} />);

    await act(async () => { pick(container, file); });

    expect(await screen.findByText('PDF selected')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });

  test('explains the secure-context requirement without requesting camera access', async () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    render(<CameraCapture side="front" onUploaded={vi.fn()} onClear={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open camera' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Camera access requires HTTPS (or localhost)');
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Upload image' })).toBeEnabled();
  });
});
