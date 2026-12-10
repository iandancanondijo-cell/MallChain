/**
 * One-shot KYC document capture/upload widget.
 *
 * The video is rendered before the acquired MediaStream is attached by an
 * effect. Attaching it inside getUserMedia's continuation used to run while
 * videoRef.current was still null, leaving a permanently blank preview.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, Check, FileText, RefreshCw, Upload, X } from 'lucide-react';
import {
  KYC_DOCUMENT_ACCEPT,
  kycApi,
  validateKycDocumentFile,
} from '../services/kycApi';
import './CameraCapture.css';

type CaptureMode = 'idle' | 'requesting' | 'streaming' | 'ready';

export interface CameraCaptureProps {
  side: 'front' | 'back';
  /** Existing server ref (for a resumed draft or a successful upload). */
  documentRef?: string;
  /** Display-only filename persisted by the parent wizard. */
  fileName?: string;
  hint?: string;
  /** Parent-level validation message, e.g. "Back of ID is required". */
  error?: string;
  disabled?: boolean;
  onUploaded: (documentRef: string, fileName: string) => void;
  onClear: () => void;
  /** Lets the wizard block Continue while this side is uploading. */
  onUploadingChange?: (uploading: boolean) => void;
}

function todayStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

function cameraFailure(error: unknown): { message: string; permissionDenied: boolean } {
  const name = (error as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return {
      permissionDenied: true,
      message: 'Camera access was denied. Allow camera permission in your browser settings and try again, or choose a saved photo.',
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return { permissionDenied: false, message: 'No camera was found on this device. Choose a saved photo or scan instead.' };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return { permissionDenied: false, message: 'The camera is in use by another app or could not start. Close the other app and retry, or choose a saved photo.' };
  }
  if (name === 'OverconstrainedError') {
    return { permissionDenied: false, message: 'The camera does not support the requested settings. Try again, or choose a saved photo.' };
  }
  if (name === 'AbortError') {
    return { permissionDenied: false, message: 'Camera startup was interrupted. Try again, or choose a saved photo.' };
  }
  return { permissionDenied: false, message: 'The camera could not start. Try again, or choose a saved photo or scan.' };
}

export default function CameraCapture({
  side,
  documentRef,
  fileName,
  hint,
  error,
  disabled,
  onUploaded,
  onClear,
  onUploadingChange,
}: CameraCaptureProps) {
  const [mode, setMode] = useState<CaptureMode>(documentRef ? 'ready' : 'idle');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [uploading, setUploading] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraAttemptRef = useRef(0);
  const uploadRequestRef = useRef(0);
  const mountedRef = useRef(false);
  const uploadingRef = useRef(false);
  const onUploadingChangeRef = useRef(onUploadingChange);
  onUploadingChangeRef.current = onUploadingChange;

  const detachStream = useCallback(() => {
    const current = streamRef.current;
    streamRef.current = null;
    current?.getTracks().forEach((track) => track.stop());
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const stopStream = useCallback(() => {
    detachStream();
    setStream(null);
  }, [detachStream]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cameraAttemptRef.current += 1;
      uploadRequestRef.current += 1;
      detachStream();
      if (uploadingRef.current) onUploadingChangeRef.current?.(false);
    };
  }, [detachStream]);

  useEffect(() => {
    if (mode !== 'streaming' && mode !== 'requesting') stopStream();
  }, [mode, stopStream]);

  // This effect runs only after the conditionally-rendered <video> mounts.
  // That ordering is the fix for the blank live preview.
  useEffect(() => {
    if (mode !== 'streaming' || !stream) return;
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = stream;
    try {
      void video.play()?.catch(() => {
        // Muted + playsInline normally avoids autoplay rejection. Frames may
        // still be capturable, so do not turn a play() rejection into a fatal
        // camera error or expose the browser's raw exception text.
      });
    } catch {
      // See above: capture remains available if the browser has frames.
    }
    return () => {
      if (video.srcObject === stream) video.srcObject = null;
    };
  }, [mode, stream]);

  // Object URLs are created only for images. PDFs get a safe file card, and
  // every URL is revoked on replacement and unmount.
  useEffect(() => {
    if (!selectedFile || selectedFile.type === 'application/pdf') {
      setPreviewUrl(null);
      return;
    }
    let url: string | null = null;
    try {
      url = URL.createObjectURL(selectedFile);
      setPreviewUrl(url);
    } catch {
      setPreviewUrl(null);
    }
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [selectedFile]);

  const uploadFile = useCallback(async (file: File) => {
    const requestId = ++uploadRequestRef.current;
    uploadingRef.current = true;
    setUploading(true);
    onUploadingChangeRef.current?.(true);
    setUploadError(null);
    try {
      const result = await kycApi.uploadDocument(file, side);
      if (!mountedRef.current || requestId !== uploadRequestRef.current) return;
      if (!result.ok || !result.data?.documentRef) {
        setUploadError(result.error || 'Document upload failed. Please try again.');
        return;
      }
      onUploaded(result.data.documentRef, file.name);
    } catch {
      if (mountedRef.current && requestId === uploadRequestRef.current) {
        setUploadError('Document upload failed. Check your connection and try again.');
      }
    } finally {
      if (mountedRef.current && requestId === uploadRequestRef.current) {
        uploadingRef.current = false;
        setUploading(false);
        onUploadingChangeRef.current?.(false);
      }
    }
  }, [onUploaded, side]);

  const startStream = useCallback(async () => {
    if (disabled || uploading) return;
    const attempt = ++cameraAttemptRef.current;
    stopStream();
    setMode('requesting');
    setStreamError(null);
    setUploadError(null);
    setPermissionDenied(false);

    if (window.isSecureContext === false) {
      setStreamError('Camera access requires HTTPS (or localhost). Open this page securely, or choose a saved photo.');
      setMode('idle');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setStreamError('This browser does not support camera capture. Choose a saved photo or scan instead.');
      setMode('idle');
      return;
    }

    try {
      let acquired: MediaStream;
      try {
        acquired = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        });
      } catch (primaryError) {
        // Only an over-constrained request gets a second attempt. Retrying
        // NotAllowedError/NotFoundError doubles prompts and hides the real,
        // actionable failure.
        if ((primaryError as { name?: string } | null)?.name !== 'OverconstrainedError') throw primaryError;
        acquired = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }

      if (!mountedRef.current || attempt !== cameraAttemptRef.current) {
        acquired.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = acquired;
      setStream(acquired);
      setMode('streaming');
    } catch (cameraError) {
      if (!mountedRef.current || attempt !== cameraAttemptRef.current) return;
      const failure = cameraFailure(cameraError);
      setPermissionDenied(failure.permissionDenied);
      setStreamError(failure.message);
      setMode('idle');
    }
  }, [disabled, stopStream, uploading]);

  const snap = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !streamRef.current || uploading) return;
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) {
      setStreamError('The camera frame is not ready yet. Wait a moment and press Capture again.');
      return;
    }

    let blob: Blob | null = null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas context unavailable');
      context.drawImage(video, 0, 0, width, height);
      blob = await new Promise<Blob | null>((resolve, reject) => {
        try {
          canvas.toBlob((result) => resolve(result), 'image/png');
        } catch (captureError) {
          reject(captureError);
        }
      });
    } catch {
      blob = null;
    }

    if (!blob) {
      stopStream();
      setMode('idle');
      setStreamError('The photo could not be created. Try Capture again, or choose a saved image.');
      return;
    }

    let file: File;
    try {
      file = new File([blob], `id-${side}-${todayStamp()}.png`, { type: 'image/png' });
    } catch {
      stopStream();
      setMode('idle');
      setStreamError('This browser could not prepare the captured photo. Choose a saved image instead.');
      return;
    }
    const validation = validateKycDocumentFile(file);
    if (!validation.file) {
      stopStream();
      setMode('idle');
      setStreamError(validation.error);
      return;
    }

    stopStream();
    setSelectedFile(validation.file);
    setStreamError(null);
    setMode('ready');
    await uploadFile(validation.file);
  }, [side, stopStream, uploadFile, uploading]);

  const handleFile = (file: File | null) => {
    if (!file || disabled || uploading) return;
    const validation = validateKycDocumentFile(file);
    if (!validation.file) {
      setUploadError(validation.error);
      return;
    }
    setSelectedFile(validation.file);
    setStreamError(null);
    setUploadError(null);
    setMode('ready');
    void uploadFile(validation.file);
  };

  const clearSelection = () => {
    if (uploading) return;
    cameraAttemptRef.current += 1;
    stopStream();
    setSelectedFile(null);
    setUploadError(null);
    setStreamError(null);
    setPermissionDenied(false);
    setMode('idle');
    onClear();
  };

  const cancelCamera = () => {
    cameraAttemptRef.current += 1;
    stopStream();
    setMode(documentRef || selectedFile ? 'ready' : 'idle');
    setStreamError(null);
  };

  const placeholderLabel = side === 'front' ? 'Front of ID' : 'Back of ID';
  const hasSelection = !!selectedFile;
  const hasDocument = !!documentRef;
  const showFileCard = !!selectedFile && selectedFile.type === 'application/pdf';
  const displayName = selectedFile?.name || fileName;
  const visibleError = uploadError || streamError || error;
  const interactionsDisabled = !!disabled || uploading;

  return (
    <div className={`cam-cap${visibleError ? ' has-error' : ''}${disabled ? ' is-disabled' : ''}`} aria-busy={uploading ? 'true' : undefined}>
      <div className="cam-cap-head">
        <span className="cam-cap-label">
          <Camera size={14} aria-hidden="true" />
          {placeholderLabel}
        </span>
        {(hasSelection || hasDocument) && !uploading && (
          <button type="button" className="cam-cap-clear" onClick={clearSelection} aria-label={`Remove ${placeholderLabel.toLowerCase()}`}>
            <X size={12} aria-hidden="true" /> Remove
          </button>
        )}
      </div>

      <div className="cam-cap-stage">
        {mode === 'streaming' && (
          <video
            ref={videoRef}
            className="cam-cap-video"
            playsInline
            autoPlay
            muted
            aria-label="Live camera preview"
          />
        )}

        {mode !== 'streaming' && hasSelection && previewUrl && (
          <img className="cam-cap-preview" src={previewUrl} alt={`${side} of ID preview`} />
        )}

        {mode !== 'streaming' && (showFileCard || (hasDocument && !hasSelection)) && (
          <div className="cam-cap-file">
            <FileText size={28} aria-hidden="true" />
            <span className="cam-cap-file-text">
              <b>{hasDocument && !hasSelection ? 'Document uploaded' : 'PDF selected'}</b>
              {displayName && <small title={displayName}>{displayName}</small>}
              {!hasDocument && selectedFile && <small>{Math.max(1, Math.ceil(selectedFile.size / 1024))} KB · up to 10 MB</small>}
            </span>
            {hasDocument && <Check size={18} aria-hidden="true" />}
          </div>
        )}

        {mode !== 'streaming' && !hasSelection && !hasDocument && (
          <div className="cam-cap-empty">
            <Camera size={28} aria-hidden="true" />
            <span className="cam-cap-empty-text">{hint || `Capture the ${placeholderLabel.toLowerCase()} of your ID, or upload a saved photo or scan.`}</span>
          </div>
        )}

        {(uploading || mode === 'requesting') && (
          <div className="cam-cap-loading" role="status">
            <span className="cam-cap-loading-text">{uploading ? 'Uploading…' : 'Starting camera…'}</span>
          </div>
        )}
      </div>

      {visibleError && (
        <div className="cam-cap-error" role="alert">
          {visibleError}
        </div>
      )}

      <div className="cam-cap-actions">
        {mode === 'idle' && !hasSelection && !hasDocument && (
          <>
            <button type="button" className="cam-cap-btn cam-cap-btn-primary" onClick={startStream} disabled={interactionsDisabled}>
              <Camera size={14} aria-hidden="true" /> {permissionDenied ? 'Try camera again' : 'Open camera'}
            </button>
            <button type="button" className="cam-cap-btn" onClick={() => fileInputRef.current?.click()} disabled={interactionsDisabled}>
              <Upload size={14} aria-hidden="true" /> Upload image
            </button>
          </>
        )}

        {mode === 'requesting' && (
          <button type="button" className="cam-cap-btn" onClick={cancelCamera} disabled={disabled}>
            Cancel
          </button>
        )}

        {mode === 'streaming' && (
          <>
            <button type="button" className="cam-cap-btn cam-cap-btn-primary" onClick={snap} disabled={interactionsDisabled}>
              <Camera size={14} aria-hidden="true" /> Capture
            </button>
            <button type="button" className="cam-cap-btn" onClick={cancelCamera} disabled={disabled}>
              <Upload size={14} aria-hidden="true" /> Upload instead
            </button>
            <button type="button" className="cam-cap-btn cam-cap-btn-icon" onClick={cancelCamera} disabled={disabled} aria-label="Cancel camera">
              <X size={14} aria-hidden="true" />
            </button>
          </>
        )}

        {(mode === 'ready' || hasDocument) && mode !== 'streaming' && mode !== 'requesting' && (
          <>
            {displayName && <span className="cam-cap-filename" title={displayName}>{displayName}</span>}
            {hasSelection && uploadError && (
              <button type="button" className="cam-cap-btn cam-cap-btn-primary" onClick={() => void uploadFile(selectedFile!)} disabled={interactionsDisabled}>
                <RefreshCw size={14} aria-hidden="true" /> Try upload again
              </button>
            )}
            <button type="button" className="cam-cap-btn" onClick={startStream} disabled={interactionsDisabled}>
              <Camera size={14} aria-hidden="true" /> Retake {placeholderLabel.toLowerCase()}
            </button>
            <button type="button" className="cam-cap-btn" onClick={() => fileInputRef.current?.click()} disabled={interactionsDisabled}>
              <Upload size={14} aria-hidden="true" /> Choose different file
            </button>
          </>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept={KYC_DOCUMENT_ACCEPT}
        className="cam-cap-hidden"
        aria-label={`Upload ${placeholderLabel.toLowerCase()} file`}
        disabled={interactionsDisabled}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0] ?? null;
          // Reset so selecting the same path again still emits change.
          event.currentTarget.value = '';
          handleFile(file);
        }}
      />
    </div>
  );
}
