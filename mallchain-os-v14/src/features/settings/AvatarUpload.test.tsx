import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { AvatarPicker } from './AvatarUpload';
import { api } from '../../services/api';

// The picker posts the file through `api.upload` — the same client every other
// mutating call in the app uses, because it is the layer that prefixes
// config.apiBaseUrl and attaches X-CSRF-Token — and then re-reads the account
// through `api.get`, so both halves are driven from here.
//
// This used to stub global fetch instead, which is how the bug survived its own
// test suite: the component called `fetch('/api/upload/avatar')` by hand,
// sending no CSRF token and, in the production bundle, hitting the page origin
// rather than the API. Every test passed while real users got a 403. Asserting
// the client call is the regression guard; see the "no raw fetch" test below.
vi.mock('../../services/api', () => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), upload: vi.fn() },
}));

const readMe = vi.mocked(api.get);
const upload = vi.mocked(api.upload);

const UPLOAD = '/api/upload/avatar';
const STORED = '/uploads/avatars/abc-1700000000000-me.png';

let rawFetch: ReturnType<typeof vi.fn>;
let previewCount = 0;
const revoked: string[] = [];

function makeFile(name: string, type: string, bytes = 64) {
  return new File([new Uint8Array(bytes)], name, { type });
}

/** The hidden input the picture button opens. */
function fileInput(container: HTMLElement) {
  const input = container.querySelector<HTMLInputElement>('input[type=file]');
  if (!input) throw new Error('no file input rendered');
  return input;
}

function pick(container: HTMLElement, file: File) {
  const input = fileInput(container);
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  fireEvent.change(input);
}

const shownImage = () => document.querySelector<HTMLImageElement>('.ps-avatar-stage img');

/** The picker's own contract, exercised the way the page uses it: it reports
 *  the stored path upward and renders whatever it is given back. */
function Harness() {
  const [stored, setStored] = useState<string | null>(null);
  return (
    <div>
      <AvatarPicker storedUrl={stored} name="Ada" initial="A" onStored={setStored} />
      <span data-testid="kept">{stored ?? 'none'}</span>
    </div>
  );
}

const releaseInto = (fn: () => void) => act(async () => { fn(); });

/** Picking a file starts a promise chain that updates state when it settles;
 *  doing it inside act keeps the whole chain — not just the click — in scope. */
const pickAndSettle = async (container: HTMLElement, file: File) => {
  await act(async () => { pick(container, file); });
};

/** The upload endpoint answering 200 with the stored path, as
 *  backend/src/controllers/uploadController.js does. */
function uploadOk(url = STORED) {
  upload.mockResolvedValueOnce({
    ok: true,
    data: { ok: true, url, filename: url.split('/').pop(), size: 64 },
  } as never);
}

/** HTTP refusal: the api client surfaces the status as `code`, multer's or the
 *  controller's own text as `error`. */
function uploadRefused(code: number, error: string) {
  upload.mockResolvedValueOnce({ ok: false, code, error } as never);
}

/** The request never landed — no status at all, which is how the picker tells a
 *  dead connection apart from a rejected file. */
function uploadUnreachable() {
  upload.mockResolvedValueOnce({ ok: false, error: 'Failed to fetch' } as never);
}

function meAnswers(avatarUrl: string | null, ok = true) {
  readMe.mockResolvedValue(ok
    ? { ok: true, data: { user: { avatarUrl } } } as never
    : { ok: false, error: 'session expired' } as never);
}

const alertText = () => screen.getByRole('alert').textContent ?? '';

// happy-dom does not necessarily define these on URL, so they are installed by
// descriptor and put back exactly as they were rather than through a spy that
// would have to assume they exist first.
const blobFns = ['createObjectURL', 'revokeObjectURL'] as const;
let savedDescriptors: Array<[typeof blobFns[number], PropertyDescriptor | undefined]> = [];

function installBlobUrls() {
  savedDescriptors = blobFns.map(
    (k) => [k, Object.getOwnPropertyDescriptor(URL, k)] as [typeof blobFns[number], PropertyDescriptor | undefined],
  );
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true, writable: true,
    value: () => `blob:preview-${++previewCount}`,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true, writable: true,
    value: (u?: string | URL) => { revoked.push(String(u)); },
  });
}

function restoreBlobUrls() {
  for (const [k, d] of savedDescriptors) {
    if (d) Object.defineProperty(URL, k, d);
    else delete (URL as unknown as Record<string, unknown>)[k];
  }
}

describe('AvatarPicker', () => {
  beforeEach(() => {
    // global fetch is stubbed with a recorder, not as the transport: the
    // picker must not reach it directly. See 'no request goes out through a
    // hand-rolled fetch' below.
    rawFetch = vi.fn();
    vi.stubGlobal('fetch', rawFetch);
    previewCount = 0;
    revoked.length = 0;
    installBlobUrls();
    meAnswers(STORED);
  });

  afterEach(() => {
    cleanup();
    restoreBlobUrls();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  test('with no picture on the account it shows initials, not a broken image', () => {
    render(<AvatarPicker storedUrl={null} name="Ada Omollo" initial="A" onStored={vi.fn()} />);
    expect(shownImage()).toBeNull();
    expect(screen.getByText('AO')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Upload a profile picture' })).toBeTruthy();
  });

  test('a stored path is rendered through the api prefix, not against the page origin', () => {
    render(<AvatarPicker storedUrl={STORED} name="Ada" initial="A" onStored={vi.fn()} />);
    expect(shownImage()?.getAttribute('src')).toBe(`/api${STORED}`);
  });

  test('a stored path whose bytes do not load shows initials and admits it', () => {
    render(<AvatarPicker storedUrl={STORED} name="Ada" initial="A" onStored={vi.fn()} />);
    const img = shownImage();
    if (!img) throw new Error('no stored picture rendered');
    fireEvent.error(img);

    expect(shownImage()).toBeNull();
    expect(screen.getByText('A')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/could not be loaded/);
  });

  test('the picked file previews locally and only then posts', async () => {
    let release: (() => void) | null = null;
    upload.mockReturnValue(new Promise((r) => {
      release = () => r({ ok: true, data: { ok: true, url: STORED } } as never);
    }));
    // Controlled the way ProfileCard has it: the picker never keeps the stored
    // path itself, it hands it up and renders whatever comes back down.
    const { container } = render(<Harness />);

    pick(container, makeFile('me.png', 'image/png'));

    // While the upload is in flight what is on screen is the local blob, and
    // the control says so instead of pretending the picture is already saved.
    await vi.waitFor(() => expect(shownImage()?.getAttribute('src')).toBe('blob:preview-1'));
    expect(screen.getAllByText('Uploading…').length).toBeGreaterThan(0);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toBe(UPLOAD);
    const form = upload.mock.calls[0][1] as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get('file') as File).name).toBe('me.png');

    await releaseInto(() => { release?.(); });
    await vi.waitFor(() => expect(screen.getByText('Your picture is up. It shows in the menu bar and on your profile.')).toBeTruthy());
    // The blob is given back; what renders now is the path the page was told.
    expect(revoked).toContain('blob:preview-1');
    expect(screen.getByTestId('kept').textContent).toBe(STORED);
    expect(shownImage()?.getAttribute('src')).toBe(`/api${STORED}`);
  });

  test('the file is only called saved once the account record shows it', async () => {
    const onStored = vi.fn();
    uploadOk();
    meAnswers(STORED);
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={onStored} />);

    await pickAndSettle(container, makeFile('me.png', 'image/png'));

    await vi.waitFor(() => expect(readMe).toHaveBeenCalledWith('/api/auth/me'));
    expect(onStored).toHaveBeenCalledWith(STORED);
    expect(screen.getByRole('status').textContent).toMatch(/picture is up/);
  });

  test('a file that uploads but never lands on the account is a failure, not a picture', async () => {
    const onStored = vi.fn();
    uploadOk('/uploads/avatars/abc-1-me.png');
    meAnswers(null);
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={onStored} />);

    await pickAndSettle(container, makeFile('me.png', 'image/png'));

    await vi.waitFor(() => expect(alertText()).toMatch(/still shows no picture/));
    expect(onStored).not.toHaveBeenCalled();
    // and the local preview does not stay behind posing as the account's picture
    expect(revoked).toContain('blob:preview-1');
    expect(shownImage()).toBeNull();
  });

  test('the server’s own reason is shown when it refuses the file', async () => {
    uploadRefused(413, 'Avatar image must be 2MB or smaller');
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={vi.fn()} />);

    await pickAndSettle(container, makeFile('big.png', 'image/png', 1024));

    await vi.waitFor(() => expect(alertText()).toBe('Avatar image must be 2MB or smaller'));
    expect(readMe).not.toHaveBeenCalled();
  });

  test('no request goes out through a hand-rolled fetch', async () => {
    // The exact regression: a direct fetch() skips the api client's CSRF header
    // and its API-origin prefix, so the backend answers 403 in dev and the
    // request 404s in the production bundle — while a suite that stubbed global
    // fetch stayed green. Anything sent here means the transport moved back out
    // from under services/api.ts, where those two headers belong.
    uploadOk();
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={vi.fn()} />);

    await pickAndSettle(container, makeFile('me.png', 'image/png'));

    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(rawFetch).not.toHaveBeenCalled();
  });

  test('a CSRF refusal is reported as a refusal, not as a saved picture', async () => {
    // The client retries a stale token once; when it still comes back 403 the
    // picker must not fall through to the account re-read.
    uploadRefused(403, 'invalid or missing CSRF token');
    const onStored = vi.fn();
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={onStored} />);

    await pickAndSettle(container, makeFile('me.png', 'image/png'));

    await vi.waitFor(() => expect(alertText()).toBe('invalid or missing CSRF token'));
    expect(onStored).not.toHaveBeenCalled();
    expect(readMe).not.toHaveBeenCalled();
    expect(shownImage()).toBeNull();
  });

  test('an upload the server accepted without a path is a failure', async () => {
    upload.mockResolvedValueOnce({ ok: true, data: {} } as never);
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={vi.fn()} />);

    await pickAndSettle(container, makeFile('me.png', 'image/png'));

    await vi.waitFor(() => expect(alertText()).toMatch(/gave back no picture path/));
    expect(readMe).not.toHaveBeenCalled();
  });

  test('an oversized or wrongly-typed file never reaches the server, and gives its preview back', async () => {
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={vi.fn()} />);

    pick(container, makeFile('huge.png', 'image/png', 2 * 1024 * 1024 + 1));
    await vi.waitFor(() => expect(alertText()).toMatch(/Too large/));
    expect(shownImage()).toBeNull();

    pick(container, makeFile('sticker.gif', 'image/gif'));
    await vi.waitFor(() => expect(alertText()).toMatch(/not accepted/));
    expect(shownImage()).toBeNull();

    expect(upload).not.toHaveBeenCalled();
    expect(revoked).toEqual(['blob:preview-1', 'blob:preview-2']);
  });

  test('a dropped file takes the same path as a picked one', async () => {
    uploadOk();
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={vi.fn()} />);
    const stage = container.querySelector<HTMLElement>('.ps-avatar-stage');
    if (!stage) throw new Error('no drop stage rendered');

    await act(async () => {
      fireEvent.drop(stage, { dataTransfer: { files: [makeFile('drop.png', 'image/png')] } });
    });

    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    const form = upload.mock.calls[0][1] as FormData;
    expect((form.get('file') as File).name).toBe('drop.png');
  });

  test('leaving the page while a preview is pending gives the blob back', () => {
    upload.mockReturnValue(new Promise(() => {}));
    const { container, unmount } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={vi.fn()} />);
    pick(container, makeFile('me.png', 'image/png'));
    unmount();
    expect(revoked).toContain('blob:preview-1');
  });

  test('no answer at all says nothing was saved', async () => {
    uploadUnreachable();
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={vi.fn()} />);

    await pickAndSettle(container, makeFile('me.png', 'image/png'));

    await vi.waitFor(() => expect(alertText()).toMatch(/Could not reach the server, so nothing was saved/));
  });

  test('when the account cannot be re-read the upload response is what shows', async () => {
    const onStored = vi.fn();
    uploadOk();
    readMe.mockResolvedValue({ ok: false, error: 'session expired' } as never);
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={onStored} />);

    await pickAndSettle(container, makeFile('me.png', 'image/png'));

    await vi.waitFor(() => expect(onStored).toHaveBeenCalledWith(STORED));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a picture the account stored under another name is reported, not hidden', async () => {
    const onStored = vi.fn();
    uploadOk('/uploads/avatars/abc-1-new.png');
    meAnswers('/uploads/avatars/abc-0-older.png');
    const { container } = render(<AvatarPicker storedUrl={null} name="Ada" initial="A" onStored={onStored} />);

    await pickAndSettle(container, makeFile('me.png', 'image/png'));

    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Saved as/));
    // what the page is told is the value the record holds, not the one just sent
    expect(onStored).toHaveBeenCalledWith('/uploads/avatars/abc-0-older.png');
  });
});
