import { useState } from 'react';
import { config } from '../../services/config';

/**
 * Shared proof renderer for every surface that has to show a Mines task
 * proof: the staked-reviewer queue (features/mines/MinesValidatorQueue.tsx),
 * the admin review panel (features/admin/categories/CategoryPage.tsx), and
 * the submitter's own history.
 *
 * An uploaded image proof is stored server-side and referenced by its
 * filename (`${userId}-${ts}-name.png`), not by a URL — so a raw `proof_url`
 * of that shape must be resolved through /api/mines/proof/:ref before it can
 * be shown. That endpoint is auth-gated and per-file checked: the owner,
 * admins, and reviewers named in the submission's `assigned_validators` are
 * the only callers the server answers, which is why this renders an <img>
 * rather than a static /uploads path.
 *
 * The href MUST be built against `config.apiBaseUrl`, not left relative: in
 * production the frontend is served from the static host while the API lives
 * on api.mallchain.network, so a relative `/api/mines/proof/...` resolves
 * against the page origin and 404s. Anything that already looks like a real
 * http(s) link (external screenshot, TikTok post, …) is left alone.
 */
export function resolveProofHref(proofUrl: string): string {
  if (/^https?:\/\//i.test(proofUrl)) return proofUrl;
  const base = config.apiBaseUrl.replace(/\/$/, '');
  return `${base}/api/mines/proof/${encodeURIComponent(proofUrl)}`;
}

/**
 * Renders a submission's proof: an inline thumbnail when it is an uploaded
 * image (so the reviewer can see the evidence without leaving the queue) or a
 * plain link when it is an external URL. Clicking the thumbnail opens the
 * full-size image in a new tab. If the image can't load — including a 403
 * from the per-file authorization check — we degrade back to the plain link
 * instead of showing a broken-image icon.
 */
export function ProofView({ proofUrl, size = 88 }: { proofUrl: string; size?: number }) {
  const href = resolveProofHref(proofUrl);
  const [failed, setFailed] = useState(false);

  if (/^https?:\/\//i.test(proofUrl) || failed) {
    return <a className="chip" href={href} target="_blank" rel="noreferrer">View proof ↗</a>;
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <a href={href} target="_blank" rel="noreferrer" title="Click to open full size" style={{ lineHeight: 0 }}>
        <img
          src={href}
          alt="Task proof"
          onError={() => setFailed(true)}
          style={{
            width: size,
            height: size,
            objectFit: 'cover',
            borderRadius: 8,
            border: '1px solid var(--border)',
            cursor: 'zoom-in',
            display: 'block',
          }}
        />
      </a>
      <a className="chip" href={href} target="_blank" rel="noreferrer" style={{ alignSelf: 'flex-start' }}>open original ↗</a>
    </div>
  );
}
