import { useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import {
  eduApi,
  type EduCategory,
  type EduCertificateVerify,
  type EduCourseDetail,
  type EduCourseSummary,
  type EduResource,
} from '../../services/eduApi';

const CATEGORY_LABELS: Record<EduCategory, string> = {
  'blockchain-basics': 'Blockchain basics',
  tokenomics: 'Tokenomics',
  security: 'Security',
  governance: 'Governance',
  validators: 'Validators',
  general: 'General',
};
const CATEGORIES = Object.keys(CATEGORY_LABELS) as EduCategory[];

const CHAIN_LABEL: Record<'registered' | 'pending' | 'failed', string> = {
  registered: '⛓ Anchored on-chain',
  pending: '⏳ Anchoring…',
  failed: '⚠ Not anchored',
};

/** Courses — ordered learning paths built from EDU resources, with enrollment and certificates. */
export default function EduCourses() {
  useStoreVersion();
  const st = store.state;

  const [courses, setCourses] = useState<EduCourseSummary[]>([]);
  const [resources, setResources] = useState<EduResource[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<EduCategory | ''>('');

  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<EduCategory>('general');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);

  const [detail, setDetail] = useState<EduCourseDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [verify, setVerify] = useState<EduCertificateVerify | null>(null);
  const [verifying, setVerifying] = useState(false);

  const loadCourses = () => {
    setLoading(true);
    setError(null);
    eduApi.listCourses({ category: categoryFilter || undefined, limit: 50 }).then((res) => {
      if (res.ok && res.data) setCourses(res.data.courses);
      else setError(res.error || 'Failed to load courses');
      setLoading(false);
    });
  };

  useEffect(() => {
    loadCourses();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [categoryFilter]);

  useEffect(() => {
    if (!st.user.authed) return;
    eduApi.list({ limit: 50 }).then((res) => {
      if (res.ok && res.data) setResources(res.data.resources);
    });
  }, [st.user.authed]);

  const openCourse = async (id: string) => {
    setDetailLoading(true);
    setVerify(null);
    const res = await eduApi.getCourse(id);
    setDetailLoading(false);
    if (res.ok && res.data) {
      setDetail(res.data.course);
    } else {
      toast(res.error || 'Failed to load course', false);
    }
  };

  const reloadDetail = async () => {
    if (!detail) return;
    const res = await eduApi.getCourse(detail.id);
    if (res.ok && res.data) setDetail(res.data.course);
  };

  const handleEnroll = async () => {
    if (!detail) return;
    setBusyAction(true);
    const res = await eduApi.enrollCourse(detail.id);
    setBusyAction(false);
    if (res.ok) {
      toast('Enrolled');
      await reloadDetail();
      loadCourses();
    } else {
      toast(res.error || 'Enrollment failed', false);
    }
  };

  const handleComplete = async (resourceId: string) => {
    if (!detail) return;
    setBusyAction(true);
    const res = await eduApi.completeCourseResource(detail.id, resourceId);
    setBusyAction(false);
    if (res.ok && res.data) {
      toast(res.data.certificateIssued ? 'Course complete — certificate issued!' : 'Resource marked complete');
      await reloadDetail();
    } else {
      toast(res.error || 'Could not mark complete', false);
    }
  };

  const handleDownload = async (r: EduResource) => {
    try {
      await eduApi.download(r.id, r.fileName);
    } catch {
      toast('Download failed', false);
    }
  };

  const handleVerify = async (code: string) => {
    setVerifying(true);
    const res = await eduApi.verifyCertificate(code);
    setVerifying(false);
    if (res.ok && res.data) setVerify(res.data.certificate);
    else toast(res.error || 'Certificate verification failed', false);
  };

  const toggleResource = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const resetCreate = () => {
    setShowCreate(false);
    setTitle('');
    setDescription('');
    setCategory('general');
    setSelectedIds([]);
  };

  const handleCreate = async () => {
    if (title.trim().length < 3) { toast('Title must be at least 3 characters', false); return; }
    if (selectedIds.length === 0) { toast('Pick at least one resource', false); return; }
    setCreating(true);
    const res = await eduApi.createCourse({
      title: title.trim(),
      description: description.trim(),
      category,
      resourceIds: selectedIds,
    });
    setCreating(false);
    if (res.ok) {
      toast('Course created');
      resetCreate();
      loadCourses();
    } else {
      toast(res.error || 'Could not create course', false);
    }
  };

  if (detail) {
    const completed = new Set(detail.enrollment?.completedResourceIds || []);
    const total = detail.resources.length;
    const doneCount = detail.resources.filter((r) => completed.has(r.id)).length;
    const cert = detail.enrollment?.certificate;

    return (
      <div>
        <div className="row" style={{ gap: 12, marginBottom: 16 }}>
          <button className="btn btn-ghost" onClick={() => { setDetail(null); setVerify(null); }}>← All courses</button>
        </div>

        <div className="card mb card-glow bg-gradient-card" style={{ padding: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>{detail.title}</h2>
            <span className="chip tiny">{CATEGORY_LABELS[detail.category]}</span>
          </div>
          {detail.description && <div className="tiny muted" style={{ marginBottom: 8 }}>{detail.description}</div>}
          <div className="tiny muted">
            by {detail.authorName} · {total} resource{total === 1 ? '' : 's'} · {detail.enrollmentCount} enrolled
          </div>

          {!st.user.authed ? (
            <div className="tiny muted" style={{ marginTop: 12 }}>Sign in to enroll in this course.</div>
          ) : !detail.enrollment ? (
            <button className="btn btn-primary" style={{ marginTop: 12 }} disabled={busyAction} onClick={handleEnroll}>
              {busyAction ? 'Enrolling…' : 'Enroll'}
            </button>
          ) : (
            <div style={{ marginTop: 12 }}>
              <div className="tiny" style={{ marginBottom: 4 }}>
                Progress: {doneCount} / {total} {detail.enrollment.status === 'completed' ? '· Completed' : ''}
              </div>
              <div style={{ height: 8, background: 'var(--bg-2)', borderRadius: 999, overflow: 'hidden' }}>
                <div style={{ width: `${total ? (doneCount / total) * 100 : 0}%`, height: '100%', background: 'var(--cyan)' }} />
              </div>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {detail.resources.map((r, i) => {
            const isDone = completed.has(r.id);
            return (
              <div key={r.id} className="card card-glow bg-gradient-card" style={{ padding: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>{i + 1}. {r.title}</div>
                    {r.description && <div className="tiny muted" style={{ marginTop: 4 }}>{r.description}</div>}
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexShrink: 0, alignItems: 'center' }}>
                    <button className="btn btn-ghost btn-sm" onClick={() => handleDownload(r)}>⬇ Download</button>
                    {detail.enrollment && (
                      isDone ? (
                        <span className="tiny" style={{ color: 'var(--green)' }}>✓ Completed</span>
                      ) : (
                        <button className="btn btn-primary btn-sm" disabled={busyAction} onClick={() => handleComplete(r.id)}>
                          Mark complete
                        </button>
                      )
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {cert && (
          <div className="card card-glow bg-gradient-card" style={{ padding: 16, marginTop: 16 }}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>🎓 Certificate</div>
            <div className="tiny" style={{ marginBottom: 4 }}>Code: <b>{cert.code}</b></div>
            <div className="tiny muted" style={{ marginBottom: 4 }}>Issued {new Date(cert.issuedAt).toLocaleDateString()}</div>
            <div className="tiny muted" style={{ marginBottom: 4, wordBreak: 'break-all' }}>Hash: {cert.hash}</div>
            <div className="tiny" style={{ color: cert.chain.status === 'registered' ? 'var(--green)' : 'var(--muted)', marginBottom: 8 }}>
              {CHAIN_LABEL[cert.chain.status]}
            </div>
            <button className="btn btn-ghost btn-sm" disabled={verifying} onClick={() => handleVerify(cert.code)}>
              {verifying ? 'Verifying…' : 'Verify certificate'}
            </button>
            {verify && (
              <div className="tiny" style={{ marginTop: 8, color: verify.onChainVerified && verify.valid ? 'var(--green)' : 'var(--red)' }}>
                {verify.onChainVerified && verify.valid
                  ? `✓ Certificate valid and matches the on-chain record — issued to ${verify.recipientName}.`
                  : verify.valid
                    ? `⚠ Certificate digest matches, but the chain check did not confirm it (${verify.reason || 'unavailable'}).`
                    : '✗ Certificate digest does not match — the record may have been altered.'}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div>
      <div className="row" style={{ gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value as EduCategory | '')}
          aria-label="Filter courses by category"
          style={{ padding: '10px 14px', background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 10, color: 'var(--txt)' }}
        >
          <option value="">All categories</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
          ))}
        </select>

        {st.user.authed ? (
          <button
            className="btn btn-primary"
            style={{ marginLeft: 'auto' }}
            onClick={() => (showCreate ? resetCreate() : setShowCreate(true))}
          >
            {showCreate ? 'Cancel' : '+ Create course'}
          </button>
        ) : (
          <span className="tiny muted" style={{ marginLeft: 'auto', alignSelf: 'center' }}>Sign in to create a course</span>
        )}
      </div>

      {showCreate && (
        <div className="card mb card-glow bg-gradient-card">
          <div className="sec-title"><h2>Create a course</h2></div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <input
              aria-label="Course title"
              placeholder="Course title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              style={{ padding: 12, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 10, color: 'var(--txt)' }}
            />
            <textarea
              aria-label="Course description"
              placeholder="Description (optional)"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              style={{ padding: 12, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 10, color: 'var(--txt)', resize: 'vertical' }}
            />
            <select
              aria-label="Course category"
              value={category}
              onChange={(e) => setCategory(e.target.value as EduCategory)}
              style={{ padding: 12, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 10, color: 'var(--txt)' }}
            >
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
              ))}
            </select>
            <div className="tiny muted">Pick resources in the order learners should go through them.</div>
            {resources.length === 0 ? (
              <div className="tiny muted">No published resources yet — post a resource first.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
                {resources.map((r) => {
                  const idx = selectedIds.indexOf(r.id);
                  return (
                    <label key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                      <input type="checkbox" checked={idx !== -1} onChange={() => toggleResource(r.id)} />
                      <span className="tiny">{r.title}</span>
                      {idx !== -1 && <span className="chip tiny">#{idx + 1}</span>}
                    </label>
                  );
                })}
              </div>
            )}
            <button className="btn btn-primary" disabled={creating} onClick={handleCreate}>
              {creating ? 'Creating…' : 'Create course'}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>⚠ {error}</div>
        </div>
      )}

      {loading || detailLoading ? (
        <div className="empty-state"><div className="es-ico">⏳</div><div className="es-t">Loading courses…</div></div>
      ) : !error && courses.length === 0 ? (
        <div className="empty-state">
          <div className="es-ico">🎓</div>
          <div className="es-t">No courses yet</div>
          <div className="tiny muted">Turn a set of resources into an ordered course with progress and certificates.</div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} className="stagger">
          {courses.map((c) => (
            <div key={c.id} className="card card-glow bg-gradient-card card-hover" style={{ padding: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <h3 style={{ margin: 0, fontSize: 16 }}>{c.title}</h3>
                    <span className="chip tiny">{CATEGORY_LABELS[c.category]}</span>
                  </div>
                  {c.description && <div className="tiny muted" style={{ marginTop: 4 }}>{c.description}</div>}
                  <div className="tiny muted" style={{ marginTop: 6 }}>
                    by {c.authorName} · {c.resourceCount} resource{c.resourceCount === 1 ? '' : 's'} · {c.enrollmentCount} enrolled
                  </div>
                </div>
                <button className="btn btn-ghost" onClick={() => openCourse(c.id)}>Open →</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
