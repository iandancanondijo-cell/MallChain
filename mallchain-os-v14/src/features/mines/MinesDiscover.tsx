import { useCallback, useEffect, useRef, useState } from 'react';
import { useStoreVersion, Modal, toast } from '../../components/ui';
import { minesApi, type MinesCampaign, type MinesSubmission } from '../../services/minesApi';
import { PlatformIcon } from './platformIcons';

/** Discover — real active campaigns (backend/src/routes/mines.js: GET /campaigns/active) + submit proof. */
export default function MinesDiscover({ navigate }: { navigate: (p: string) => void }) {
  useStoreVersion();
  const [q, setQ] = useState('');
  const [campaigns, setCampaigns] = useState<MinesCampaign[] | null>(null);
  const [submissions, setSubmissions] = useState<MinesSubmission[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitFor, setSubmitFor] = useState<MinesCampaign | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [campaignsResult, submissionsResult] = await Promise.all([
      minesApi.listActiveCampaigns(),
      minesApi.mySubmissions(),
    ]);
    if (campaignsResult.ok && campaignsResult.data) setCampaigns(campaignsResult.data);
    else setError(campaignsResult.error || 'Failed to load campaigns');
    if (submissionsResult.ok && submissionsResult.data) setSubmissions(submissionsResult.data);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const list = (campaigns || []).filter((c) => !q || (c.title + (c.description || '')).toLowerCase().includes(q.toLowerCase()));

  const submissionFor = (campaignId: string) =>
    submissions.filter((s) => s.campaign_id === campaignId).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Discover Campaigns</h1>
        <span className="sub">{list.length} active campaigns</span>
        <button className="btn btn-ghost btn-sm" onClick={() => navigate('/mines/validator-queue')}>🛂 Reviewer queue</button>
      </div>

      <div className="filter-row">
        <input className="input search" placeholder="Search campaigns…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>
            ⚠ {error}{' '}
            <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
          </div>
        </div>
      )}

      {!loading && list.length === 0 && !error && (
        <div className="empty-state"><div className="es-ico">🧭</div><div className="es-t">No active campaigns right now</div><div className="es-m">Check back soon — new campaigns appear here as they go live.</div></div>
      )}

      <div className="c-grid stagger">
        {list.map((c) => {
          const mySub = submissionFor(c._id);
          return (
            <div key={c._id} className="c-card card-glow bg-gradient-card card-hover">
              <div className="c-banner">
                <span className="pl-ico">{c.platform ? <PlatformIcon platform={c.platform} /> : '🎯'}</span>
                <div><div className="nm">{c.title}</div></div>
                <div className="rv">{c.rate_per_task}<small>MLPTS</small></div>
              </div>
              <div className="c-body">
                <div style={{ fontSize: 12.5, color: 'var(--txt-2)' }}>{c.description}</div>
                {c.directive && (
                  <div style={{ fontSize: 12, color: 'var(--txt-3)', marginTop: 4 }}><b>Do this:</b> {c.directive}</div>
                )}
                <div className="c-meta">
                  <span><b>{c.completions_count}</b> completions</span>
                  <span>budget <b>{c.budget_remaining}</b></span>
                </div>
              </div>
              <div className="c-foot">
                {mySub && !['rejected'].includes(mySub.status) ? (
                  <span className="mc-badge b-pending">{mySub.status}</span>
                ) : (
                  <button className="btn btn-primary" onClick={() => setSubmitFor(c)}>{mySub ? 'Resubmit' : 'Participate'}</button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {submitFor && (
        <SubmitProofModal
          campaign={submitFor}
          onClose={() => setSubmitFor(null)}
          onSubmitted={() => {
            setSubmitFor(null);
            load();
          }}
        />
      )}
    </div>
  );
}

/** Client mirror of the backend's proof upload limits — see backend/src/middleware/upload.js (uploadProof: image/png + image/jpeg, 8 MB). */
const PROOF_ALLOWED_TYPES = ['image/png', 'image/jpeg'];
const PROOF_MAX_BYTES = 8 * 1024 * 1024;

function SubmitProofModal({ campaign, onClose, onSubmitted }: { campaign: MinesCampaign; onClose: () => void; onSubmitted: () => void }) {
  const [description, setDescription] = useState('');
  const [proofUrl, setProofUrl] = useState('');
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Blob URL for the thumbnail preview, created (and revoked) in an effect so
  // a StrictMode double-render can never leak one.
  useEffect(() => {
    if (!proofFile) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(proofFile);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [proofFile]);

  const pickFile = (file: File | null) => {
    if (!file) {
      setProofFile(null);
      setFileError(null);
      return;
    }
    // Same rules the server applies, checked here so the user gets an
    // instant inline message instead of a rejected multipart request.
    if (!PROOF_ALLOWED_TYPES.includes(file.type)) {
      setProofFile(null);
      setFileError('Only PNG or JPG images are accepted as proofs.');
      return;
    }
    if (file.size > PROOF_MAX_BYTES) {
      setProofFile(null);
      setFileError(`Image is ${(file.size / 1024 / 1024).toFixed(1)} MB — the maximum is 8 MB.`);
      return;
    }
    setFileError(null);
    setProofFile(file);
  };

  // Lets the submitter back out of an image choice and fall back to the URL
  // field; the input value is cleared too, otherwise re-picking the very same
  // file fires no change event at all.
  const clearFile = () => {
    if (fileInputRef.current) fileInputRef.current.value = '';
    setProofFile(null);
    setFileError(null);
  };

  const submit = async () => {
    setBusy(true);
    setFileError(null);

    // An uploaded image wins over the pasted URL (the file picker is the
    // primary path); otherwise the pasted external URL is used verbatim.
    let proofToSend = proofUrl.trim() || undefined;
    if (proofFile) {
      const uploaded = await minesApi.uploadProof(proofFile);
      if (!uploaded.ok || !uploaded.data?.documentRef) {
        setBusy(false);
        setFileError(uploaded.error || 'Proof upload failed');
        return;
      }
      proofToSend = uploaded.data.documentRef;
    }

    const result = await minesApi.submitTask({
      campaign_id: campaign._id,
      title: campaign.title,
      description,
      proof_url: proofToSend,
    });
    setBusy(false);
    if (result.ok) {
      toast(`Submitted — ${campaign.rate_per_task} MLPTS pending reviewer consensus`);
      onSubmitted();
    } else {
      setFileError(result.error || 'Submission failed');
      toast(result.error || 'Submission failed', false);
    }
  };

  return (
    <Modal title={`Participate — ${campaign.title}`} onClose={onClose}>
      <div className="field"><label>Reward</label><b className="gold">{campaign.rate_per_task} MLPTS</b> <span className="muted">· paid after reviewer consensus</span></div>
      <div className="field"><label>What did you do</label><textarea className="input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Describe how you completed this campaign" /></div>

      <div className="field">
        <label>Proof image</label>
        <label className="input" style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', padding: 8 }}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg"
            style={{ fontSize: 12, flex: 1, background: 'none', border: 'none' }}
            onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
          />
        </label>
        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>PNG or JPG, up to 8 MB. Staked reviewers see this image in their queue.</div>
        {previewUrl && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
            <img
              src={previewUrl}
              alt="Selected proof preview"
              style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 8, border: '1px solid var(--border)', display: 'block' }}
            />
            <div style={{ fontSize: 11, color: 'var(--txt-3)' }}>
              <div>{proofFile?.name}</div>
              <div>{proofFile ? `${(proofFile.size / 1024 / 1024).toFixed(2)} MB` : ''}</div>
              <div style={{ marginTop: 4 }}>This is what the reviewer will see.</div>
              <button
                type="button"
                onClick={clearFile}
                style={{ marginTop: 4, cursor: 'pointer', color: 'var(--red)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0, fontSize: 11 }}
              >
                [Remove image]
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="field">
        <label>…or Proof URL</label>
        <input className="input" value={proofUrl} onChange={(e) => setProofUrl(e.target.value)} placeholder="Link to screenshot / post (TikTok, Instagram, …)" disabled={!!proofFile} />
        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>An external link is a valid proof too; an uploaded image takes priority.</div>
      </div>

      {fileError && (
        <div style={{ color: 'var(--red)', fontSize: 12, marginBottom: 8 }}>⚠ {fileError}</div>
      )}

      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || (!proofFile && !proofUrl.trim())} onClick={submit}>{busy && <span className="spin" />} Submit for review</button>
      </div>
    </Modal>
  );
}
