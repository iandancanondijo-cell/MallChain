/**
 * Product photographs: how a listing shows its images, and how a seller gets
 * them onto the listing.
 *
 * Two things this replaces. The storefront used to render `p.img` — one emoji
 * the seller typed into a 16-character text field — as the whole visual half of
 * a product, so "the listing shows the product as it is" was not true in the
 * most obvious way: nothing but a glyph existed. And the upload routes
 * (POST /api/upload/products, POST /api/upload/store-banner) had no caller in
 * the app at all.
 *
 * The contract these components hold to:
 *
 *  - The value that gets persisted is the server's path (`/uploads/products/…`),
 *    never a `blob:` URL. `createPreviewUrl` is only ever a picture of a file
 *    the server has not answered for yet, and it is revoked on replace and on
 *    unmount.
 *  - Every path is rendered through `resolveAssetUrl`, which rewrites it onto
 *    the API origin (a relative `/uploads/...` resolves against the page and
 *    404s under the Vite dev server, which only proxies /api) and refuses
 *    `javascript:`/`data:`/`file:`. These strings arrive from JSON.
 *  - A path that will not load shows the fallback, not a broken-image icon:
 *    the file may have been deleted on the host, and "no photograph available"
 *    is closer to the truth than an empty grey box.
 *  - Client-side size/type checks mirror backend/src/routes/upload.js so the
 *    common miss is caught before a round trip — and the server's own refusal
 *    text is still what gets shown when it says no.
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';
import { createPreviewUrl, resolveAssetUrl, revokePreviewUrl } from '../../services/assets';
import './ProductMedia.css';

/** backend/src/routes/upload.js: the fileFilter for products/store banners, and
 *  multer's own limits. A gallery request that contains one oversize file is
 *  refused as a whole, which is why the count is checked before sending. */
const ACCEPTED = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_PRODUCT_IMAGES = 10;
const PRODUCT_MAX_BYTES = 5 * 1024 * 1024;
const STORE_MAX_BYTES = 2 * 1024 * 1024;

export type UploadKind = 'products' | 'store';

const ENDPOINT: Record<UploadKind, string> = {
  products: '/api/upload/products',
  store: '/api/upload/store-banner',
};

/** Glyph the server itself falls back to (models/MarketplaceListing.js). */
export const FALLBACK_GLYPH = '📦';

function refusal(file: File, maxBytes: number): string | null {
  if (!ACCEPTED.includes(file.type)) return `"${file.name}" is not a JPG, PNG or WebP image.`;
  if (file.size > maxBytes) {
    return `"${file.name}" is ${(file.size / 1048576).toFixed(1)}MB — the limit is ${Math.round(maxBytes / 1048576)}MB.`;
  }
  return null;
}

/**
 * Send files and hand back the paths the server stored them at, in the order
 * they were picked.
 *
 * `/products` answers `{ files: [{ url, filename, size }] }`; the banner route
 * answers `{ url }` from uploadController. A response that reports success but
 * carries no path is treated as a failure, because a seller who believes a
 * photo attached and did not is worse off than one who was told no.
 */
async function send(kind: UploadKind, files: File[]): Promise<{ paths: string[]; error: string }> {
  const form = new FormData();
  for (const f of files) form.append(kind === 'products' ? 'files' : 'file', f);
  try {
    const res = await api.upload<{ url?: string; files?: { url?: string }[] }>(ENDPOINT[kind], form);
    if (!res.ok) {
      return {
        paths: [],
        error: res.code
          ? (res.error || `The server refused the upload (HTTP ${res.code}). Nothing was stored.`)
          : 'Could not reach the server, so nothing was uploaded. Check your connection and try again.',
      };
    }
    const raw = kind === 'products' ? (res.data?.files ?? []).map((f) => f?.url ?? '') : [res.data?.url ?? ''];
    const paths = raw.filter((p) => typeof p === 'string' && p.startsWith('/uploads/'));
    if (!paths.length) return { paths: [], error: 'The upload was accepted but returned no image path, so nothing was attached.' };
    if (paths.length < raw.length) {
      return { paths, error: `Only ${paths.length} of ${raw.length} image(s) came back with a usable path.` };
    }
    return { paths, error: '' };
  } catch (e) {
    return { paths: [], error: e instanceof Error ? e.message : 'The upload could not be completed.' };
  }
}

/**
 * One product picture, or the seller's glyph when there is no photograph.
 *
 * `media` is the whole array so the caller can hand it straight from a
 * listing: the first entry is the primary image by the server's own rule
 * (`primaryMedia` in backend/src/utils/assetPaths.js), and this must agree.
 */
export function ListingImage({
  media, glyph, alt, size = 56, className, rounded = true,
}: {
  media?: readonly string[] | null;
  glyph?: string;
  alt: string;
  size?: number;
  className?: string;
  rounded?: boolean;
}) {
  const src = resolveAssetUrl(media?.[0]);
  const [broken, setBroken] = useState(false);
  // A new photograph is not the old one: re-arm the error state when the
  // primary image changes, or an earlier 404 would hide every later image.
  const [seen, setSeen] = useState(src?.stored ?? '');
  if (seen !== (src?.stored ?? '')) {
    setSeen(src?.stored ?? '');
    setBroken(false);
  }

  if (src && !broken) {
    return (
      <img
        className={`pm-img${rounded ? ' pm-img-round' : ''}${className ? ` ${className}` : ''}`}
        src={src.url}
        alt={alt}
        width={size}
        height={size}
        loading="lazy"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span
      className={`pm-glyph${rounded ? ' pm-img-round' : ''}${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.5) }}
      role="img"
      aria-label={src ? 'Product image unavailable' : 'No product image'}
    >
      {src ? '🖼️' : (glyph || FALLBACK_GLYPH)}
    </span>
  );
}

/**
 * The detail view's gallery: the selected photograph large, every other one
 * under it. With no photographs it is the glyph, and it says so — the seller
 * chose an emoji, they did not upload a picture of the product.
 */
export function MediaGallery({ media, glyph, name }: { media?: readonly string[] | null; glyph?: string; name: string }) {
  const paths = (media ?? []).filter(Boolean);
  const [index, setIndex] = useState(0);
  const shown = paths[Math.min(index, Math.max(0, paths.length - 1))] ?? null;
  const single = resolveAssetUrl(shown);
  const [broken, setBroken] = useState(false);
  const [seen, setSeen] = useState(single?.stored ?? '');
  if (seen !== (single?.stored ?? '')) {
    setSeen(single?.stored ?? '');
    setBroken(false);
  }

  if (!paths.length) {
    return (
      <div className="pm-gallery">
        <div className="pm-stage pm-stage-empty">
          <span style={{ fontSize: 44 }}>{glyph || FALLBACK_GLYPH}</span>
        </div>
        <div className="tiny muted">
          The seller listed this with an icon rather than photographs, so this is all the image there is of it.
        </div>
      </div>
    );
  }

  return (
    <div className="pm-gallery">
      <div className="pm-stage">
        {single && !broken ? (
          <img src={single.url} alt={name} onError={() => setBroken(true)} />
        ) : (
          <div className="pm-stage-missing">
            <span style={{ fontSize: 34 }}>{glyph || FALLBACK_GLYPH}</span>
            <div className="tiny muted">This image could not be loaded from the server.</div>
          </div>
        )}
      </div>
      {paths.length > 1 && (
        <div className="pm-thumbs" role="tablist" aria-label="Product images">
          {paths.map((p, i) => {
            const r = resolveAssetUrl(p);
            return (
              <button
                type="button"
                key={`${p}-${i}`}
                role="tab"
                aria-selected={i === index}
                aria-label={`Image ${i + 1} of ${paths.length}`}
                className={`pm-thumb${i === index ? ' on' : ''}`}
                onClick={() => setIndex(i)}
              >
                {r ? <img src={r.url} alt="" loading="lazy" /> : <span>📷</span>}
              </button>
            );
          })}
        </div>
      )}
      <div className="tiny muted">{paths.length} image(s), as the seller uploaded them{paths.length > 1 ? ' — click to browse' : ''}.</div>
    </div>
  );
}

/**
 * The seller's image picker for a listing: upload, reorder, remove.
 *
 * Value is the array of server paths that a save will send as `media`. Uploads
 * happen on pick, so the seller sees the real photograph before anything is
 * attached to a listing; a file the server refused never enters the array.
 *
 * A photograph uploaded here but not saved stays on the host unreferenced.
 * That is the same trade the avatar control makes and it is deliberate: files
 * are content-addressed by the upload route's naming, there is no file
 * collection to reconcile against, and orphan bytes are an operational cleanup
 * question rather than a reason to make the seller re-pick after every save.
 */
export function MediaUploader({
  paths, onChange, max = MAX_PRODUCT_IMAGES, label = 'Product images',
}: {
  paths: string[];
  onChange: (next: string[]) => void;
  max?: number;
  label?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const [previews, setPreviews] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const previewsRef = useRef<string[]>([]);

  const setPreviewsSafe = (next: string[]) => {
    for (const u of previewsRef.current) revokePreviewUrl(u);
    previewsRef.current = next;
    setPreviews(next);
  };
  useEffect(() => () => setPreviewsSafe([]), []);

  const pick = () => inputRef.current?.click();

  const onFiles = async (fileList: FileList | null) => {
    const files = Array.from(fileList ?? []);
    if (!files.length) return;
    const room = max - paths.length;
    if (room <= 0) {
      setFailed(true);
      setStatus(`This listing already holds the maximum of ${max} images. Remove one to add another.`);
      return;
    }
    const accepted = files.slice(0, room);
    const rejected = files.slice(room);
    for (const f of accepted) {
      const why = refusal(f, PRODUCT_MAX_BYTES);
      if (why) {
        setFailed(true);
        setStatus(why);
        return;
      }
    }
    setFailed(false);
    setStatus(`Uploading ${accepted.length} image(s)…`);
    setPreviewsSafe(accepted.map(createPreviewUrl));
    setBusy(true);
    try {
      const { paths: uploaded, error } = await send('products', accepted);
      if (error) {
        setFailed(true);
        setStatus(error);
        if (!uploaded.length) return;
      } else {
        setStatus(`${uploaded.length} image(s) uploaded${rejected.length ? ` — ${rejected.length} more left out, ${max} per listing is the limit` : ''}. Publish the listing to attach them.`);
      }
      if (uploaded.length) onChange([...paths, ...uploaded].slice(0, max));
    } finally {
      setBusy(false);
      setPreviewsSafe([]);
    }
  };

  const move = (index: number, to: number) => {
    const next = [...paths];
    const [row] = next.splice(index, 1);
    next.splice(to, 0, row);
    onChange(next);
  };

  return (
    <div className="pm-uploader">
      <div className="pm-uploader-head">
        <span>{label}</span>
        <span className="tiny muted">{paths.length}/{max} · first one is what buyers see on the card</span>
      </div>

      <div className="pm-strip">
        {paths.map((p, i) => {
          const r = resolveAssetUrl(p);
          return (
            <div className="pm-chip" key={`${p}-${i}`}>
              {r ? <img src={r.url} alt={`Image ${i + 1}`} /> : <span className="pm-chip-missing">🖼️</span>}
              <div className="pm-chip-actions">
                {i > 0 && <button type="button" className="btn btn-ghost btn-sm" onClick={() => move(i, i - 1)} aria-label="Move this image earlier">◀</button>}
                {i > 0 && <button type="button" className="btn btn-ghost btn-sm" onClick={() => move(i, 0)} aria-label="Make this image the primary one">★</button>}
                {i < paths.length - 1 && <button type="button" className="btn btn-ghost btn-sm" onClick={() => move(i, i + 1)} aria-label="Move this image later">▶</button>}
                <button type="button" className="btn btn-danger btn-sm" onClick={() => onChange(paths.filter((_, at) => at !== i))}>Remove</button>
              </div>
              {i === 0 && <span className="pm-chip-tag">primary</span>}
            </div>
          );
        })}
        {previews.map((u, i) => <div className="pm-chip pm-chip-pending" key={`p-${i}`}><img src={u} alt="" /></div>)}
        {paths.length === 0 && previews.length === 0 && (
          <div className="tiny muted">No images yet. Without one the card falls back to the icon below.</div>
        )}
      </div>

      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={pick} disabled={busy}>
          {busy ? 'Uploading…' : paths.length ? 'Add more images' : 'Upload product images'}
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          multiple
          hidden
          onChange={(e) => { void onFiles(e.currentTarget.files); e.currentTarget.value = ''; }}
        />
      </div>
      {status && (
        <p className="tiny" style={{ color: failed ? 'var(--red)' : 'var(--txt-3)', marginTop: 6 }} role={failed ? 'alert' : 'status'}>
          {status}
        </p>
      )}
    </div>
  );
}

/**
 * Logo / banner: one image, replaceable, clearable.
 *
 * Clearing sends '' rather than omitting the key, because PUT /catalog/store
 * replaces the shop — which is what makes "remove my logo" expressible.
 */
export function SingleImageUploader({
  value, onChange, label, hint,
}: {
  value: string;
  onChange: (next: string) => void;
  label: string;
  hint?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const previewRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const setPreviewSafe = (next: string | null) => {
    if (previewRef.current) revokePreviewUrl(previewRef.current);
    previewRef.current = next;
    setPreview(next);
  };
  useEffect(() => () => setPreviewSafe(null), []);

  const onFiles = async (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file) return;
    const why = refusal(file, STORE_MAX_BYTES);
    if (why) {
      setFailed(true);
      setStatus(why);
      return;
    }
    setFailed(false);
    setPreviewSafe(createPreviewUrl(file));
    setStatus('Uploading…');
    setBusy(true);
    try {
      const { paths, error } = await send('store', [file]);
      if (error) {
        setFailed(true);
        setStatus(error);
        setPreviewSafe(null);
        return;
      }
      onChange(paths[0]);
      setStatus('Uploaded. Save the shop to make it public.');
      setPreviewSafe(null);
    } finally {
      setBusy(false);
    }
  };

  const shown = preview ? { url: preview } : resolveAssetUrl(value);

  return (
    <div className="pm-uploader">
      <div className="row" style={{ gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className="pm-slot">
          {shown ? <img src={shown.url} alt="" /> : <span className="pm-glyph pm-glyph-fill">🖼️</span>}
        </span>
        <div className="grow">
          <div className="tiny muted" style={{ marginBottom: 4 }}>{label}{hint ? ` — ${hint}` : ''}</div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => inputRef.current?.click()} disabled={busy}>
              {busy ? 'Uploading…' : value ? 'Replace image' : 'Upload image'}
            </button>
            {value && (
              <button type="button" className="btn btn-danger btn-sm" onClick={() => { onChange(''); setStatus('Removed — save the shop to take it off the public page.'); }}>
                Remove
              </button>
            )}
            <input
              ref={inputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              hidden
              onChange={(e) => { void onFiles(e.currentTarget.files); e.currentTarget.value = ''; }}
            />
          </div>
        </div>
      </div>
      {status && (
        <p className="tiny" style={{ color: failed ? 'var(--red)' : 'var(--txt-3)', marginTop: 6 }} role={failed ? 'alert' : 'status'}>{status}</p>
      )}
    </div>
  );
}
