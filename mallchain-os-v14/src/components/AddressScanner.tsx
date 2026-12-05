/**
 * Scan a wallet QR instead of typing the address.
 *
 * The receive side already publishes a scannable code, but until now the only
 * way to consume one was to read the address off the other screen and type it
 * into the recipient field. This opens the camera, decodes frames continuously
 * with jsQR (dynamically imported so the scanner's cost stays with the people
 * who use it) and hands the parsed recipient back to the caller.
 *
 * Two shapes are accepted, because two shapes exist in the wild: the app's own
 * session link (`…#/wallet/send?to=mall1…&amount=…`) and a bare bech32 address.
 * Anything else keeps the camera running and says so — a QR that is not a
 * wallet is a wrong-code notice, not a dead scanner.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Camera, CheckCircle2, Upload, QrCode } from 'lucide-react';
import { isValidMallAddress } from '../services/wallet';
import { Modal } from './ui';

export interface ScannedWallet {
  address: string;
  /** Stated amount carried by a receive-session code, when it has one. */
  amount: string | null;
  /** One-time receive-code token, when the payload carries &scan=<token>.
   *  A claim handle, not a secret: the first account to spend it wins. */
  scanToken: string | null;
}

const ADDRESS_SOURCE = 'mall1[a-z0-9]{38,58}';
const BARE_ADDRESS_RE = new RegExp(`(${ADDRESS_SOURCE})`, 'i');
const LINK_TO_RE = new RegExp(`[?&]to=(${ADDRESS_SOURCE})`, 'i');
const LINK_AMOUNT_RE = /[?&]amount=([0-9]+(?:\.[0-9]+)?)/;
const LINK_SCAN_RE = /[?&]scan=([0-9a-f]{24})/i;

/**
 * Turn raw QR text into a recipient. The amount is only trusted as a
 * pre-fill: the receiver's live session — not the code — is what makes the
 * backend reject a deviating send, so a stale printed amount must never be
 * treated as an enforced figure here. A one-time code's token rides along so
 * the send page can spend it (first scanner wins) before pre-filling.
 */
export function parseWalletQr(raw: string): ScannedWallet | null {
  const text = (raw || '').trim();
  if (!text) return null;
  const address = (text.match(LINK_TO_RE)?.[1] ?? text.match(BARE_ADDRESS_RE)?.[1] ?? '').toLowerCase();
  if (!address || !isValidMallAddress(address)) return null;
  return {
    address,
    amount: text.match(LINK_AMOUNT_RE)?.[1] ?? null,
    scanToken: text.match(LINK_SCAN_RE)?.[1]?.toLowerCase() ?? null,
  };
}

type Decoder = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' },
) => { data: string } | null;

/** Longest edge fed to the decoder — full-sensor frames cost 4× for no gain. */
const SCAN_MAX_WIDTH = 640;
/** ms between decode attempts. ~8/s tracks a hand-held code without pegging a core. */
const SCAN_INTERVAL_MS = 120;

async function loadDecoder(): Promise<Decoder> {
  const mod = await import('jsqr');
  const candidate = (mod as { default?: unknown }).default ?? mod;
  if (typeof candidate !== 'function') throw new Error('jsqr exported no decoder');
  return candidate as Decoder;
}

function cameraFailure(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera access was denied. Allow camera permission in your browser settings and try again, or type the address instead.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera was found on this device. Take a photo of the code on another device and upload it, or type the address.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'The camera is in use by another app. Close it and try again, or upload a photo of the code.';
  }
  if (name === 'OverconstrainedError') {
    return 'This camera cannot provide the requested view. Try again, or upload a photo of the code.';
  }
  if (name === 'AbortError') {
    return 'Camera startup was interrupted. Try again, or type the address.';
  }
  return 'The camera could not start. Try again, upload a photo of the code, or type the address.';
}

/** Decode a still image of a code — the fallback when no camera is usable. */
async function decodeImageFile(file: File, decode: Decoder): Promise<ScannedWallet | null> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await (image.decode
      ? image.decode()
      : new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('image load failed'));
      }));
    if (!image.naturalWidth || !image.naturalHeight) return null;
    const scale = Math.min(1, SCAN_MAX_WIDTH / image.naturalWidth);
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0, width, height);
    const frame = context.getImageData(0, 0, width, height);
    const result = decode(frame.data, width, height, { inversionAttempts: 'attemptBoth' });
    return result?.data ? parseWalletQr(result.data) : null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface AddressScannerProps {
  open: boolean;
  onClose: () => void;
  onScanned: (wallet: ScannedWallet) => void;
}

export default function AddressScanner({ open, onClose, onScanned }: AddressScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanIdRef = useRef(0);
  const onScannedRef = useRef(onScanned);
  onScannedRef.current = onScanned;

  const [live, setLive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unrecognized, setUnrecognized] = useState(false);
  const [busyImage, setBusyImage] = useState(false);

  const releaseStream = useCallback(() => {
    const current = streamRef.current;
    streamRef.current = null;
    current?.getTracks().forEach((track) => track.stop());
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  useEffect(() => {
    if (!open) {
      setLive(false);
      setError(null);
      setUnrecognized(false);
      return;
    }
    const scanId = ++scanIdRef.current;
    setError(null);
    setUnrecognized(false);
    setLive(false);

    let raf = 0;
    let lastAttempt = 0;
    const stopLoop = () => {
      window.cancelAnimationFrame(raf);
      raf = 0;
    };
    const alive = () => scanId === scanIdRef.current;

    const run = async () => {
      if (window.isSecureContext === false) {
        setError('Scanning needs HTTPS (or localhost). Open Mallchain securely, or type the address.');
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('This browser cannot open a camera for scanning. Upload a photo of the code, or type the address.');
        return;
      }

      let decode: Decoder;
      try {
        decode = await loadDecoder();
      } catch {
        setError('The code reader could not load. Check your connection and try again, or type the address.');
        return;
      }
      if (!alive()) return;

      let acquired: MediaStream;
      try {
        acquired = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch (cameraError) {
        if (alive()) setError(cameraFailure(cameraError));
        return;
      }
      if (!alive()) {
        acquired.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = acquired;

      const video = videoRef.current;
      if (!video) {
        releaseStream();
        setError('The camera preview could not start. Try again, or type the address.');
        return;
      }
      video.srcObject = acquired;
      try {
        await video.play();
      } catch {
        // Autoplay rejection still leaves frames readable once the element has
        // data; do not turn it into a fatal error the user cannot act on.
      }
      if (!alive()) return;
      setLive(true);

      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true });

      const tick = (now: number) => {
        if (!alive()) return;
        raf = window.requestAnimationFrame(tick);
        if (now - lastAttempt < SCAN_INTERVAL_MS) return;
        const ready = videoRef.current;
        if (!ready || ready.readyState < 2 || !ready.videoWidth || !ready.videoHeight) return;
        lastAttempt = now;
        if (!context) {
          stopLoop();
          setError('This browser cannot read camera frames. Upload a photo of the code, or type the address.');
          return;
        }
        const scale = Math.min(1, SCAN_MAX_WIDTH / ready.videoWidth);
        const width = Math.max(1, Math.round(ready.videoWidth * scale));
        const height = Math.max(1, Math.round(ready.videoHeight * scale));
        canvas.width = width;
        canvas.height = height;
        try {
          context.drawImage(ready, 0, 0, width, height);
        } catch {
          return;
        }
        let frame: ImageData;
        try {
          frame = context.getImageData(0, 0, width, height);
        } catch {
          stopLoop();
          releaseStream();
          setLive(false);
          setError('The camera image could not be read. Try again, or type the address.');
          return;
        }
        const result = decode(frame.data, width, height, { inversionAttempts: 'attemptBoth' });
        if (!result?.data) return;
        const parsed = parseWalletQr(result.data);
        if (!parsed) {
          setUnrecognized(true);
          return;
        }
        stopLoop();
        releaseStream();
        setLive(false);
        setUnrecognized(false);
        onScannedRef.current(parsed);
      };
      raf = window.requestAnimationFrame(tick);
    };

    void run();
    return () => {
      scanIdRef.current += 1;
      stopLoop();
      releaseStream();
    };
  }, [open, releaseStream]);

  const handleImage = async (file: File | null) => {
    if (!file) return;
    setBusyImage(true);
    setError(null);
    setUnrecognized(false);
    try {
      const decode = await loadDecoder();
      const parsed = await decodeImageFile(file, decode);
      if (!parsed) {
        setUnrecognized(true);
        return;
      }
      scanIdRef.current += 1;
      releaseStream();
      setLive(false);
      onScanned(parsed);
    } catch {
      setError('That image could not be read. Try a sharper photo of the code, or type the address.');
    } finally {
      setBusyImage(false);
    }
  };

  const close = () => {
    scanIdRef.current += 1;
    releaseStream();
    setLive(false);
    onClose();
  };

  return (
    <Modal title="Scan a wallet code" onClose={close}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p className="tiny muted" style={{ margin: 0, lineHeight: 1.5 }}>
          Point the camera at the other person&apos;s receive code. It loads their address — and the amount they
          asked for, if they stated one — into the send form. Nothing is sent until you confirm and unlock.
        </p>

        {error ? (
          <div
            role="alert"
            style={{
              display: 'flex', gap: 8, alignItems: 'flex-start', padding: 12, borderRadius: 10,
              background: 'rgba(193, 88, 77, 0.08)', border: '1px solid rgba(193, 88, 77, 0.35)',
              color: 'var(--red-2)', fontSize: 13, lineHeight: 1.5,
            }}
          >
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{error}</span>
          </div>
        ) : (
          <div
            style={{
              position: 'relative', borderRadius: 12, overflow: 'hidden', background: 'rgba(0,0,0,0.35)',
              aspectRatio: '4 / 3', display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              aria-label="Camera preview for scanning a wallet code"
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
            />
            {live && (
              <div
                aria-hidden="true"
                style={{
                  position: 'relative', width: '62%', aspectRatio: '1 / 1', borderRadius: 14,
                  border: '2px solid rgba(34, 211, 238, 0.85)', boxShadow: '0 0 0 100vmax rgba(0,0,0,0.28)',
                }}
              />
            )}
            {!live && !busyImage && (
              <div style={{ position: 'relative', textAlign: 'center', color: 'var(--txt-3)', fontSize: 13, padding: 16 }}>
                <Camera size={26} style={{ marginBottom: 8 }} />
                <div>Starting the camera…</div>
              </div>
            )}
            {busyImage && (
              <div style={{ position: 'relative', textAlign: 'center', color: 'var(--txt-2)', fontSize: 13, padding: 16 }}>
                <QrCode size={26} style={{ marginBottom: 8 }} />
                <div>Reading the image…</div>
              </div>
            )}
          </div>
        )}

        {unrecognized && !error && (
          <div className="hint" style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
            <AlertTriangle size={12} style={{ color: 'var(--gold)', flexShrink: 0, marginTop: 2 }} />
            <span>
              That code is not a Mallchain wallet address. Keep it inside the frame, or upload a sharper photo —
              you can still type the address instead.
            </span>
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => fileInputRef.current?.click()} disabled={busyImage}>
            <Upload size={13} /> Upload a photo of the code
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={close}>
            Type the address
          </button>
          <span className="tiny muted" style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <CheckCircle2 size={11} style={{ color: 'var(--green-2)' }} /> Reviewed before sending
          </span>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          aria-label="Upload an image of a wallet code"
          style={{ display: 'none' }}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0] ?? null;
            event.currentTarget.value = '';
            void handleImage(file);
          }}
        />
      </div>
    </Modal>
  );
}
