/**
 * CategoryPage — the single dispatcher used by AdminApp for any non-Reports
 * category window. Each `category` value points to its own subcomponent that
 * only talks to adminApi endpoints scoped to that category server-side
 * (see backend/src/middleware/categoryAccess.js). The dispatcher exists so
 * AdminApp doesn't need to know whether KYC vs Validator is up — it just
 * hands the category down.
 *
 * Wiring contract:
 *   <Page category={view} /> in AdminApp.tsx mounts <CategoryPage category={view}>.
 *   Reports has its own component (ReportsAdmin) and is routed by AdminApp.
 *
 * Data isolation:
 *   The components below never call endpoints that aren't scoped to their
 *   category. A category admin who is assigned to "kyc" cannot reach the
 *   endpoints the Validator admin calls — the server-side middleware
 *   short-circuits with 403, so we hide them from the UI too as defense
 *   in depth.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { adminApi } from '../../../services/adminApi';
import type {
  AdminAmlReview,
  AdminBadgePurchase,
  AdminBadgeIssuance,
  AdminCampaign,
  AdminDashboardStats,
  AdminKycSubmission,
  AdminKycUserDetail,
  AdminReviewedAml,
  AdminReviewedKyc,
  AdminStructuringFlag,
  AdminSubmission,
  AdminUser,
  AdminValidatorApplication,
  AdminWithdrawalRequest,
  AdminPoolSnapshot,
  BurnPolicyEntry,
  ChainBlock,
  ChainFlow,
  ChainFlowIbc,
  ChainOverview,
  ChainStatus,
  ChainValidator,
  ChainValidatorSlashing,
  DynamicBurnThresholdEntry,
  GovernanceStats,
  ObservabilityRealtime,
  ObservabilitySlo,
  LiquidityActivityItem,
  TreasuryLedgerEntry,
  TreasuryMetrics,
  TreasurySeriesRow,
  MallpointsMetrics,
  UncreditedSwapList,
  ValidatorPanel,
} from '../../../services/adminApi';
import { fmtNum, Modal, toast } from '../../../components/ui';
import { resolveContentLink, resolveProofLink } from '../../../services/proofLink';
import { getIbcOverview } from '../../../services/explorerApi';
import { marketplaceCatalog, type ListingKind, type ListingStatus, type ManagedListing, type ManageListResponse } from '../../../services/marketplaceCatalog';
// The same image component the storefront card uses, so moderator and buyer
// see the identical thing: the seller's photograph if there is one, the glyph
// only when there is not. ProductMedia.css arrives with it.
import { ListingImage } from '../../marketplace/ProductMedia';
import { store } from '../../../store/store';
import { config } from '../../../services/config';
import { AdminErrorBanner, AdminDataState, AdminTableFrame, collectErrors, amlAmountLabel, amlProvenance, displayPii, campaignBudgetLabel, campaignRateIsSet, campaignRateLabel, useAdminPoller } from '../adminShared';
import ReportsAdmin from './ReportsAdmin';
import ChainFlowMap from './ChainFlowMap';
import { formatInterval, summarizeBlockCadence } from './blockCadence';

export type Category =
  | 'users'
  | 'blockchain'
  | 'validator'
  | 'kyc'
  | 'mining'
  | 'treasury'
  | 'marketplace'
  | 'mlpts';

const CATEGORY_LABELS: Record<Category, string> = {
  users: 'Users',
  blockchain: 'Blockchain',
  validator: 'Validator',
  kyc: 'KYC & AML',
  mining: 'Mining & Badges',
  treasury: 'Treasury',
  marketplace: 'Marketplace',
  mlpts: 'MLPTS & Liquidity',
};

function timeAgo(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function formatKes(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B KES';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M KES';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k KES';
  return `${Math.round(n * 100) / 100} KES`;
}

function formatCommission(rate: string): string {
  const r = parseFloat(rate);
  if (isNaN(r)) return rate || '—';
  const pct = r * 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2)}%`;
}

function statusLabel(status: string): string {
  const s = status.replace(/^BOND_STATUS_/, '');
  return s.charAt(0) + s.slice(1).toLowerCase();
}

function formatTokens(t: string): string {
  const n = Number(t);
  if (!Number.isFinite(n)) return t || '—';
  return n.toLocaleString();
}

function errorFor(errors: ReturnType<typeof collectErrors>, endpoint: string): string | null {
  return errors.find((error) => error.endpoint === endpoint)?.message || null;
}

/** A populated `userId` comes back as an object, but old rows / unfilled
 *  refs are plain strings — normalize to a display email + raw id. */
function identityOf(ref: { _id: string; email: string; username: string | null } | string | null | undefined): { email: string; id: string | null } {
  if (!ref) return { email: '—', id: null };
  if (typeof ref === 'string') return { email: displayPii(ref), id: ref };
  return { email: displayPii(ref.email || ref._id) || '—', id: ref._id || null };
}

export default function CategoryPage({ category }: { category: Category }) {
  const me = store.state.user;
  const isSuper = me.role === 'superadmin';

  // Safety: if a category admin finds themselves here without the matching
  // adminCategory, surface the explanation instead of rendering the wrong UI.
  if (me.role === 'admin' && me.adminCategory !== category && me.adminCategory !== 'reports') {
    return (
      <section className="admin-access-denied" aria-labelledby="category-mismatch-title">
        <h2 id="category-mismatch-title">Category mismatch</h2>
        <p>
          You're signed in as a <b>{me.adminCategory}</b> admin, but this window is
          for <b>{category}</b>. Each admin is scoped to their own window.
        </p>
      </section>
    );
  }

  return (
    <div className="admin-category-page">
      <p className="admin-provenance">
        {CATEGORY_LABELS[category]} · server-scoped category data · {isSuper ? 'superadmin access' : 'assigned admin access'}
      </p>
      <Body category={category} />

      {/* Reports channel (sender side): category admins live in their
          category window without a chooser, so the compose + status
          surface is rendered here instead of as a separate top-level tab.
          The backend scopes /api/admin/reports to the JWT user, so each
          admin only ever sees their own reports. */}
      {!isSuper && <ReportsAdmin />}
    </div>
  );
}

function Body({ category }: { category: Category }) {
  switch (category) {
    case 'users':
      return <UsersAdmin />;
    case 'blockchain':
      return <BlockchainAdmin />;
    case 'validator':
      return <ValidatorAdmin />;
    case 'kyc':
      return <KycAdmin />;
    case 'mining':
      return <MiningAdmin />;
    case 'treasury':
      return <TreasuryAdmin />;
    case 'marketplace':
      return <MarketplaceAdmin />;
    case 'mlpts':
      return <MlptsAdmin />;
  }
}

// ============================================================================
// USERS — /api/admin/users (category:users) + /api/admin/users POST/PATCH (superadmin)
// ============================================================================

function UsersAdmin() {
  const me = store.state.user;
  const isSuper = me.role === 'superadmin';

  const [users, setUsers] = useState<AdminUser[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [banTarget, setBanTarget] = useState<AdminUser | null>(null);
  const [banReason, setBanReason] = useState('');
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState<ReturnType<typeof collectErrors>>([]);

  const load = async (q?: string) => {
    setLoading(true);
    const r = await adminApi.listUsers(q ? { search: q } : undefined);
    if (r.ok && r.data) {
      setUsers(r.data.users);
      setTotal(r.data.total);
    } else {
      toast(r.error || 'Failed to load users', false);
    }
    setErrors(collectErrors([['user list', r]]));
    setLoading(false);
  };

  useEffect(() => {
    void load();
  }, []);

  const ban = async () => {
    if (!banTarget) return;
    const r = await adminApi.banUser(banTarget._id, true, banReason.trim() || undefined);
    if (r.ok && r.data) {
      toast(`${r.data.user.email} banned`);
      setBanTarget(null);
      setBanReason('');
      void load(search);
    } else {
      toast(r.error || 'Failed to ban user', false);
    }
  };

  const unban = async (u: AdminUser) => {
    const r = await adminApi.banUser(u._id, false);
    if (r.ok) {
      toast(`${u.email} unbanned`);
      void load(search);
    } else {
      toast(r.error || 'Failed to unban', false);
    }
  };

  return (
    <>
      <AdminErrorBanner errors={errors} />

      <div className="card mt">
        <div className="sec-title">
          <h2>Accounts</h2>
          <span className="sub">{fmtNum(total)} users · live from MongoDB</span>
        </div>
        <div className="admin-toolbar">
          <input
            className="input"
            aria-label="Search users by email or username"
            placeholder="Search by email or username…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void load(search);
            }}
          />
          <button className="btn btn-ghost btn-sm" onClick={() => void load(search)}>
            Search
          </button>
        </div>
        <AdminDataState
          loading={loading && users.length === 0}
          error={users.length === 0 ? errors[0]?.message : null}
          empty={!loading && users.length === 0}
          loadingLabel="Loading accounts…"
          emptyTitle="No users match this search"
          emptyMessage="Try a different email, username or clear the search to see all accounts."
          onRetry={() => void load(search)}
        >
          <AdminTableFrame label="User accounts">
            <table className="tbl">
              <thead>
                <tr>
                  <th scope="col">User</th>
                  <th scope="col">Role</th>
                  <th scope="col">Joined</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u._id}>
                    <td>
                      {/* Accounts created before the username field was optional
                          carry their email in both columns, which rendered the
                          same string twice per row. Show the handle only when it
                          is actually a handle — otherwise the row is one name and
                          one email, which is what an admin is scanning for. */}
                      <b>{u.username && u.username !== u.email ? u.username : u.email}</b>
                      {u.username && u.username !== u.email && <div className="tiny">{u.email}</div>}
                    </td>
                    <td>{u.role}</td>
                    <td>{new Date(u.createdAt).toLocaleDateString()}</td>
                    <td>
                      {u.banned ? (
                        <span className="chip red">Banned</span>
                      ) : (
                        <span className="chip green">Active</span>
                      )}
                    </td>
                    <td>
                      {u.banned ? (
                        <button className="btn btn-ghost btn-sm" onClick={() => void unban(u)}>
                          Unban
                        </button>
                      ) : u.role !== 'superadmin' ? (
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={() => {
                            setBanTarget(u);
                            setBanReason('');
                          }}
                        >
                          Ban
                        </button>
                      ) : (
                        <span className="tiny" style={{ color: 'var(--txt-3)' }}>
                          —
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </AdminTableFrame>
        </AdminDataState>
      </div>

      {isSuper && <CreateCategoryAdmin onCreated={() => void load(search)} />}

      {banTarget && (
        <Modal title="Ban user" onClose={() => setBanTarget(null)}>
          <p style={{ fontSize: 13.5, color: 'var(--txt-2)' }}>
            Ban <b>{banTarget.email}</b>? They will be signed out and blocked from signing back in.
          </p>
          <label className="admin-field mt">
            <span>Ban reason (stored on the account)</span>
            <textarea
              className="input"
              rows={2}
              placeholder="Reason (stored on the account)…"
              value={banReason}
              onChange={(e) => setBanReason(e.target.value)}
            />
          </label>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setBanTarget(null)}>
              Cancel
            </button>
            <button className="btn btn-danger" onClick={() => void ban()}>
              Confirm ban
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function CreateCategoryAdmin({ onCreated }: { onCreated: () => void }) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [cat, setCat] = useState<Category>('kyc');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!email.trim() || !password.trim()) {
      toast('Email and password are required', false);
      return;
    }
    if (password.length < 10) {
      toast('Password must be at least 10 characters', false);
      return;
    }
    setBusy(true);
    const r = await adminApi.createCategoryAdmin({
      email: email.trim(),
      password,
      name: name.trim() || undefined,
      adminCategory: cat,
    });
    setBusy(false);
    if (r.ok && r.data) {
      toast(`Created ${cat} admin: ${r.data.user.email}`);
      setEmail('');
      setPassword('');
      setName('');
      onCreated();
    } else {
      toast(r.error || 'Failed to create admin', false);
    }
  };

  return (
    <div className="card mt">
      <div className="sec-title">
        <h2>Create category admin</h2>
        <span className="sub">Superadmin only — provision a new admin scoped to one window</span>
        <span className="chip gold" style={{ marginLeft: 'auto' }}>
          superadmin
        </span>
      </div>
      <div className="admin-form-grid">
        <label className="admin-field">
          <span>Email</span>
          <input
            className="input"
            type="email"
            autoComplete="off"
            placeholder="kyc-admin@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label className="admin-field">
          <span>Name (optional)</span>
          <input
            className="input"
            autoComplete="off"
            placeholder="Display name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="admin-field">
          <span>Password (at least 10 characters)</span>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder="Strong password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <label className="admin-field">
          <span>Category</span>
          <select
            className="input"
            value={cat}
            onChange={(e) => setCat(e.target.value as Category)}
          >
            <option value="users">Users</option>
            <option value="blockchain">Blockchain</option>
            <option value="validator">Validator</option>
            <option value="kyc">KYC &amp; AML</option>
            <option value="mining">Mining &amp; Badges</option>
            <option value="treasury">Treasury</option>
            <option value="marketplace">Marketplace</option>
            <option value="mlpts">MLPTS &amp; Liquidity</option>
            <option value="reports">Reports</option>
          </select>
        </label>
      </div>
      <button
        className="btn btn-primary mt"
        onClick={() => void submit()}
        disabled={busy}
        style={{ marginTop: 12 }}
      >
        {busy ? 'Creating…' : 'Create admin'}
      </button>
      <p className="tiny mt" style={{ color: 'var(--txt-3)' }}>
        The new admin will land on their category window on login. They cannot reach any other
        category window — server-side middleware enforces this on every request.
      </p>
    </div>
  );
}

// ============================================================================
// BLOCKCHAIN — /api/admin/chain/* (category:blockchain) + /api/admin/governance/stats
// ============================================================================

// Cosmos module params come back as JSON with stringified numbers ("0.5"),
// coin objects ({denom, amount}) and lists of them; one flattener keeps the
// param tables readable without dumping raw JSON.
function paramStr(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map((x) => paramStr(x)).join(', ');
  const o = v as Record<string, unknown>;
  if ('denom' in o && 'amount' in o) return `${formatTokens(String(o.amount))} ${String(o.denom)}`;
  return Object.entries(o).map(([k, val]) => `${k}: ${paramStr(val)}`).join(' · ');
}

function ParamRows({ rows }: { rows: [string, string][] }) {
  return (
    <table className="tbl">
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <th scope="row" style={{ width: 230, fontWeight: 500, textAlign: 'left', color: 'var(--txt-2)' }}>{k}</th>
            <td className="mono">{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ModuleBlock({ title, sub, rows }: { title: string; sub?: string; rows: [string, string][] | null }) {
  return (
    <div className="mt">
      <div className="sec-title">
        <h2 style={{ fontSize: 15 }}>{title}</h2>
        {sub && <span className="sub">{sub}</span>}
      </div>
      {rows ? (
        <ParamRows rows={rows} />
      ) : (
        <div className="m" style={{ color: 'var(--txt-3)' }}>
          Not registered on this node — the module is not compiled into the running binary.
        </div>
      )}
    </div>
  );
}

function proposalChip(status: string) {
  const s = status.replace(/^PROPOSAL_STATUS_/, '');
  if (s === 'PASSED') return <span className="chip green">passed</span>;
  if (s === 'REJECTED' || s === 'FAILED') return <span className="chip red">{s.toLowerCase()}</span>;
  if (s === 'VOTING_PERIOD') return <span className="chip gold">voting</span>;
  return <span className="chip">{s.toLowerCase().replace(/_/g, ' ')}</span>;
}

function tallyLabel(t: Record<string, string> | null): string {
  if (!t) return '—';
  const y = Number(t.yes) || 0;
  const n = Number(t.no) || 0;
  const ab = Number(t.abstain) || 0;
  const ve = Number(t.no_with_veto) || 0;
  if (!y && !n && !ab && !ve) return 'no votes yet';
  return `yes ${y.toLocaleString()} · no ${n.toLocaleString()} · abstain ${ab.toLocaleString()} · veto ${ve.toLocaleString()}`;
}

function BlockchainAdmin() {
  const [status, setStatus] = useState<ChainStatus | null>(null);
  const [blocks, setBlocks] = useState<ChainBlock[]>([]);
  const [validators, setValidators] = useState<ChainValidator[]>([]);
  const [bonded, setBonded] = useState('');
  const [validatorSlashing, setValidatorSlashing] = useState<ChainValidatorSlashing | null>(null);
  // /api/admin/governance/stats is requireCategory('blockchain') — works for
  // the blockchain category admin. /api/admin/dashboard was superadmin-only,
  // so category admins saw '—' here permanently.
  const [governance, setGovernance] = useState<GovernanceStats | null>(null);
  const [overview, setOverview] = useState<ChainOverview | null>(null);
  const [overviewFailed, setOverviewFailed] = useState<string[]>([]);
  const [flow, setFlow] = useState<ChainFlow | null>(null);
  const [flowError, setFlowError] = useState<string | null>(null);
  const [ibcFallback, setIbcFallback] = useState<ChainFlowIbc | null>(null);
  const [realtime, setRealtime] = useState<ObservabilityRealtime | null>(null);
  const [slo, setSlo] = useState<ObservabilitySlo | null>(null);
  const [errors, setErrors] = useState<ReturnType<typeof collectErrors>>([]);
  const [loading, setLoading] = useState(true);

  const load = async (refresh = false) => {
    // A refresh must not blank what the admin is reading: the spinner is for
    // the first paint only, and every branch below keeps the previous values
    // when a poll fails, so a one-off unreachable node shows stale-but-labelled
    // data instead of an empty "no blocks" panel.
    if (!refresh) setLoading(true);
    const [s, b, v, g, o, f] = await Promise.all([
      adminApi.getChainStatus(),
      adminApi.getChainBlocks(12),
      adminApi.getChainValidators(),
      adminApi.getGovernanceStats(),
      adminApi.getChainOverview(),
      adminApi.getChainFlow(),
    ]);
    if (s.ok && s.data) setStatus(s.data.status);
    if (b.ok && b.data) setBlocks(b.data.blocks);
    if (v.ok && v.data) {
      setValidators(v.data.validators);
      setBonded(v.data.bondedTokens);
      setValidatorSlashing(v.data.slashing ?? null);
    }
    if (g.ok && g.data) setGovernance(g.data.stats);
    if (o.ok && o.data) {
      setOverview(o.data.overview);
      setOverviewFailed(o.data.failed || []);
    }
    if (f.ok && f.data) {
      setFlow(f.data.flow);
      setFlowError(null);
    } else {
      setFlowError(f.error || 'no response');
    }
    // /chain/flow carries its own copy of the traffic counters. When a backend
    // build predates it, fall back to the public observability routes so the
    // user-ping half of the diagram still reads live.
    if (!(f.ok && f.data?.flow?.traffic)) {
      const [rt, sl] = await Promise.all([
        adminApi.getObservabilityRealtime(),
        adminApi.getObservabilitySlo(),
      ]);
      if (rt.ok && rt.data) setRealtime(rt.data);
      if (sl.ok && sl.data) setSlo(sl.data);
    }
    // Same story for IBC: backends that predate /chain/flow still expose the
    // public explorer read, so the interchain zone keeps live values.
    if (!(f.ok && f.data?.flow?.ibc)) {
      try {
        const overviewIbc = await getIbcOverview();
        setIbcFallback({
          reachable: true,
          height: overviewIbc.height,
          connections: overviewIbc.connections.map((c) => ({
            id: c.id,
            clientId: c.clientId,
            state: c.state,
            counterpartyClientId: c.counterparty.clientId,
            counterpartyConnectionId: c.counterparty.connectionId,
          })),
          channels: overviewIbc.channels.map((ch) => ({
            portId: ch.portId,
            channelId: ch.channelId,
            state: ch.state,
            version: ch.version,
            connectionHops: ch.connectionHops,
            counterpartyPortId: ch.counterparty.portId,
            counterpartyChannelId: ch.counterparty.channelId,
          })),
          counts: overviewIbc.counts,
          error: overviewIbc.errors.connections || overviewIbc.errors.channels || null,
        });
      } catch {
        // Keep the previous fallback; the diagram shows '—' on first failure.
      }
    }
    setErrors(collectErrors([
      ['chain status', s],
      ['recent blocks', b],
      ['validators', v],
      ['governance stats', g],
      ['chain overview', o],
    ]));
    setLoading(false);
  };

  useAdminPoller((refresh) => void load(refresh), 15000);

  const cadence = useMemo(() => summarizeBlockCadence(blocks), [blocks]);

  return (
    <>
      <AdminErrorBanner errors={errors} />

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="sec-title">
          <h2>Blockchain flow map</h2>
          <span className="sub">live topology — users &amp; pings, backend, memory, consensus, state and peers</span>
        </div>
        <ChainFlowMap
          status={status}
          blocks={blocks}
          overview={overview}
          validators={validators}
          governance={governance}
          flow={flow}
          ibcFallback={ibcFallback}
          realtime={realtime}
          slo={slo}
          loading={loading}
          flowError={flowError}
        />
      </div>

      <div className="stat-grid">
        <div className="card">
          <div className="card-label">Block Height</div>
          <div className="card-value">{status ? status.blockHeight.toLocaleString() : '—'}</div>
          <div className="card-sub">
            {status ? `${status.peerCount} peers · ${status.chainId}` : 'live from :1317'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Latest Block Time</div>
          <div className="card-value" style={{ fontSize: 18 }}>
            {status?.blockTime ? timeAgo(status.blockTime) : '—'}
          </div>
          <div className="card-sub">
            {status
              ? `${status.txCountInBlock} txs in latest block`
              : 'synced from tendermint'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Validators</div>
          <div className="card-value">{loading && !validators.length ? '—' : validators.length}</div>
          <div className="card-sub">{bonded ? formatTokens(bonded) : '—'} stake bonded</div>
        </div>
        <div className="card">
          <div className="card-label">Governance Proposals</div>
          <div className="card-value">
            {governance ? governance.voting : '—'}
          </div>
          <div className="card-sub">
            {governance ? `${governance.voting} voting · ${governance.passed} passed · ${governance.rejected} rejected` : 'x/gov proposals open'}
          </div>
        </div>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Node &amp; build</h2>
          <span className="sub">identity, sync state and build provenance from the running node</span>
          <button
            className="btn btn-ghost btn-sm"
            style={{ marginLeft: 'auto' }}
            onClick={() => void load()}
          >
            Refresh
          </button>
        </div>
        {overview?.node ? (
          <>
            <ParamRows rows={[
              ['Chain ID', overview.node.chainId || '—'],
              ['Moniker', overview.node.moniker || '—'],
              ['App version', overview.node.version || '—'],
              ['Cosmos SDK', overview.node.cosmosSdk || '—'],
              ['Go version', overview.node.goVersion || '—'],
              ['Git commit', overview.node.gitCommit || '—'],
              ['Build tags', overview.node.buildTags || '—'],
              ['Latest height', overview.sync?.latestHeight ? overview.sync.latestHeight.toLocaleString() : '—'],
              ['Catching up', overview.sync ? (overview.sync.catchingUp ? 'yes — node is still syncing' : 'no — node is caught up') : '—'],
              ['RPC peers', overview.sync?.rpcPeers != null ? String(overview.sync.rpcPeers) : '—'],
              ['Evidence records', overview.evidenceCount != null ? String(overview.evidenceCount) : '—'],
            ]} />
            {overviewFailed.length > 0 && (
              <p className="tiny" style={{ color: 'var(--txt-3)' }}>
                Queries this node did not answer: {overviewFailed.join(', ')}
              </p>
            )}
          </>
        ) : (
          <div className="m" style={{ color: 'var(--txt-3)' }}>
            {loading ? 'Loading node info…' : 'Node info unavailable — the chain REST endpoint did not answer.'}
          </div>
        )}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Block production</h2>
          <span className="sub">
            {cadence.bars.length > 0
              ? `${cadence.bars.length} intervals across ${blocks.length} recent blocks`
              : 'interval cadence and stall check from recent blocks'}
          </span>
        </div>
        <div className="block-cadence">
          <div className="block-cadence__summary">
            <div className="block-cadence__metric">
              <div className="card-label">Latest interval</div>
              <div className="block-cadence__value mono">{formatInterval(cadence.latest)}</div>
            </div>
            <div className="block-cadence__metric">
              <div className="card-label">Average interval</div>
              <div className="block-cadence__value mono">{formatInterval(cadence.average)}</div>
            </div>
            <div className="block-cadence__metric">
              <div className="card-label">Median interval</div>
              <div className="block-cadence__value mono">{formatInterval(cadence.median)}</div>
            </div>
            <div className="block-cadence__metric">
              <div className="card-label">Slowest interval</div>
              <div className="block-cadence__value mono">{formatInterval(cadence.max)}</div>
            </div>
          </div>
          <div className="block-cadence__chart" aria-hidden="true">
            {cadence.bars.length > 0 ? cadence.bars.map((bar) => (
              <div key={bar.height} className="block-cadence__col" title={`#${bar.height.toLocaleString()} · ${formatInterval(bar.seconds)}`}>
                <div
                  className={`block-cadence__bar${bar.latest ? ' is-latest' : ''}`}
                  style={{ height: `${bar.pct}%` }}
                />
              </div>
            )) : (
              <span className="tiny" style={{ color: 'var(--txt-3)', padding: 8 }}>
                Waiting for two timestamped blocks…
              </span>
            )}
          </div>
          <div className="block-cadence__status">
            <span className={`chip${cadence.status === 'producing' ? ' green' : cadence.status === 'stalled' ? ' red' : ''}`}>
              {cadence.status === 'producing' ? 'producing' : cadence.status === 'stalled' ? 'stalled' : 'awaiting data'}
            </span>
            <span className="tiny" style={{ color: 'var(--txt-3)' }}>
              {cadence.status === 'stalled'
                ? `No new block for ${formatInterval(cadence.latestAge)} — above the ${formatInterval(cadence.threshold)} stall threshold (3× median).`
                : cadence.status === 'producing' && cadence.latestTime
                  ? `Latest block #${cadence.latestHeight?.toLocaleString()} ${timeAgo(cadence.latestTime)} · median ${formatInterval(cadence.median)}.`
                  : 'Need at least two timestamped blocks to measure cadence.'}
            </span>
          </div>
        </div>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Recent blocks</h2>
          <span className="sub">Refreshed every 15s</span>
          <button
            className="btn btn-ghost btn-sm"
            style={{ marginLeft: 'auto' }}
            onClick={() => void load()}
          >
            Refresh
          </button>
        </div>
        <AdminDataState
          loading={loading && blocks.length === 0}
          error={blocks.length === 0 ? errorFor(errors, 'recent blocks') : null}
          empty={!loading && blocks.length === 0}
          loadingLabel="Loading finalized blocks…"
          emptyTitle="No block data available"
          emptyMessage="The chain returned no recent blocks. This does not mean the chain is stopped; check chain status and height."
          onRetry={() => void load()}
        >
          {blocks.map((b) => (
            <div key={b.height} className="list-row">
              <div className="grow">
                <div className="t mono">
                  #{b.height.toLocaleString()} — {b.txCount} txs
                </div>
                <div className="m tiny mono">
                  {b.hash.slice(0, 18)}… · {b.proposer}
                </div>
              </div>
              <span className="chip green">finalized</span>
              <span className="tiny" style={{ color: 'var(--txt-3)', marginLeft: 8 }}>
                {cadence.intervalByHeight[b.height] != null ? `${formatInterval(cadence.intervalByHeight[b.height])} · ` : ''}
                {timeAgo(b.time)}
              </span>
            </div>
          ))}
        </AdminDataState>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Validators</h2>
          <span className="sub">
            {validators.length} active · {bonded ? `${formatTokens(bonded)} stake` : '0'} bonded
            {validatorSlashing?.signedBlocksWindow
              ? ` · signing window ${validatorSlashing.signedBlocksWindow}`
              : ''}
          </span>
        </div>
        <AdminDataState
          loading={loading && validators.length === 0}
          error={validators.length === 0 ? errorFor(errors, 'validators') : null}
          empty={!loading && validators.length === 0}
          loadingLabel="Loading validator set…"
          emptyTitle="No validators returned"
          emptyMessage="The staking query completed without an active validator set."
          onRetry={() => void load()}
        >
          <AdminTableFrame label="Active chain validators">
            <table className="tbl">
              <thead>
                <tr>
                  <th scope="col">Moniker</th>
                  <th scope="col">Status</th>
                  <th scope="col">Uptime</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Commission</th>
                  <th scope="col">Min self-delegation</th>
                </tr>
              </thead>
              <tbody>
                {validators.map((v, i) => (
                  <tr key={v.operatorAddress || `${v.moniker}-${i}`}>
                    <td>
                      <b>{v.moniker}</b>
                      <div className="tiny mono">{v.consensusAddress}</div>
                    </td>
                    <td>
                      {v.tombstoned ? (
                        <span className="chip red">tombstoned</span>
                      ) : v.jailed ? (
                        <span className="chip red">jailed</span>
                      ) : (
                        <span className="chip green">{statusLabel(v.status)}</span>
                      )}
                    </td>
                    <td className="num">
                      {v.uptimePercent != null ? (
                        <>
                          <span>{v.uptimePercent.toFixed(1)}%</span>
                          <div className="tiny" style={{ color: 'var(--txt-3)' }}>
                            {v.missedBlocks != null ? `${v.missedBlocks} missed` : 'missed —'}
                            {v.signedBlocksWindow ? ` / ${v.signedBlocksWindow}` : ''}
                          </div>
                        </>
                      ) : (
                        <span style={{ color: 'var(--txt-3)' }}>—</span>
                      )}
                    </td>
                    <td className="num">{formatTokens(v.tokens)}</td>
                    <td className="num">
                      {formatCommission(v.commission)}
                      {v.commissionMaxRate && (
                        <div className="tiny" style={{ color: 'var(--txt-3)' }}>
                          max {formatCommission(v.commissionMaxRate)}
                        </div>
                      )}
                    </td>
                    <td className="num">
                      {v.minSelfDelegation != null ? formatTokens(v.minSelfDelegation) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </AdminTableFrame>
          {validatorSlashing && !validatorSlashing.reachable && (
            <p className="tiny" style={{ color: 'var(--txt-3)', marginTop: 8 }}>
              Signing records unavailable on this node — uptime is shown as — rather than assumed.
            </p>
          )}
        </AdminDataState>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Staking &amp; slashing parameters</h2>
          <span className="sub">live module params from x/staking and x/slashing</span>
        </div>
        <ModuleBlock
          title="Staking"
          sub="x/staking"
          rows={overview?.staking?.params ? [
            ['Bond denom', paramStr(overview.staking.params.bond_denom)],
            ['Unbonding time', paramStr(overview.staking.params.unbonding_time)],
            ['Max validators', paramStr(overview.staking.params.max_validators)],
            ['Max entries', paramStr(overview.staking.params.max_entries)],
            ['Historical entries', paramStr(overview.staking.params.historical_entries)],
            ['Min commission rate', paramStr(overview.staking.params.min_commission_rate)],
            ['Bonded tokens (pool)', paramStr(overview.staking.pool?.bonded_tokens)],
            ['Not bonded (pool)', paramStr(overview.staking.pool?.not_bonded_tokens)],
          ] : null}
        />
        <ModuleBlock
          title="Slashing"
          sub="x/slashing"
          rows={overview?.slashing ? [
            ['Signed blocks window', paramStr(overview.slashing.signed_blocks_window)],
            ['Min signed per window', paramStr(overview.slashing.min_signed_per_window)],
            ['Downtime jail duration', paramStr(overview.slashing.downtime_jail_duration)],
            ['Slash — double sign', paramStr(overview.slashing.slash_fraction_double_sign)],
            ['Slash — downtime', paramStr(overview.slashing.slash_fraction_downtime)],
          ] : null}
        />
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Tokenomics &amp; accounts</h2>
          <span className="sub">x/mint, x/distribution, x/auth and bank supply</span>
        </div>
        <ModuleBlock
          title="Mint"
          sub="emission schedule"
          rows={overview?.mint ? [
            ['Mint denom', paramStr(overview.mint.params.mint_denom)],
            ['Current inflation', paramStr(overview.mint.inflation)],
            ['Next inflation', paramStr(overview.mint.nextInflation)],
            ['Inflation rate change', paramStr(overview.mint.params.inflation_rate_change)],
            ['Inflation min / max', `${paramStr(overview.mint.params.inflation_min)} / ${paramStr(overview.mint.params.inflation_max)}`],
            ['Goal bonded', paramStr(overview.mint.params.goal_bonded)],
            ['Blocks per year', paramStr(overview.mint.params.blocks_per_year)],
          ] : null}
        />
        <ModuleBlock
          title="Distribution"
          sub="reward splits"
          rows={overview?.distribution ? [
            ['Community tax', paramStr(overview.distribution.community_tax)],
            ['Base proposer reward', paramStr(overview.distribution.base_proposer_reward)],
            ['Bonus proposer reward', paramStr(overview.distribution.bonus_proposer_reward)],
            ['Withdraw addr enabled', paramStr(overview.distribution.withdraw_addr_enabled)],
          ] : null}
        />
        <ModuleBlock
          title="Auth"
          sub="account &amp; tx limits"
          rows={overview?.auth ? [
            ['Max memo characters', paramStr(overview.auth.max_memo_characters)],
            ['Tx signature limit', paramStr(overview.auth.tx_sig_limit)],
            ['Tx size cost per byte', paramStr(overview.auth.tx_size_cost_per_byte)],
            ['Sig verify cost (secp256k1)', paramStr(overview.auth.sig_verify_cost_secp256k1)],
          ] : null}
        />
        {overview && overview.supply.length > 0 && (
          <div className="mt">
            <div className="sec-title">
              <h2 style={{ fontSize: 15 }}>Bank supply</h2>
              <span className="sub">raw amounts as reported by the chain (base units)</span>
            </div>
            <AdminTableFrame label="Total supply by denom">
              <table className="tbl">
                <thead>
                  <tr>
                    <th scope="col">Denom</th>
                    <th scope="col">Supply (base units)</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.supply.map((c) => (
                    <tr key={c.denom}>
                      <td className="mono">{c.denom}</td>
                      <td className="num mono">{formatTokens(c.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </AdminTableFrame>
          </div>
        )}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Governance parameters</h2>
          <span className="sub">x/gov voting, tallying and deposit rules</span>
        </div>
        <ModuleBlock
          title="Voting"
          sub="proposal voting window"
          rows={overview?.gov.voting ? [
            ['Voting period', paramStr(overview.gov.voting.voting_period)],
            ['Expedited voting period', paramStr(overview.gov.voting.expedited_voting_period)],
          ] : null}
        />
        <ModuleBlock
          title="Tallying"
          sub="pass / veto thresholds"
          rows={overview?.gov.tallying ? [
            ['Quorum', paramStr(overview.gov.tallying.quorum)],
            ['Pass threshold', paramStr(overview.gov.tallying.threshold)],
            ['Veto threshold', paramStr(overview.gov.tallying.veto_threshold)],
          ] : null}
        />
        <ModuleBlock
          title="Deposit"
          sub="proposal deposit rules"
          rows={overview?.gov.deposit ? [
            ['Minimum deposit', paramStr(overview.gov.deposit.min_deposit)],
            ['Max deposit period', paramStr(overview.gov.deposit.max_deposit_period)],
          ] : null}
        />
        {overview && overview.gov.proposals.length > 0 && (
          <div className="mt">
            <div className="sec-title">
              <h2 style={{ fontSize: 15 }}>Proposals</h2>
              <span className="sub">{overview.gov.proposals.length} on-chain proposals</span>
            </div>
            <AdminTableFrame label="All proposals on this chain">
              <table className="tbl">
                <thead>
                  <tr>
                    <th scope="col">ID</th>
                    <th scope="col">Title</th>
                    <th scope="col">Status</th>
                    <th scope="col">Voting ends</th>
                    <th scope="col">Tally</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.gov.proposals.map((p) => (
                    <tr key={p.id}>
                      <td className="mono">#{p.id}</td>
                      <td>{p.title || <span className="tiny" style={{ color: 'var(--txt-3)' }}>no title in proposal metadata</span>}</td>
                      <td>{proposalChip(p.status)}</td>
                      <td className="tiny">{p.votingEndTime ? new Date(p.votingEndTime).toLocaleString() : '—'}</td>
                      <td className="tiny">{tallyLabel(p.finalTallyResult)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </AdminTableFrame>
          </div>
        )}
      </div>
    </>
  );
}

// ============================================================================
// VALIDATOR — /api/admin/validators/panel + /applications (category:validator)
//
// The panel aggregates what "validators" actually means here: the real
// on-chain x/staking set, x/gov proposals, the sign-up application queue and
// the mines reviewer pool with its reputation stats. Approve/reject remains
// the only write — jail/unbond are validator-signed chain ops, not admin
// buttons, so none are offered.
// ============================================================================

function ValidatorAdmin() {
  const [apps, setApps] = useState<AdminValidatorApplication[]>([]);
  const [panel, setPanel] = useState<ValidatorPanel | null>(null);
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState<ReturnType<typeof collectErrors>>([]);
  const [statusFilter, setStatusFilter] = useState<'pending' | 'approved' | 'rejected'>('pending');
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [reviewing, setReviewing] = useState<string | null>(null);

  const load = async (status = statusFilter) => {
    setLoading(true);
    const [r, p] = await Promise.all([
      adminApi.listValidatorApplications(status),
      adminApi.getValidatorPanel(),
    ]);
    if (r.ok && r.data) setApps(r.data.applications);
    if (p.ok && p.data) setPanel(p.data);
    setErrors(collectErrors([
      [`validator applications (${status})`, r],
      ['validator panel', p],
    ]));
    setLoading(false);
  };

  useEffect(() => {
    void load(statusFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter]);

  const accept = async (id: string) => {
    setReviewing(id);
    const r = await adminApi.acceptReviewerProposal(id, reviewNotes[id]?.trim() || undefined);
    setReviewing(null);
    if (r.ok) {
      toast(r.data?.alreadyAccepted
        ? 'Reviewer proposal was already accepted'
        : 'Reviewer proposal accepted — applicant can now stake MLPTS to activate the seat');
      setReviewNotes((m) => {
        const { [id]: _, ...rest } = m;
        return rest;
      });
      void load(statusFilter);
    } else {
      toast(r.error || 'Failed to accept reviewer proposal', false);
    }
  };

  const review = async (id: string, action: 'approved' | 'rejected') => {
    setReviewing(id);
    const r = await adminApi.reviewValidatorApplication(id, action, reviewNotes[id]?.trim() || undefined);
    setReviewing(null);
    if (r.ok) {
      toast(`Application ${action}`);
      setReviewNotes((m) => {
        const { [id]: _, ...rest } = m;
        return rest;
      });
      void load(statusFilter);
    } else {
      toast(r.error || `Failed to ${action}`, false);
    }
  };

  const modeById = new Map((panel?.applications || []).map((a) => [a._id, a]));
  const bondedCount = panel?.chainValidators.filter((v) => v.status === 'BOND_STATUS_BONDED').length ?? null;
  const pendingApps = panel?.applications.filter((a) => a.status === 'pending').length ?? null;
  const activeReviewers = panel?.reviewers.filter((r) => r.stakeStatus === 'active').length ?? null;
  const openProposals = panel
    ? panel.proposals.filter((p) => p.status === 'PROPOSAL_STATUS_VOTING_PERIOD' || p.status === 'PROPOSAL_STATUS_DEPOSIT_PERIOD').length
    : null;

  return (
    <>
      <AdminErrorBanner errors={errors} />

      <div className="stat-grid">
        <div className="card">
          <div className="card-label">On-chain validators</div>
          <div className="card-value">{bondedCount ?? '—'}</div>
          <div className="card-sub">
            {panel ? (panel.chainReachable ? `${panel.chainValidators.length} in the staking set · live from x/staking` : 'chain did not answer') : 'loading…'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Pending reviewer proposals</div>
          <div className="card-value">{pendingApps ?? '—'}</div>
          <div className="card-sub">ValidatorApplication review queue</div>
        </div>
        <div className="card">
          <div className="card-label">Active reviewers</div>
          <div className="card-value">{activeReviewers ?? '—'}</div>
          <div className="card-sub">{panel ? `${panel.reviewers.length} in the pool · MLPTS stake required` : 'mines review pool'}</div>
        </div>
        <div className="card">
          <div className="card-label">Open proposals</div>
          <div className="card-value">{openProposals ?? '—'}</div>
          <div className="card-sub">{panel ? `${panel.proposals.length} total on-chain` : 'x/gov proposals'}</div>
        </div>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>On-chain validator set</h2>
          <span className="sub">the operators actually running nodes — refresh for live state</span>
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => void load(statusFilter)}>
            Refresh
          </button>
        </div>
        <AdminDataState
          loading={loading && !panel}
          error={!loading && panel ? (panel.chainReachable ? null : 'The chain REST endpoint did not answer — validator set unavailable.') : null}
          empty={!loading && !!panel && panel.chainReachable && panel.chainValidators.length === 0}
          loadingLabel="Loading the staking set…"
          emptyTitle="No validators on this chain"
          emptyMessage="x/staking returned an empty validator set."
          onRetry={() => void load(statusFilter)}
        >
          {panel && panel.chainValidators.length > 0 && (
            <AdminTableFrame label="Live validator set from x/staking">
              <table className="tbl">
                <thead>
                  <tr>
                    <th scope="col">Moniker</th>
                    <th scope="col">Status</th>
                    <th scope="col">Tokens</th>
                    <th scope="col">Delegator shares</th>
                    <th scope="col">Commission</th>
                    <th scope="col">Min self-delegation</th>
                  </tr>
                </thead>
                <tbody>
                  {panel.chainValidators.map((v) => (
                    <tr key={v.operatorAddress || v.moniker}>
                      <td>
                        <b>{v.moniker}</b>
                        <div className="tiny mono">{v.operatorAddress}</div>
                      </td>
                      <td>
                        {v.jailed ? (
                          <span className="chip red">jailed</span>
                        ) : (
                          <span className={`chip ${v.status === 'BOND_STATUS_BONDED' ? 'green' : 'gold'}`}>{statusLabel(v.status)}</span>
                        )}
                      </td>
                      <td className="num">{formatTokens(v.tokens)}</td>
                      <td className="num">{formatTokens(v.delegatorShares)}</td>
                      <td className="num">{formatCommission(v.commission)} <span className="tiny" style={{ color: 'var(--txt-3)' }}>max {formatCommission(v.commissionMaxRate)}</span></td>
                      <td className="num">{formatTokens(v.minSelfDelegation)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </AdminTableFrame>
          )}
        </AdminDataState>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Governance proposals</h2>
          <span className="sub">every proposal on this chain, from x/gov</span>
        </div>
        <AdminDataState
          loading={loading && !panel}
          error={!loading && panel ? (panel.chainReachable ? null : 'The chain REST endpoint did not answer — proposals unavailable.') : null}
          empty={!loading && !!panel && panel.chainReachable && panel.proposals.length === 0}
          loadingLabel="Loading proposals…"
          emptyTitle="No proposals submitted yet"
          emptyMessage="Nothing has been proposed on this chain. Proposals appear here the moment x/gov records one."
          onRetry={() => void load(statusFilter)}
        >
          {panel && panel.proposals.length > 0 && (
            <AdminTableFrame label="All on-chain proposals">
              <table className="tbl">
                <thead>
                  <tr>
                    <th scope="col">ID</th>
                    <th scope="col">Title</th>
                    <th scope="col">Status</th>
                    <th scope="col">Voting ends</th>
                    <th scope="col">Tally</th>
                  </tr>
                </thead>
                <tbody>
                  {panel.proposals.map((p) => (
                    <tr key={p.id}>
                      <td className="mono">#{p.id}</td>
                      <td>{p.title || <span className="tiny" style={{ color: 'var(--txt-3)' }}>no title in proposal metadata</span>}</td>
                      <td>{proposalChip(p.status)}</td>
                      <td className="tiny">{p.votingEndTime ? new Date(p.votingEndTime).toLocaleString() : '—'}</td>
                      <td className="tiny">{tallyLabel(p.finalTallyResult)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </AdminTableFrame>
          )}
        </AdminDataState>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>{statusFilter === 'pending' ? 'Pending reviewer proposals' : `${statusFilter} reviewer proposals`}</h2>
          <span className="sub">{apps.length} shown · accept grants the approval half; the applicant must then stake MLPTS to activate review duties · POST /api/admin/reviewers/proposals/:id/accept</span>
          <span className="admin-inline-actions" style={{ marginLeft: 'auto' }}>
            {(['pending', 'approved', 'rejected'] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={statusFilter === s}
                className={`btn btn-sm ${statusFilter === s ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setStatusFilter(s)}
              >
                {s.charAt(0).toUpperCase() + s.slice(1)}
              </button>
            ))}
          </span>
          <button className="btn btn-ghost btn-sm" onClick={() => void load(statusFilter)}>
            Refresh
          </button>
        </div>
        <AdminDataState
          loading={loading && apps.length === 0}
          error={apps.length === 0 ? errorFor(errors, `validator applications (${statusFilter})`) : null}
          empty={!loading && apps.length === 0}
          loadingLabel="Loading reviewer proposals…"
          emptyTitle={`No ${statusFilter} reviewer proposals`}
          emptyMessage="The reviewer proposal queue returned no records for this status."
          onRetry={() => void load(statusFilter)}
        >
          {apps.map((a) => {
            const enriched = modeById.get(a._id);
            return (
              <div key={a._id} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <div className="admin-inline-actions" style={{ justifyContent: 'space-between' }}>
                  <div>
                    <div className="t mono">{a.moniker}</div>
                    <div className="m tiny mono">
                      {a.applicantAddress} → {a.validatorAddress || 'no validator address given'}
                    </div>
                  </div>
                  <span className={`chip ${a.status === 'approved' ? 'green' : a.status === 'rejected' ? 'red' : 'gold'}`}>
                    {a.status || statusFilter}
                  </span>
                </div>
                {enriched && (
                  <div className="admin-inline-actions tiny" style={{ color: 'var(--txt-2)' }}>
                    <span className="chip">{enriched.nodeMode}</span>
                    {enriched.onChainBonded && <span className="chip green">bonded on-chain</span>}
                    <span>self-delegation {formatTokens(enriched.selfDelegationAmount || '0')} {enriched.denom || ''}</span>
                    {enriched.delegationsCount > 0 && <span>{enriched.delegationsCount} delegation{enriched.delegationsCount === 1 ? '' : 's'} on-chain</span>}
                  </div>
                )}
                <label className="admin-field mt">
                  <span>Review notes (optional)</span>
                  <textarea
                    className="input"
                    rows={2}
                    placeholder="Review notes (optional)…"
                    value={reviewNotes[a._id] ?? ''}
                    onChange={(e) =>
                      setReviewNotes((m) => ({ ...m, [a._id]: e.target.value }))
                    }
                  />
                </label>
                <div className="admin-inline-actions mt">
                  {a.status === 'pending' ? (
                    <>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => void accept(a._id)}
                        disabled={reviewing === a._id}
                      >
                        Accept reviewer proposal
                      </button>
                      <button
                        className="btn btn-danger btn-sm"
                        onClick={() => void review(a._id, 'rejected')}
                        disabled={reviewing === a._id}
                      >
                        Reject
                      </button>
                    </>
                  ) : (
                    <span className="tiny" style={{ color: 'var(--txt-2)' }}>
                      {a.status === 'approved'
                        ? `accepted${a.reviewer ? ` by ${a.reviewer}` : ''}${a.reviewedAt ? ` · ${timeAgo(a.reviewedAt)}` : ''}`
                        : `rejected${a.reviewer ? ` by ${a.reviewer}` : ''}${a.reviewedAt ? ` · ${timeAgo(a.reviewedAt)}` : ''}`}
                    </span>
                  )}
                  <span className="tiny" style={{ color: 'var(--txt-3)' }}>
                    submitted {timeAgo(a.submittedAt)}
                  </span>
                </div>
              </div>
            );
          })}
        </AdminDataState>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Reviewer pool &amp; reputation</h2>
          <span className="sub">mines task reviewers — stake, voting record and earnings</span>
        </div>
        <AdminDataState
          loading={loading && !panel}
          error={null}
          empty={!loading && !!panel && panel.reviewers.length === 0}
          loadingLabel="Loading reviewer pool…"
          emptyTitle="No reviewer accounts yet"
          emptyMessage="Reviewers appear here once someone stakes MLPTS to join the mines review pool."
          onRetry={() => void load(statusFilter)}
        >
          {panel && panel.reviewers.length > 0 && (
            <AdminTableFrame label="Review pool sorted by reputation">
              <table className="tbl">
                <thead>
                  <tr>
                    <th scope="col">Reviewer</th>
                    <th scope="col">Stake</th>
                    <th scope="col">Status</th>
                    <th scope="col">Reputation</th>
                    <th scope="col">Assigned / voted</th>
                    <th scope="col">Approval rate</th>
                    <th scope="col">Response rate</th>
                    <th scope="col">Earnings</th>
                    <th scope="col">Last vote</th>
                  </tr>
                </thead>
                <tbody>
                  {panel.reviewers.map((r, i) => (
                    <tr key={`${r.moniker}-${i}`}>
                      <td>
                        <b>{r.moniker}</b>
                        <div className="tiny mono">{displayPii(r.email)}</div>
                        {!r.approvedApplication && <div className="tiny" style={{ color: 'var(--gold)' }}>no approved application on file</div>}
                      </td>
                      <td className="num">{r.stakedAmount} MLPTS</td>
                      <td>
                        <span className={`chip ${r.stakeStatus === 'active' ? 'green' : r.stakeStatus === 'suspended' ? 'red' : 'gold'}`}>{r.stakeStatus}</span>
                      </td>
                      <td className="num">{r.miningReputation}/100</td>
                      <td className="num">{r.tasksAssigned} / {r.tasksVoted}</td>
                      <td className="num">{r.tasksVoted ? `${Math.round(r.approvalRate)}%` : '—'}</td>
                      <td className="num">{r.tasksAssigned ? `${Math.round(r.responseRate)}%` : '—'}</td>
                      <td className="num">{r.totalEarnings} MLPTS</td>
                      <td className="tiny">{r.lastVoteAt ? timeAgo(r.lastVoteAt) : 'never'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </AdminTableFrame>
          )}
        </AdminDataState>
      </div>
    </>
  );
}

// ============================================================================
// KYC — /api/admin/kyc/*, /api/admin/aml-reviews/*, /api/admin/structuring-flags
// (categories: kyc; structuring flags are shared with treasury)
//
// The full compliance flow lives here: pending KYC submissions → pending AML
// reviews → decision history (Reviewed tab) → structuring flags (same
// section the treasury window shows, so AML admins see the whole picture).
// ============================================================================

function KycAdmin() {
  const [tab, setTab] = useState<'kyc' | 'aml' | 'reviewed' | 'flags'>('kyc');
  const [kyc, setKyc] = useState<AdminKycSubmission[]>([]);
  const [aml, setAml] = useState<AdminAmlReview[]>([]);
  const [reviewedKyc, setReviewedKyc] = useState<AdminReviewedKyc[]>([]);
  const [reviewedAml, setReviewedAml] = useState<AdminReviewedAml[]>([]);
  const [reviewedPage, setReviewedPage] = useState(0);
  const [reviewedTotal, setReviewedTotal] = useState({ kyc: 0, aml: 0 });
  const [flags, setFlags] = useState<AdminStructuringFlag[]>([]);
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState<ReturnType<typeof collectErrors>>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [expandedUser, setExpandedUser] = useState<string | null>(null);
  const [userDetail, setUserDetail] = useState<Record<string, AdminKycUserDetail | 'loading' | 'error'>>({});

  // The two pending queues are what change underneath an admin; the reviewed
  // history only changes when this admin records a decision. They are read
  // apart from each other so the background refresh can re-check the queues
  // without resetting the reviewed list back to page 1 — the old combined
  // `load(0)` on a timer discarded rows the "Load more" button had just
  // appended, and it fired five endpoint fan-outs per tick where two do the
  // job. `setErrors` merges by endpoint so a queue failure cannot erase a
  // banner about the reviewed panels, or the other way round.
  const REVIEWED_ENDPOINTS = ['reviewed KYC decisions', 'reviewed AML decisions'];

  const loadQueues = async () => {
    const [k, a, f] = await Promise.all([
      adminApi.listPendingKyc(),
      adminApi.listPendingAmlReviews(),
      adminApi.listStructuringFlags(false),
    ]);
    if (k.ok && k.data) setKyc(k.data.submissions);
    if (a.ok && a.data) setAml(a.data.reviews);
    if (f.ok && f.data) setFlags(f.data.flags);
    setErrors((prev) => [
      ...prev.filter((e) => REVIEWED_ENDPOINTS.includes(e.endpoint)),
      ...collectErrors([
        ['pending KYC submissions', k],
        ['pending AML reviews', a],
        ['structuring flags', f],
      ]),
    ]);
  };

  const loadReviewed = async (page: number) => {
    const [rk, ra] = await Promise.all([
      adminApi.listReviewedKyc({ page, limit: 25 }),
      adminApi.listReviewedAml({ page, limit: 25 }),
    ]);
    if (rk.ok && rk.data) {
      setReviewedKyc((prev) => (page === 0 ? rk.data!.submissions : [...prev, ...rk.data!.submissions]));
      setReviewedTotal((t) => ({ ...t, kyc: rk.data!.total }));
    }
    if (ra.ok && ra.data) {
      setReviewedAml((prev) => (page === 0 ? ra.data!.reviews : [...prev, ...ra.data!.reviews]));
      setReviewedTotal((t) => ({ ...t, aml: ra.data!.total }));
    }
    setReviewedPage(page);
    setErrors((prev) => [
      ...prev.filter((e) => !REVIEWED_ENDPOINTS.includes(e.endpoint)),
      ...collectErrors([
        ['reviewed KYC decisions', rk],
        ['reviewed AML decisions', ra],
      ]),
    ]);
  };

  const load = async (page = 0) => {
    setLoading(true);
    await Promise.all([loadQueues(), loadReviewed(page)]);
    setLoading(false);
  };

  useEffect(() => {
    void load(0);
  }, []);

  // Queues only: the reviewed history keeps whatever page the admin paged to.
  useAdminPoller(() => void loadQueues(), 30000, [], { skipInitial: true });

  const toggleUserDetail = async (userId: string) => {
    if (expandedUser === userId) {
      setExpandedUser(null);
      return;
    }
    setExpandedUser(userId);
    if (userDetail[userId] && userDetail[userId] !== 'error') return;
    setUserDetail((m) => ({ ...m, [userId]: 'loading' }));
    const r = await adminApi.getKycUserDetail(userId);
    if (r.ok && r.data) {
      setUserDetail((m) => ({ ...m, [userId]: r.data! }));
    } else {
      toast(r.error || 'Failed to load user detail', false);
      setUserDetail((m) => ({ ...m, [userId]: 'error' }));
    }
  };

  const reviewKyc = async (id: string, action: 'approved' | 'rejected') => {
    setBusy(id);
    const r = await adminApi.reviewKyc(id, action, notes[id]?.trim() || undefined);
    setBusy(null);
    if (r.ok) {
      toast(`KYC ${action}`);
      setNotes((m) => {
        const { [id]: _n, ...rest } = m;
        return rest;
      });
      void load(0);
    } else {
      toast(r.error || 'Failed', false);
    }
  };

  const reviewAml = async (id: string, action: 'approved' | 'rejected') => {
    setBusy(id);
    const r = await adminApi.reviewAmlSubmission(id, action, notes[id]?.trim() || undefined);
    setBusy(null);
    if (r.ok) {
      toast(`AML ${action}`);
      setNotes((m) => {
        const { [id]: _, ...rest } = m;
        return rest;
      });
      void load(0);
    } else {
      toast(r.error || 'Failed', false);
    }
  };

  const acknowledgeFlag = async (id: string) => {
    const r = await adminApi.acknowledgeStructuringFlag(id);
    if (r.ok) {
      toast('Flag acknowledged');
      void load(0);
    } else {
      toast(r.error || 'Failed', false);
    }
  };

  const docUrl = (kycId: string, side: 'front' | 'back' | 'document') =>
    `${config.apiBaseUrl}/api/kyc/document/${encodeURIComponent(kycId)}?side=${side}`;

  return (
    <>
      <div className="admin-inline-actions" style={{ marginBottom: 16 }}>
        {([
          ['kyc', `KYC submissions (${kyc.length})`],
          ['aml', `AML reviews (${aml.length})`],
          ['reviewed', `Reviewed (${reviewedKyc.length + reviewedAml.length}/${reviewedTotal.kyc + reviewedTotal.aml})`],
          ['flags', `Structuring flags (${flags.length})`],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={tab === key}
            className={`btn btn-sm ${tab === key ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <AdminErrorBanner errors={errors} />

      {tab === 'kyc' && (
        <div className="card">
          <div className="sec-title">
            <h2>KYC submissions</h2>
            <span className="sub">{kyc.length} pending · every 30s</span>
          </div>
          <AdminDataState
            loading={loading && kyc.length === 0}
            error={kyc.length === 0 ? errorFor(errors, 'pending KYC submissions') : null}
            empty={!loading && kyc.length === 0}
            loadingLabel="Loading identity submissions…"
            emptyTitle="No pending KYC submissions"
            emptyMessage="New identity submissions will appear here for review."
            onRetry={() => void load(0)}
          >
          {kyc.map((k) => {
            const who = identityOf(k.userId);
            const aml = amlProvenance(k);
            return (
            <div key={k._id} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <div>
                  <div className="t">{k.firstName} {k.lastName}</div>
                  <div className="m tiny">
                    applicant: {who.email}{' '}
                    {who.id && (
                      <button
                        className="btn btn-ghost btn-sm"
                        style={{ marginLeft: 6, padding: '2px 8px' }}
                        onClick={() => void toggleUserDetail(who.id!)}
                        title="Account status, KYC history and AML count for this user"
                      >
                        {expandedUser === who.id ? 'Hide user detail' : 'User detail'}
                      </button>
                    )}
                  </div>
                  <div className="m tiny mono">
                    {k.idType} · {k.idNumber}
                  </div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                  <span className={`chip ${k.riskLevel === 'high' ? 'red' : k.riskLevel === 'medium' ? 'gold' : 'green'}`}>
                    risk: {k.riskLevel}
                  </span>
                  <span
                    className="tiny mono"
                    title={aml.title}
                    style={{ color: aml.unscreened ? 'var(--txt-3)' : 'var(--txt-2)', maxWidth: 260, textAlign: 'right' }}
                  >
                    {aml.text}
                  </span>
                </div>
              </div>

              {who.id && expandedUser === who.id && (
                <div className="card" style={{ padding: 12, marginTop: 8, background: 'rgba(255,255,255,0.03)' }}>
                  {userDetail[who.id] === 'loading' && <span className="tiny">loading…</span>}
                  {userDetail[who.id] === 'error' && <span className="tiny" style={{ color: 'var(--danger, #FF7A70)' }}>Couldn't load this user.</span>}
                  {userDetail[who.id] && userDetail[who.id] !== 'loading' && userDetail[who.id] !== 'error' && (
                    <div className="tiny" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 6 }}>
                      <div><b>Account</b><div>{(userDetail[who.id] as AdminKycUserDetail).user.email}</div></div>
                      <div><b>Status</b><div>{(userDetail[who.id] as AdminKycUserDetail).user.banned ? 'banned' : 'active'} · joined {new Date((userDetail[who.id] as AdminKycUserDetail).user.createdAt).toLocaleDateString()}</div></div>
                      <div><b>KYC level</b><div>{(userDetail[who.id] as AdminKycUserDetail).user.kycLevel} · {(userDetail[who.id] as AdminKycUserDetail).kyc.total} submission(s)</div></div>
                      <div><b>AML reviews</b><div>{(userDetail[who.id] as AdminKycUserDetail).aml.total} total · {(userDetail[who.id] as AdminKycUserDetail).aml.pending} pending</div></div>
                    </div>
                  )}
                </div>
              )}

              <div className="tiny mono" style={{ marginTop: 4, color: 'var(--txt-3)' }}>
                ID documents:{' '}
                <a href={docUrl(k._id, 'front')} target="_blank" rel="noreferrer">view front</a>
                {' · '}
                <a href={docUrl(k._id, 'back')} target="_blank" rel="noreferrer">view back</a>
                {' · '}
                <a href={docUrl(k._id, 'document')} target="_blank" rel="noreferrer">legacy single doc</a>
                <span style={{ marginLeft: 8, color: 'var(--txt-3)' }}>(served by /api/kyc/document — access is audited)</span>
              </div>
              <label className="admin-field mt">
                <span>Review notes (optional)</span>
                <textarea
                  className="input"
                  rows={2}
                  placeholder="Review notes (optional)…"
                  value={notes[k._id] ?? ''}
                  onChange={(e) => setNotes((m) => ({ ...m, [k._id]: e.target.value }))}
                />
              </label>
              <div className="admin-inline-actions mt">
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => void reviewKyc(k._id, 'approved')}
                  disabled={busy === k._id}
                >
                  Approve
                </button>
                <button
                  className="btn btn-danger btn-sm"
                  onClick={() => void reviewKyc(k._id, 'rejected')}
                  disabled={busy === k._id}
                >
                  Reject
                </button>
                <span className="tiny" style={{ color: 'var(--txt-3)' }}>
                  submitted {timeAgo(k.submittedAt)}
                </span>
              </div>
            </div>
            );
          })}
          </AdminDataState>
        </div>
      )}

      {tab === 'aml' && (
        <div className="card">
          <div className="sec-title">
            <h2>AML reviews</h2>
            <span className="sub">{aml.length} pending · triggered by withdrawal cash-out checks</span>
          </div>
          <AdminDataState
            loading={loading && aml.length === 0}
            error={aml.length === 0 ? errorFor(errors, 'pending AML reviews') : null}
            empty={!loading && aml.length === 0}
            loadingLabel="Loading AML reviews…"
            emptyTitle="No pending AML reviews"
            emptyMessage="Withdrawal reviews that need a decision will appear here."
            onRetry={() => void load(0)}
          >
          {aml.map((r) => {
            const who = identityOf(r.userId);
            return (
            <div key={r._id} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <div>
                <div className="t mono">{r.walletAddress}</div>
                <div className="m tiny">
                  user: {who.email} · triggered at {amlAmountLabel(r.triggerAmountKes)} · source: {r.fundsSource}
                </div>
                {!r.triggerAmountKes && (
                  <div className="tiny" style={{ color: 'var(--gold, #f3ba2f)' }}>
                    The client-supplied amount was not recorded on this submission — verify the real
                    withdrawal amount in the Treasury window before deciding.
                  </div>
                )}
                <div className="m tiny" style={{ marginTop: 4 }}>{r.narrative}</div>
                {r.documentRef && (
                  <div className="tiny mono" style={{ color: 'var(--txt-3)', marginTop: 4 }}>
                    ref: <a href={`${config.apiBaseUrl}/api/admin/proof/${encodeURIComponent(r.documentRef)}`} target="_blank" rel="noreferrer">{r.documentRef}</a>
                  </div>
                )}
              </div>
              <label className="admin-field mt">
                <span>Review notes (optional)</span>
                <textarea
                  className="input"
                  rows={2}
                  placeholder="Review notes (optional)…"
                  value={notes[r._id] ?? ''}
                  onChange={(e) => setNotes((m) => ({ ...m, [r._id]: e.target.value }))}
                />
              </label>
              <div className="admin-inline-actions mt">
                <button
                  className="btn btn-primary btn-sm"
                  onClick={() => void reviewAml(r._id, 'approved')}
                  disabled={busy === r._id}
                >
                  Approve
                </button>
                <button
                  className="btn btn-danger btn-sm"
                  onClick={() => void reviewAml(r._id, 'rejected')}
                  disabled={busy === r._id}
                >
                  Reject
                </button>
                <span className="tiny" style={{ color: 'var(--txt-3)' }}>
                  submitted {timeAgo(r.submittedAt)}
                </span>
              </div>
            </div>
            );
          })}
          </AdminDataState>
        </div>
      )}

      {tab === 'reviewed' && (
        <>
          <div className="card">
            <div className="sec-title">
              <h2>Reviewed KYC decisions</h2>
              <span className="sub">{reviewedKyc.length} of {reviewedTotal.kyc} shown — newest first</span>
            </div>
            <AdminDataState
              loading={loading && reviewedKyc.length === 0}
              error={reviewedKyc.length === 0 ? errorFor(errors, 'reviewed KYC decisions') : null}
              empty={!loading && reviewedKyc.length === 0}
              loadingLabel="Loading reviewed KYC decisions…"
              emptyTitle="No KYC decisions recorded yet"
              emptyMessage="Completed reviews and their proof will be listed here."
              onRetry={() => void loadReviewed(0)}
            >
            <AdminTableFrame label="Reviewed KYC decisions">
              <table className="tbl">
                <thead>
                  <tr><th scope="col">Applicant</th><th scope="col">Name</th><th scope="col">Decision</th><th scope="col">Decided by</th><th scope="col">When</th><th scope="col">Proof</th><th scope="col">Notes</th></tr>
                </thead>
                <tbody>
                  {reviewedKyc.map((k) => {
                    const who = identityOf(k.userId);
                    const by = identityOf(k.reviewedBy);
                    return (
                      <tr key={k._id}>
                        <td className="tiny">{who.email}</td>
                        <td>{k.firstName} {k.lastName}</td>
                        <td>
                          <span className={`chip ${k.status === 'approved' ? 'green' : 'red'}`}>{k.status}</span>
                        </td>
                        <td className="tiny">{by.email}</td>
                        <td className="tiny">{k.reviewedAt ? new Date(k.reviewedAt).toLocaleString() : '—'}</td>
                        <td className="tiny">
                          {k.reviewedScreenshotRef ? (
                            <a href={`${config.apiBaseUrl}/api/admin/proof/${encodeURIComponent(k.reviewedScreenshotRef)}`} target="_blank" rel="noreferrer">screenshot</a>
                          ) : '—'}
                        </td>
                        <td className="tiny" style={{ maxWidth: 220 }}>{k.notes || '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </AdminTableFrame>
            </AdminDataState>
          </div>

          <div className="card mt">
            <div className="sec-title">
              <h2>Reviewed AML decisions</h2>
              <span className="sub">{reviewedAml.length} of {reviewedTotal.aml} shown</span>
            </div>
            <AdminDataState
              loading={loading && reviewedAml.length === 0}
              error={reviewedAml.length === 0 ? errorFor(errors, 'reviewed AML decisions') : null}
              empty={!loading && reviewedAml.length === 0}
              loadingLabel="Loading reviewed AML decisions…"
              emptyTitle="No AML decisions recorded yet"
              emptyMessage="Completed AML reviews will be listed here with the deciding administrator."
              onRetry={() => void loadReviewed(0)}
            >
            <AdminTableFrame label="Reviewed AML decisions">
              <table className="tbl">
                <thead>
                  <tr><th scope="col">User</th><th scope="col">Wallet</th><th scope="col">Amount</th><th scope="col">Decision</th><th scope="col">Decided by</th><th scope="col">When</th><th scope="col">Notes</th></tr>
                </thead>
                <tbody>
                  {reviewedAml.map((r) => {
                    const who = identityOf(r.userId);
                    const by = identityOf(r.reviewedBy);
                    return (
                      <tr key={r._id}>
                        <td className="tiny">{who.email}</td>
                        <td className="tiny mono">{r.walletAddress ? `${r.walletAddress.slice(0, 12)}…${r.walletAddress.slice(-6)}` : '—'}</td>
                        <td className="num tiny">{amlAmountLabel(r.triggerAmountKes)}</td>
                        <td>
                          <span className={`chip ${r.status === 'approved' ? 'green' : 'red'}`}>{r.status}</span>
                        </td>
                        <td className="tiny">{by.email}</td>
                        <td className="tiny">{r.reviewedAt ? new Date(r.reviewedAt).toLocaleString() : '—'}</td>
                        <td className="tiny" style={{ maxWidth: 220 }}>{r.reviewNotes || '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </AdminTableFrame>
            </AdminDataState>
          </div>

          {(reviewedKyc.length < reviewedTotal.kyc || reviewedAml.length < reviewedTotal.aml) && (
            <button className="btn btn-ghost btn-sm mt" onClick={() => void loadReviewed(reviewedPage + 1)}>
              Load more decisions
            </button>
          )}
        </>
      )}

      {tab === 'flags' && (
        <div className="card">
          <div className="sec-title">
            <h2>Structuring flags</h2>
            <span className="sub">{flags.length} unacknowledged · also visible in the Treasury window</span>
          </div>
          <p className="tiny" style={{ color: 'var(--txt-3)', margin: '0 0 8px' }}>
            Raised automatically when one wallet's cumulative cash-outs exceed the structuring threshold
            inside a rolling window. Acknowledging here records the AML review; withdrawal-level detail
            lives in <a href="#/admin?cat=treasury">the Treasury window</a>.
          </p>
          <AdminDataState
            loading={loading && flags.length === 0}
            error={flags.length === 0 ? errorFor(errors, 'structuring flags') : null}
            empty={!loading && flags.length === 0}
            loadingLabel="Loading structuring flags…"
            emptyTitle="No active structuring flags"
            emptyMessage="Automatic rolling-window cash-out checks have not raised an unacknowledged flag."
            onRetry={() => void load(0)}
          >
          {flags.map((f) => (
            <div key={f._id} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <div className="admin-inline-actions" style={{ justifyContent: 'space-between' }}>
                <div>
                  <div className="t mono">{f.walletAddress}</div>
                  <div className="m tiny">
                    {formatKes(f.cumulativeKes)} in window · {f.relatedWithdrawalIds.length} withdrawals
                  </div>
                  <div className="tiny" style={{ color: 'var(--txt-3)' }}>
                    {new Date(f.windowStartAt).toLocaleString()} → {new Date(f.windowEndAt).toLocaleString()}
                  </div>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={() => void acknowledgeFlag(f._id)}>
                  Acknowledge
                </button>
              </div>
            </div>
          ))}
          </AdminDataState>
        </div>
      )}
    </>
  );
}

// ============================================================================
// MINING — /api/admin/mining/* and /api/admin/badges/* (category:mining)
// ============================================================================

function MiningAdmin() {
  const [campaigns, setCampaigns] = useState<AdminCampaign[]>([]);
  const [subs, setSubs] = useState<AdminSubmission[]>([]);
  const [purchases, setPurchases] = useState<AdminBadgePurchase[]>([]);
  const [issuances, setIssuances] = useState<AdminBadgeIssuance[]>([]);
  const [busySub, setBusySub] = useState<string | null>(null);
  const [rejectTarget, setRejectTarget] = useState<AdminBadgePurchase | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [busyBadge, setBusyBadge] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState<ReturnType<typeof collectErrors>>([]);

  const load = async (refresh = false) => {
    if (!refresh) setLoading(true);
    const [c, s, p, i] = await Promise.all([
      adminApi.listMiningCampaigns('active'),
      adminApi.listPendingSubmissions(),
      adminApi.listBadgePurchases('awaiting_admin'),
      adminApi.listBadgeIssuances(),
    ]);
    if (c.ok && c.data) setCampaigns(c.data.campaigns);
    if (s.ok && s.data) setSubs(s.data.submissions);
    if (p.ok && p.data) setPurchases(p.data.purchases);
    if (i.ok && i.data) setIssuances(i.data.issuances);
    setErrors(collectErrors([
      ['mining campaigns', c],
      ['pending submissions', s],
      ['badge purchases', p],
      ['badge issuances', i],
    ]));
    setLoading(false);
  };

  useAdminPoller((refresh) => void load(refresh), 30000);

  const approveSub = async (id: string) => {
    setBusySub(id);
    const r = await adminApi.approveSubmission(id);
    setBusySub(null);
    if (r.ok) {
      // Say what the route did, not just that it succeeded: approve now
      // credits the participant's Mallpoints balance in the same transaction.
      toast(`Approved — ${fmtNum(r.data?.submission?.reward_amount ?? 0)} MLPTS credited to the participant`);
      void load();
    } else {
      toast(r.error || 'Failed', false);
    }
  };

  const rejectSub = async (id: string) => {
    setBusySub(id);
    const r = await adminApi.rejectSubmission(id, 'Rejected by category admin');
    setBusySub(null);
    if (r.ok) {
      toast('Submission rejected');
      void load();
    } else {
      toast(r.error || 'Failed', false);
    }
  };

  const approveBadge = async (p: AdminBadgePurchase) => {
    if (!p.walletAddress) {
      toast('No wallet address on this purchase', false);
      return;
    }
    const r = await adminApi.approveBadge(p.quoteId, p.walletAddress);
    if (r.ok) {
      toast('Badge issued');
      void load();
    } else {
      toast(r.error || 'Failed', false);
    }
  };

  const rejectBadge = async (p: AdminBadgePurchase) => {
    const reason = window.prompt('Reason for rejection?') || '';
    if (!reason.trim()) return;
    const r = await adminApi.rejectBadge(p.quoteId, reason);
    if (r.ok) {
      toast('Badge purchase rejected');
      void load();
    } else {
      toast(r.error || 'Failed', false);
    }
  };

  return (
    <>
      <AdminErrorBanner errors={errors} />

      <div className="stat-grid">
        <div className="card">
          <div className="card-label">Active campaigns</div>
          <div className="card-value">{loading && !campaigns.length ? '—' : campaigns.length}</div>
          <div className="card-sub">live mining bounties</div>
        </div>
        <div className="card">
          <div className="card-label">Pending submissions</div>
          <div className="card-value">{loading && !subs.length ? '—' : subs.length}</div>
          <div className="card-sub">awaiting approval</div>
        </div>
        <div className="card">
          <div className="card-label">Badges to issue</div>
          <div className="card-value">{loading && !purchases.length ? '—' : purchases.length}</div>
          <div className="card-sub">M-Pesa confirmed</div>
        </div>
        <div className="card">
          <div className="card-label">Issuances (total)</div>
          <div className="card-value">{loading && !issuances.length ? '—' : issuances.length}</div>
          <div className="card-sub">streak + purchase + manual</div>
        </div>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Pending submissions</h2>
          <span className="sub">{subs.length} awaiting review</span>
        </div>
        <AdminDataState
          loading={loading && subs.length === 0}
          error={subs.length === 0 ? errorFor(errors, 'pending submissions') : null}
          empty={!loading && subs.length === 0}
          loadingLabel="Loading mining submissions…"
          emptyTitle="No pending submissions"
          emptyMessage="Participant proof awaiting a payout decision will appear here."
          onRetry={() => void load()}
        >
        {subs.map((s) => {
          // The submission only stores campaign_id; the amount approving will
          // pay is the campaign's own rate_per_task (see adminPanel.js's
          // approve route), so an admin clicking Approve has to be able to see
          // it before they click rather than guess at a payout.
          const campaign = s.campaign_id ? campaigns.find((c) => String(c._id) === String(s.campaign_id)) : undefined;
          const proof = resolveProofLink(s.proof_url);
          const taskLink = resolveContentLink(campaign?.content_link);
          return (
          <div key={s._id} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <div>
                <div className="t">{s.title || 'Submission'}</div>
                <div className="m tiny">{s.description}</div>
                {campaign ? (
                  <div className="tiny" style={{ marginTop: 4 }}>
                    Campaign: <b>{campaign.title}</b> · pays <b>{campaignRateLabel(campaign.rate_per_task)}</b>
                    {campaign.status !== 'active' && <span className="chip" style={{ marginLeft: 6 }}>campaign {campaign.status}</span>}
                    {!campaignRateIsSet(campaign.rate_per_task) && (
                      <span className="chip red" style={{ marginLeft: 6 }} title="This campaign document has no rate_per_task, so the approve route refuses to settle its submissions. Give the campaign a rate before reviewing.">
                        rate missing — approve will be refused
                      </span>
                    )}
                  </div>
                ) : s.campaign_id ? (
                  <div className="tiny mt" style={{ color: 'var(--red-2)' }}>⚠ Its campaign is not in the active list — approving may be refused.</div>
                ) : null}
                {taskLink.kind === 'external' && (
                  <div className="tiny" style={{ marginTop: 4 }}>
                    <a href={taskLink.href} target="_blank" rel="noopener noreferrer nofollow">task link · {taskLink.label} ↗</a>
                  </div>
                )}
                {proof.kind !== 'none' ? (
                  <div className="tiny mono" style={{ marginTop: 4 }}>
                    <a href={proof.href} target="_blank" rel="noopener noreferrer nofollow">{proof.kind === 'upload' ? 'proof screenshot' : 'proof link ↗'}</a>
                  </div>
                ) : s.proof_url ? (
                  /* An admin clicking this is clicking a participant's string,
                     so it goes through the same allowlist as the reviewer queue. */
                  <div className="tiny mono" style={{ marginTop: 4, color: 'var(--red-2)' }} title={proof.reason}>⛔ proof link blocked: {proof.display}</div>
                ) : (
                  <div className="tiny" style={{ marginTop: 4, color: 'var(--txt-3)' }}>No proof attached.</div>
                )}
                {s.appeal?.status === 'open' && (
                  <div className="tiny" style={{ marginTop: 6, color: 'var(--gold)' }}>
                    Appeal from miner: {s.appeal.reason}
                  </div>
                )}
              </div>
              <span className={'chip ' + (s.appeal?.status === 'open' ? 'red' : 'gold')}>
                {s.appeal?.status === 'open' ? 'appeal' : 'pending'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button className="btn btn-primary btn-sm" onClick={() => void approveSub(s._id)} disabled={busySub === s._id}>
                {campaign
                  ? campaignRateIsSet(campaign.rate_per_task)
                    ? `Approve · pay ${campaignRateLabel(campaign.rate_per_task)}`
                    : 'Approve · campaign has no rate'
                  : 'Approve'}
              </button>
              <button className="btn btn-danger btn-sm" onClick={() => void rejectSub(s._id)} disabled={busySub === s._id}>
                Reject
              </button>
              <span className="tiny" style={{ color: 'var(--txt-3)', alignSelf: 'center' }}>
                submitted {timeAgo(s.created_at)}
              </span>
            </div>
          </div>
          );
        })}
        </AdminDataState>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Badge purchases awaiting issuance</h2>
          <span className="sub">{purchases.length} M-Pesa confirmed</span>
        </div>
        {!purchases.length && <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>No badges to issue right now.</div>}
        {purchases.map((p) => (
          <div key={p._id} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <div>
                <div className="t mono">{p.walletAddress || '—'}</div>
                <div className="m tiny">
                  {p.fiatAmount} {p.currency} · {p.phone}
                  {p.mpesaRef && ` · ref ${p.mpesaRef}`}
                </div>
              </div>
              <span className="chip gold">awaiting admin</span>
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button
                className="btn btn-primary btn-sm"
                onClick={() => void approveBadge(p)}
                disabled={!p.walletAddress}
              >
                Issue badge
              </button>
              <button className="btn btn-danger btn-sm" onClick={() => void rejectBadge(p)}>
                Reject
              </button>
              <span className="tiny" style={{ color: 'var(--txt-3)', alignSelf: 'center' }}>
                {timeAgo(p.createdAt)}
              </span>
            </div>
          </div>
        ))}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Active campaigns</h2>
          <span className="sub">{campaigns.length} running</span>
        </div>
        <table className="tbl">
          <thead>
            <tr>
              <th>Title</th>
              <th>Rate per task</th>
              <th>Budget remaining</th>
              <th>Completions</th>
            </tr>
          </thead>
          <tbody>
            {campaigns.map((c) => (
              <tr key={c._id}>
                <td><b>{c.title}</b></td>
                <td className="num" style={campaignRateIsSet(c.rate_per_task) ? undefined : { color: 'var(--red-2)' }}>
                  {campaignRateLabel(c.rate_per_task)}
                </td>
                <td className="num" style={campaignRateIsSet(c.rate_per_task) ? undefined : { color: 'var(--txt-3)' }}>
                  {campaignBudgetLabel(c.budget_remaining)}
                </td>
                <td className="num">{c.completions_count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ============================================================================
// TREASURY — /api/admin/treasury/* + /api/admin/withdrawals + /api/admin/structuring-flags
// (category:treasury)
// ============================================================================

// The window tabs the deposits/payouts view is read through. Backend buckets
// are UTC (each response carries its exact `since`), so the labels say what
// they mean without claiming a Kenyan midnight.
const TREASURY_FLOW_WINDOWS: { key: 'day' | 'week' | 'month' | 'year'; label: string }[] = [
  { key: 'day', label: 'Today' },
  { key: 'week', label: 'This week' },
  { key: 'month', label: 'This month' },
  { key: 'year', label: 'This year' },
];

function TreasurySeriesTable({ title, sub, rows, periodLabel }: { title: string; sub: string; rows: TreasurySeriesRow[]; periodLabel: string }) {
  return (
    <>
      <div className="sec-title mt">
        <h2 style={{ fontSize: '1em' }}>{title}</h2>
        <span className="sub">{sub}</span>
      </div>
      <table className="tbl">
        <thead>
          <tr>
            <th>{periodLabel}</th>
            <th>Deposits (KES)</th>
            <th>Mallcoin buys</th>
            <th>Mallpoints buys</th>
            <th>Badge fees (KES)</th>
            <th>Payouts (KES)</th>
            <th>Payouts count</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const inactive = !r.depositsKes && !r.badgeKes && !r.payoutsKes;
            return (
              <tr key={r.date} style={inactive ? { color: 'var(--txt-3)' } : undefined}>
                <td>{r.date}</td>
                <td className="num">{formatKes(r.depositsKes)}</td>
                <td className="num">{r.depositsCount}</td>
                <td className="num">{r.mallpointsCount}</td>
                <td className="num">{r.badgeKes ? formatKes(r.badgeKes) : '—'}</td>
                <td className="num">{formatKes(r.payoutsKes)}</td>
                <td className="num">{r.payoutsCount}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function TreasuryAdmin() {
  const [withdrawals, setWithdrawals] = useState<AdminWithdrawalRequest[]>([]);
  const [ledger, setLedger] = useState<TreasuryLedgerEntry[]>([]);
  const [metrics, setMetrics] = useState<TreasuryMetrics | null>(null);
  const [flowWindow, setFlowWindow] = useState<'day' | 'week' | 'month' | 'year'>('month');
  const [policies, setPolicies] = useState<BurnPolicyEntry[]>([]);
  const [flags, setFlags] = useState<AdminStructuringFlag[]>([]);
  // The pool as the payout gates compute it, plus the held-withdrawal queue it
  // is responsible for. Null means "not read", which is shown as such — a
  // pool is never displayed as 0 because the read failed.
  const [pool, setPool] = useState<AdminPoolSnapshot | null>(null);
  const [paymentCeilingHours, setPaymentCeilingHours] = useState(72);
  const [errors, setErrors] = useState<ReturnType<typeof collectErrors>>([]);

  const load = async () => {
    const [w, l, m, p, f, poolSnap] = await Promise.all([
      // Not just pending_review: a payout Safaricom refused is recorded 'failed'
      // while the sell already broadcast, and that row is the one a human has to
      // settle. Filtering to pending_review hid every sold-and-unpaid withdrawal.
      adminApi.listWithdrawals('queued_liquidity,pending_review,resign_required,failed'),
      adminApi.getTreasuryLedger({ limit: 20 }),
      adminApi.getTreasuryMetrics(),
      adminApi.listBurnPolicies(),
      adminApi.listStructuringFlags(false),
      adminApi.getPoolSnapshot(),
    ]);
    if (w.ok && w.data) {
      setWithdrawals(w.data.withdrawals);
      if (w.data.paymentCeilingHours) setPaymentCeilingHours(w.data.paymentCeilingHours);
    }
    if (l.ok && l.data) setLedger(l.data.entries);
    if (m.ok && m.data) setMetrics(m.data);
    if (p.ok && p.data) setPolicies(p.data.policies);
    if (f.ok && f.data) setFlags(f.data.flags);
    if (poolSnap.ok && poolSnap.data) setPool(poolSnap.data);
    setErrors(collectErrors([
      ['pending withdrawals', w],
      ['treasury ledger', l],
      ['treasury metrics', m],
      ['burn policies', p],
      ['structuring flags', f],
      // The pool read failing is reported by the pool card itself in the
      // language the gates use ('ledger unreadable, nothing is being paid
      // from an unverified figure'), so it is not duplicated in the banner.
    ]));
  };

  // The shared poller performs the initial load. A second mount effect here
  // duplicated all six Treasury reads immediately after the first fan-out.
  useAdminPoller(() => void load(), 20000);

  const retry = async (id: string) => {
    const r = await adminApi.retryWithdrawal(id);
    if (r.ok) {
      toast('Retry queued');
      void load();
    } else {
      toast(r.error || 'Retry failed', false);
    }
  };

  const acknowledgeFlag = async (id: string) => {
    const r = await adminApi.acknowledgeStructuringFlag(id);
    if (r.ok) {
      toast('Flag acknowledged');
      void load();
    } else {
      toast(r.error || 'Failed', false);
    }
  };

  // A withdrawal is owed a payout once its sell has actually broadcast: the
  // user's MLCNS is gone, so 'failed' and a 'pending_review' that carries a
  // sellTxHash both mean "sold and unpaid". These are exactly the two states
  // the backend now allows /retry and /resolve on.
  const owesPayout = (w: AdminWithdrawalRequest) =>
    w.status === 'failed' || (w.status === 'pending_review' && Boolean(w.sellTxHash));

  // The escape hatch for a B2C credential that will not pay: the admin sends
  // the M-Pesa transfer outside the platform and records it here. This is the
  // only route that closes a sold-but-unpaid withdrawal while the automated
  // payout is broken, and it is what the seller's notification is built from.
  const markPaidManually = async (w: AdminWithdrawalRequest) => {
    const note = window.prompt(
      `Confirm you sent ${w.amountMlcns} MLCNS (${formatKes(w.amountKes)}) to ${w.phone} outside the platform. Required reference (M-Pesa code or receipt):`
    );
    if (!note || !note.trim()) return;
    const r = await adminApi.resolveWithdrawal(w._id, 'completed', note.trim());
    if (r.ok) {
      toast('Manual payment recorded — seller notified');
      void load();
    } else {
      toast(r.error || 'Could not record the payment', false);
    }
  };

  // Runs the 72-hour ladder for one held withdrawal now. Not a payout button:
  // the backend decides between paying under the SLA floor, re-pushing a
  // stalled payout, and closing with the user's MLCNS untouched, and reports
  // which it did.
  const settleNow = async (id: string) => {
    const r = await adminApi.settleWithdrawalNow(id);
    if (r.ok && r.data) {
      toast(`Ceiling ran: ${r.data.action.replace(/_/g, ' ')}`);
      void load();
    } else {
      toast(r.error || 'Could not run the payment ceiling', false);
    }
  };

  // Burn-ledger rows stay visible in the ledger table for what they are, but
  // the headline money figures come from the real deposits/payouts buckets —
  // inflow summed from the burn-only TreasuryLedger enum was always 0, which
  // was exactly the "treasury claims inflow is 0" bug.
  const flowWin = metrics?.windows?.[flowWindow];

  return (
    <>
      <AdminErrorBanner errors={errors} />

      <div className="stat-grid">
        <div className="card">
          <div className="card-label">Cash-outs not yet paid</div>
          <div className="card-value">{withdrawals.length}</div>
          <div className="card-sub">
            {withdrawals.filter(owesPayout).length} sold and unpaid · {withdrawals.filter((w) => w.sla?.held).length} held by the pool or the ceiling
          </div>
        </div>
        <div className="card">
          <div className="card-label">Structuring flags</div>
          <div className="card-value">{flags.length}</div>
          <div className="card-sub">unacknowledged AML alerts</div>
        </div>
        <div className="card">
          <div className="card-label">Deposits — {TREASURY_FLOW_WINDOWS.find((t) => t.key === flowWindow)?.label}</div>
          <div className="card-value">{flowWin ? formatKes(flowWin.deposits.totalKes) : '—'}</div>
          <div className="card-sub">
            {flowWin
              ? `${flowWin.deposits.mallcoinCount} Mallcoin · ${flowWin.deposits.mallpointsCount} Mallpoints · ${flowWin.deposits.badgeCount} badge buys`
              : 'metrics not read'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Paid out — {TREASURY_FLOW_WINDOWS.find((t) => t.key === flowWindow)?.label}</div>
          <div className="card-value">{flowWin ? formatKes(flowWin.withdrawals.kes) : '—'}</div>
          <div className="card-sub">
            {flowWin
              ? `${flowWin.withdrawals.count} settled · ${formatKes(flowWin.withdrawals.committedKes)} in flight`
              : 'metrics not read'}
          </div>
        </div>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Deposits & payouts</h2>
          <span className="sub">
            {flowWin
              ? `real money in and out · since ${new Date(flowWin.since).toLocaleString()} UTC`
              : 'treasury metrics not read'}
          </span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
          {TREASURY_FLOW_WINDOWS.map((t) => (
            <button
              key={t.key}
              className={`btn btn-sm ${flowWindow === t.key ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setFlowWindow(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
        {flowWin && (
          <table className="tbl">
            <thead>
              <tr>
                <th>Flow</th>
                <th>KES</th>
                <th>Count</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Mallcoin buys (credited)</td>
                <td className="num">{formatKes(flowWin.deposits.mallcoinKes)}</td>
                <td className="num">{flowWin.deposits.mallcoinCount}</td>
                <td className="tiny muted">{flowWin.deposits.mallcoinMlcns} MLCNS sold</td>
              </tr>
              <tr>
                <td>Mallpoints purchases</td>
                <td className="num">{formatKes(flowWin.deposits.mallpointsKes)}</td>
                <td className="num">{flowWin.deposits.mallpointsCount}</td>
                <td className="tiny muted">M-Pesa into the same till</td>
              </tr>
              <tr>
                <td>Badge fees</td>
                <td className="num">{formatKes(flowWin.deposits.badgeKes)}</td>
                <td className="num">{flowWin.deposits.badgeCount}</td>
                <td className="tiny muted">platform revenue — excluded from the liquidity pool</td>
              </tr>
              <tr>
                <td><b>Total deposited</b></td>
                <td className="num"><b>{formatKes(flowWin.deposits.totalKes)}</b></td>
                <td className="num">
                  <b>{flowWin.deposits.mallcoinCount + flowWin.deposits.mallpointsCount + flowWin.deposits.badgeCount}</b>
                </td>
                <td />
              </tr>
              <tr>
                <td>Payouts settled</td>
                <td className="num" style={{ color: 'var(--red-2, #ef4444)' }}>{formatKes(flowWin.withdrawals.kes)}</td>
                <td className="num">{flowWin.withdrawals.count}</td>
                <td className="tiny muted">{flowWin.withdrawals.mlcns} MLCNS paid out</td>
              </tr>
              <tr>
                <td>Payouts in flight</td>
                <td className="num">{formatKes(flowWin.withdrawals.committedKes)}</td>
                <td className="num">{flowWin.withdrawals.committedCount}</td>
                <td className="tiny muted">Safaricom accepted, not yet confirmed</td>
              </tr>
            </tbody>
          </table>
        )}
        {metrics && <TreasurySeriesTable title="Day by day" sub="last 30 days, UTC — a zero day reads as nothing happening, not a hole" rows={metrics.daily} periodLabel="Day" />}
        {metrics && <TreasurySeriesTable title="Month by month" sub="last 12 months, UTC" rows={metrics.monthly} periodLabel="Month" />}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Liquidity pool — net margin</h2>
          <span className="sub">
            {pool
              ? `computed ${new Date(pool.pool.computedAt).toLocaleTimeString()} · every draw is checked as a percentage of inflow`
              : 'pool ledger not read'}
          </span>
        </div>

        {!pool && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 16 }}>
            The pool ledger could not be read, so no figure is shown. This is not reported as an
            empty pool: while it is unreadable, cash-outs are held rather than paid from an
            unverified number.
          </div>
        )}

        {pool && (
          <>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Measure</th>
                  <th>KES</th>
                  <th>% of inflow</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="muted">Taken in (gross)</td>
                  <td className="num">{formatKes(pool.pool.inflowKes)}</td>
                  <td className="num">100%</td>
                  <td className="tiny muted">
                    {pool.pool.mallcoinInflowCount} Mallcoin buys {formatKes(pool.pool.mallcoinInflowKes)}
                    {' · '}{pool.pool.mallpointsInflowCount} Mallpoints buys {formatKes(pool.pool.mallpointsInflowKes)}
                  </td>
                </tr>
                <tr>
                  <td className="muted">Paid out</td>
                  <td className="num" style={{ color: 'var(--red-2, #ef4444)' }}>{formatKes(pool.pool.outflowKes)}</td>
                  <td className="num">{pool.pool.percent.ofInflowPaidOut}%</td>
                  <td className="tiny muted">{pool.pool.outflowCount} settled withdrawals</td>
                </tr>
                <tr>
                  <td className="muted">Committed (payout in flight)</td>
                  <td className="num">{formatKes(pool.pool.committedKes)}</td>
                  <td className="num">{pool.pool.percent.ofInflowCommitted}%</td>
                  <td className="tiny muted">{pool.pool.committedCount} awaiting Safaricom confirmation</td>
                </tr>
                <tr>
                  <td className="muted">Available</td>
                  <td className="num">{formatKes(pool.pool.availableKes)}</td>
                  <td className="num">{pool.pool.percent.ofInflowAvailable}%</td>
                  <td className="tiny muted">inflow − paid out</td>
                </tr>
                <tr>
                  <td className="muted">Reserve floor</td>
                  <td className="num" style={{ color: 'var(--green-2, #22c55e)' }}>{formatKes(pool.pool.reserveFloorKes)}</td>
                  <td className="num">{pool.pool.reserveFloorPct}%</td>
                  <td className="tiny muted">may never be drawn — the pool cannot reach empty</td>
                </tr>
                <tr>
                  <td className="muted">Drawable now</td>
                  <td className="num" style={{ fontWeight: 700 }}>{formatKes(pool.pool.drawableKes)}</td>
                  <td className="num">{pool.pool.percent.ofInflowDrawable}%</td>
                  <td className="tiny muted">available − committed − floor</td>
                </tr>
                <tr>
                  <td className="muted">SLA break-glass floor</td>
                  <td className="num">{formatKes(pool.pool.slaReserveFloorKes)}</td>
                  <td className="num">{pool.pool.slaReserveFloorPct}%</td>
                  <td className="tiny muted">
                    deeper floor a payout older than {pool.paymentCeiling.maxDelayHours}h may use —
                    {formatKes(pool.pool.slaDrawableKes)} drawable there
                  </td>
                </tr>
              </tbody>
            </table>

            <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>
              Badge fees ({formatKes(pool.receipts.badgePurchaseKes)} across {pool.receipts.badgePurchaseCount}{' '}
              badges, {pool.receipts.percent.badgeOfTotal}% of all receipts) are excluded from the pool by
              construction — they are platform revenue, not liquidity that can back a cash-out. All money
              Mallchain has ever received, badges included, is {formatKes(pool.receipts.totalKes)}.
            </div>

            <div className="sec-title mt">
              <h2 style={{ fontSize: '1em' }}>Held payouts</h2>
              <span className="sub">
                {pool.paymentCeiling.heldCount} held · {formatKes(pool.paymentCeiling.heldKes)} · ceiling{' '}
                {pool.paymentCeiling.maxDelayHours}h
              </span>
            </div>
            {!pool.paymentCeiling.heldCount && (
              <div className="tiny" style={{ color: 'var(--txt-3)', padding: '8px 0' }}>
                Nothing is waiting on the pool right now.
              </div>
            )}
            {!!pool.paymentCeiling.heldCount && (
              <table className="tbl">
                <tbody>
                  {pool.paymentCeiling.held.map((h) => (
                    <tr key={h.withdrawalId}>
                      <td>
                        <div className="t mono">{h.withdrawalId}</div>
                        <div className="tiny mono">{h.walletAddress}</div>
                      </td>
                      <td className="num">{formatKes(h.amountKes || 0)}</td>
                      <td><span className="chip gold">{h.status}</span></td>
                      <td className="tiny">
                        {h.sla?.overdue
                          ? <span style={{ color: 'var(--red-2, #ef4444)' }}>past the {h.sla.maxDelayHours}h ceiling — resolution {h.sla.resolution || 'not yet run'}</span>
                          : h.sla?.deadlineAt
                            ? <>pays or closes by {new Date(h.sla.deadlineAt).toLocaleString()} ({Math.max(0, Math.round((h.sla.remainingMs || 0) / 36e5))}h left)</>
                            : 'no deadline recorded'}
                      </td>
                      <td>
                        <button className="btn btn-ghost btn-sm" onClick={() => void settleNow(h.withdrawalId)}>
                          Run ceiling now
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Withdrawals still owed money</h2>
          <span className="sub">{withdrawals.length} held by the pool or the ceiling, or sold without a payout</span>
        </div>
        {!withdrawals.length && <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>Nothing owed — every cash-out is either paid or still with the seller.</div>}
        <table className="tbl">
          <thead>
            <tr>
              <th>Wallet</th>
              <th>Amount</th>
              <th>Currency</th>
              <th>Status</th>
              <th>Payment ceiling</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {withdrawals.map((w) => (
              <tr key={w._id}>
                <td>
                  <div className="t mono">{w.walletAddress}</div>
                  <div className="tiny mono">{w.phone}</div>
                </td>
                <td className="num">{w.amountMlcns} MLCNS · {formatKes(w.amountKes)}</td>
                <td>{w.currency || 'KES'}</td>
                <td>
                  <span className="chip gold">{w.status}</span>
                </td>
                <td className="tiny">
                  {/* Same countdown the scheduled sweep enforces, per withdrawal. */}
                  {w.sla?.held ? (
                    w.sla.overdue ? (
                      <span style={{ color: 'var(--red-2, #ef4444)' }}>
                        past {w.sla.maxDelayHours}h{w.sla.resolution ? ` · ${w.sla.resolution}` : ' · awaiting sweep'}
                      </span>
                    ) : (
                      <>
                        {Math.max(0, Math.round((w.sla.remainingMs || 0) / 36e5))}h of {w.sla.maxDelayHours}h left
                        {w.sla.deadlineAt && (
                          <div className="muted">by {new Date(w.sla.deadlineAt).toLocaleString()}</div>
                        )}
                      </>
                    )
                  ) : (
                    <span className="muted">not held{w.sla?.resolution ? ` · ${w.sla.resolution}` : ''}</span>
                  )}
                </td>
                <td>
                  {owesPayout(w) && (
                    <>
                      <button className="btn btn-ghost btn-sm" onClick={() => void retry(w._id)}>
                        Retry payout
                      </button>
                      <button className="btn btn-ghost btn-sm" onClick={() => void markPaidManually(w)}>
                        Record manual payment
                      </button>
                    </>
                  )}
                  {w.sla?.held && (
                    <button className="btn btn-ghost btn-sm" onClick={() => void settleNow(w.withdrawalId)}>
                      Run ceiling now
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Structuring flags</h2>
          <span className="sub">{flags.length} unacknowledged · <a href="#/admin?cat=kyc">AML reviews live in the KYC window</a></span>
        </div>
        {!flags.length && <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>No active flags.</div>}
        {flags.map((f) => (
          <div key={f._id} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <div>
                <div className="t mono">{f.walletAddress}</div>
                <div className="m tiny">
                  {formatKes(f.cumulativeKes)} in window · {f.relatedWithdrawalIds.length} withdrawals
                </div>
                <div className="tiny" style={{ color: 'var(--txt-3)' }}>
                  {new Date(f.windowStartAt).toLocaleString()} → {new Date(f.windowEndAt).toLocaleString()}
                </div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => void acknowledgeFlag(f._id)}>
                Acknowledge
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Burn policies</h2>
          <span className="sub">{policies.length} configured</span>
        </div>
        <table className="tbl">
          <thead>
            <tr>
              <th>Activity</th>
              <th>Burn %</th>
              <th>Enabled</th>
            </tr>
          </thead>
          <tbody>
            {policies.map((p) => (
              <tr key={p._id}>
                <td>{p.activity}</td>
                <td className="num">{p.burnPercentage}%</td>
                <td>
                  {p.enabled ? (
                    <span className="chip green">on</span>
                  ) : (
                    <span className="chip">off</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Treasury ledger</h2>
          <span className="sub">latest 20 entries</span>
        </div>
        <table className="tbl">
          <thead>
            <tr>
              <th>Activity</th>
              <th>Direction</th>
              <th>Amount</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {ledger.map((l) => (
              <tr key={l._id}>
                <td>{l.activity}</td>
                <td>
                  <span className={`chip ${l.direction === 'inflow' ? 'green' : l.direction === 'outflow' ? 'red' : 'gold'}`}>
                    {l.direction}
                  </span>
                </td>
                <td className="num">{l.amount}</td>
                <td className="tiny">{timeAgo(l.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ============================================================================
// MARKETPLACE — escrow state read live from the chain relay
// (/api/marketplace/escrow → x/marketplace on :1317), the treasury burn
// ledger, and the seller listings table from /api/marketplace/catalog/manage.
// There is no separate admin-gated marketplace endpoint for listings: the
// catalog is Mongo discovery data, and its moderation routes (PATCH/DELETE
// /:id) accept a marketplace category admin or a superadmin in place of the
// seller, which is what the Listings window below drives.
// On-chain dispute queues remain a real gap — x/marketplace records escrow
// states, not a dispute backlog — so nothing is rendered for one.
// ============================================================================

interface ChainEscrow {
  id?: string;
  escrowId?: string;
  buyer?: string;
  seller?: string;
  amount?: { denom?: string; amount?: string } | string;
  status?: string;
  state?: string;
  createdAt?: string;
  openedAt?: string;
}

function MarketplaceAdmin() {
  const [ledger, setLedger] = useState<TreasuryLedgerEntry[]>([]);
  const [escrows, setEscrows] = useState<ChainEscrow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [escrowError, setEscrowError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [listings, setListings] = useState<ManagedListing[]>([]);
  const [listingError, setListingError] = useState<string | null>(null);
  const [listingTotal, setListingTotal] = useState(0);
  const [listingCounts, setListingCounts] = useState<{ active: number; paused: number; removed: number } | null>(null);
  // Kind and chain-state censuses, whole-catalog like `counts`. The two kinds
  // need different moderation attention — a service's payout is gated on a job
  // record the seller files, not on a parcel being handed over — and an
  // unanchored listing is the one a buyer cannot verify for themselves.
  const [kindCounts, setKindCounts] = useState<Record<ListingKind, number> | null>(null);
  const [chainCounts, setChainCounts] = useState<ManageListResponse['chain_counts'] | null>(null);
  // 'all' rather than 'active' by default: the rows a moderator needs to see
  // are exactly the ones the storefront has hidden — a paused listing they
  // should restart, or a removal they should be able to spot and undo.
  const [statusFilter, setStatusFilter] = useState<ListingStatus | 'all'>('all');
  // The poller's callback closes over the first render's state, so the filter
  // it queries with lives in a ref the dropdown writes through.
  const statusFilterRef = useRef<ListingStatus | 'all'>('all');
  const [kindFilter, setKindFilter] = useState<ListingKind | 'all'>('all');
  const kindFilterRef = useRef<ListingKind | 'all'>('all');
  const [chainFilter, setChainFilter] = useState<'all' | 'anchored' | 'unanchored'>('all');
  const chainFilterRef = useRef<'all' | 'anchored' | 'unanchored'>('all');
  const [busyListing, setBusyListing] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ManagedListing | null>(null);

  const load = async (refresh = false) => {
    if (!refresh) setLoading(true);
    setError(null);
    const [r, e, l] = await Promise.all([
      adminApi.getTreasuryLedger({ activity: 'burn', limit: 30 }),
      adminApi.listMarketplaceEscrows(),
      marketplaceCatalog.manage({
        status: statusFilterRef.current,
        kind: kindFilterRef.current === 'all' ? undefined : kindFilterRef.current,
        chain: chainFilterRef.current === 'all' ? undefined : chainFilterRef.current,
        limit: 50,
      }),
    ]);
    if (r.ok && r.data) {
      setLedger(r.data.entries);
    } else {
      setError(r.error || 'Failed to load burn ledger');
    }
    if (e.ok && e.data) {
      setEscrows((e.data.escrows || []) as ChainEscrow[]);
      setEscrowError(null);
    } else {
      // A failed refresh used to clear the escrow table, so one unreachable
      // chain REST moment turned a populated panel into "no deals". Keep the
      // last real rows and let the error line say the query failed; the next
      // tick replaces them as soon as the node answers.
      if (!refresh) setEscrows([]);
      setEscrowError(e.error || 'Escrow query unavailable (chain REST offline?)');
    }
    if (l.ok && l.data) {
      setListings(l.data.listings);
      setListingTotal(l.data.pagination.total);
      setListingCounts(l.data.counts);
      setKindCounts(l.data.kind_counts ?? null);
      setChainCounts(l.data.chain_counts ?? null);
      setListingError(null);
    } else {
      if (!refresh) setListings([]);
      setListingError(l.error || 'Listing query unavailable');
    }
    setLoading(false);
  };

  /** One entry point for the three dropdowns: each writes through its ref first,
   *  because the poller's callback closes over the render it started in and would
   *  otherwise reload with a stale filter. */
  const filterListings = (next: {
    status?: ListingStatus | 'all';
    kind?: ListingKind | 'all';
    chain?: 'all' | 'anchored' | 'unanchored';
  }) => {
    if (next.status) { statusFilterRef.current = next.status; setStatusFilter(next.status); }
    if (next.kind) { kindFilterRef.current = next.kind; setKindFilter(next.kind); }
    if (next.chain) { chainFilterRef.current = next.chain; setChainFilter(next.chain); }
    void load(true);
  };

  // Pausing and removing go through the seller's own routes with moderator
  // authority (see canModerate in routes/marketplaceCatalog.js), so there is
  // no separate moderation API surface to keep in sync with the storefront.
  const pauseListing = async (listing: ManagedListing) => {
    setBusyListing(listing.id);
    const to = listing.status === 'paused' ? 'active' : 'paused';
    const r = await marketplaceCatalog.update(listing.id, { status: to });
    setBusyListing(null);
    if (r.ok) {
      toast(`${listing.name} ${to === 'paused' ? 'paused — hidden from the storefront' : 'live again'}`);
      void load(true);
    } else {
      toast(r.error || 'Failed to change the listing status', false);
    }
  };

  const removeListing = async (listing: ManagedListing) => {
    setBusyListing(listing.id);
    const r = await marketplaceCatalog.remove(listing.id);
    setBusyListing(null);
    setRemoveTarget(null);
    if (r.ok) {
      toast(`${listing.name} removed. The seller can list it again; orders already escrowed against it are untouched.`);
      void load(true);
    } else {
      toast(r.error || 'Failed to remove the listing', false);
    }
  };

  useAdminPoller((refresh) => void load(refresh), 30000);

  const escrowCount = (s?: string) => (s || '').toLowerCase();

  return (
    <>
      <div className="card">
        <div className="sec-title">
          <h2>Marketplace category</h2>
          <span className="sub">seller listings to moderate + escrow deals and burns from purchases</span>
        </div>
        <p className="tiny" style={{ color: 'var(--txt-3)' }}>
          Deals settle through on-chain escrow (x/marketplace), surfaced live below. Listings themselves
          are off-chain discovery data in Mongo, read here through
          <code>/api/marketplace/catalog/manage</code> and moderated from the Listings window with the
          same routes a seller uses: pausing hides a listing from the storefront without deleting it, and
          removing it is soft — orders and escrows that already reference the document keep resolving, and
          the seller can restart their own copy afterwards. On-chain dispute queues are a separate gap:
          the module records escrow states, not a dispute backlog, so there is nothing honest to list there yet.
        </p>
      </div>

      <div className="stat-grid mt">
        <div className="card">
          <div className="card-label">Escrows in flight</div>
          <div className="card-value">{escrows.filter((e) => !['released', 'refunded', 'closed', 'completed'].includes(escrowCount(e.status || e.state))).length}</div>
          <div className="card-sub">from x/marketplace chain query</div>
        </div>
        <div className="card">
          <div className="card-label">Escrows (total)</div>
          <div className="card-value">{escrows.length}</div>
          <div className="card-sub">all statuses on the chain</div>
        </div>
        <div className="card">
          <div className="card-label">Marketplace burns</div>
          <div className="card-value">{ledger.length}</div>
          <div className="card-sub">treasury ledger entries (latest 30)</div>
        </div>
        <div className="card">
          <div className="card-label">Listings in the catalog</div>
          <div className="card-value">{listingCounts ? listingCounts.active : '—'}</div>
          <div className="card-sub">
            {listingCounts
              ? `${listingCounts.paused} paused · ${listingCounts.removed} removed`
              : listingError ? 'query failed' : 'loading…'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Products / services</div>
          <div className="card-value">{kindCounts ? `${kindCounts.product} / ${kindCounts.service}` : '—'}</div>
          <div className="card-sub">
            {/* The API counts both kinds across active and paused — a paused
                listing is still a listing a moderator owns — so the card says
                that rather than claiming they are all on the shelf. */}
            {kindCounts
              ? 'on the catalog, either kind — a service pays out on a recorded job, not a handed-over parcel'
              : listingError ? 'query failed' : 'loading…'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Carrying a chain code</div>
          {/* `anchored` counts every listing whose code the node holds, whatever
              its status, so the denominator is the whole catalog and not the
              active subset — a removed listing still occupies a code. */}
          <div className="card-value">{chainCounts && listingCounts ? `${chainCounts.anchored} / ${listingCounts.active + listingCounts.paused + listingCounts.removed}` : '—'}</div>
          <div className="card-sub">
            {chainCounts
              // stale_on_page is a page-scoped figure by construction (Mongo cannot
              // compare a stored hash against the node's), so it is labelled as one.
              ? `${chainCounts.retired} retired · ${chainCounts.stale_on_page} of these rows edited after anchoring`
              : listingError ? 'query failed' : 'loading…'}
          </div>
        </div>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Escrow deals</h2>
          <span className="sub">{loading ? 'loading…' : escrowError ? 'unavailable' : `${escrows.length} on-chain`}</span>
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => void load()}>Refresh</button>
        </div>
        {escrowError && (
          <div style={{ color: 'var(--danger, #FF7A70)', padding: '8px 0' }}>{escrowError}</div>
        )}
        {!escrowError && !escrows.length && !loading && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>
            No escrow deals recorded yet — the marketplace opens an on-chain escrow for each purchase.
          </div>
        )}
        {escrows.length > 0 && (
          <table className="tbl">
            <thead>
              <tr>
                <th>ID</th>
                <th>Buyer</th>
                <th>Seller</th>
                <th>Amount</th>
                <th>Status</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {escrows.slice(0, 50).map((e, i) => (
                <tr key={e.id || e.escrowId || i}>
                  <td className="tiny mono">{e.id || e.escrowId || '—'}</td>
                  <td className="tiny mono">{e.buyer ? `${e.buyer.slice(0, 12)}…${e.buyer.slice(-6)}` : '—'}</td>
                  <td className="tiny mono">{e.seller ? `${e.seller.slice(0, 12)}…${e.seller.slice(-6)}` : '—'}</td>
                  <td className="num tiny">
                    {typeof e.amount === 'object' && e.amount
                      ? `${e.amount.amount ?? '—'} ${e.amount.denom ?? ''}`
                      : (e.amount as string) || '—'}
                  </td>
                  <td>
                    <span className="chip gold">{e.status || e.state || 'unknown'}</span>
                  </td>
                  <td className="tiny">{(e.createdAt || e.openedAt) ? timeAgo(e.createdAt || e.openedAt!) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Listings</h2>
          <span className="sub">
            {loading && !listings.length
              ? 'loading…'
              : listingError
                ? 'unavailable'
                : `${listings.length} shown · ${listingTotal} with this filter`}
          </span>
          <select
            className="input"
            style={{ width: 'auto', marginLeft: 'auto' }}
            value={statusFilter}
            onChange={(e) => filterListings({ status: e.target.value as ListingStatus | 'all' })}
            aria-label="Filter listings by status"
          >
            <option value="all">All statuses</option>
            <option value="active">Active only</option>
            <option value="paused">Paused only</option>
            <option value="removed">Removed only</option>
          </select>
          <select
            className="input"
            style={{ width: 'auto' }}
            value={kindFilter}
            onChange={(e) => filterListings({ kind: e.target.value as ListingKind | 'all' })}
            aria-label="Filter listings by what is being sold"
          >
            <option value="all">Products and services</option>
            <option value="product">Products only</option>
            <option value="service">Services only</option>
          </select>
          <select
            className="input"
            style={{ width: 'auto' }}
            value={chainFilter}
            onChange={(e) => filterListings({ chain: e.target.value as 'all' | 'anchored' | 'unanchored' })}
            aria-label="Filter listings by chain registration"
          >
            <option value="all">Registered or not</option>
            <option value="unanchored">Not on the chain yet</option>
            <option value="anchored">Has a chain code</option>
          </select>
          <button className="btn btn-ghost btn-sm" onClick={() => void load(true)}>Refresh</button>
        </div>
        {listingError && (
          <div style={{ color: 'var(--danger, #FF7A70)', padding: '8px 0' }}>{listingError}</div>
        )}
        {!listingError && !listings.length && !loading && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>
            No listings match these filters. Sellers post them from #/marketplace — a product or a service
            only appears once its account has a linked wallet, because escrow pays out to that address.
          </div>
        )}
        {listings.length > 0 && (
          <table className="tbl">
            <thead>
              <tr>
                <th>Product</th>
                <th>Seller</th>
                <th>Category</th>
                <th>Chain code</th>
                <th>Price</th>
                <th>Qty</th>
                <th>Status</th>
                <th>Posted</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {listings.map((l) => (
                <tr key={l.id}>
                  <td>
                    {/* The glyph and the name are separate elements: the card is
                        a product label a moderator reads and a test locates, and
                        fusing them into one text node makes the name unmatchable. */}
                    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                      {/* The seller's own photograph when they attached one, and
                          the glyph only when they did not — the same rule the
                          storefront card follows, so a moderator is looking at
                          what a buyer is being shown rather than at a fallback
                          that hides the fact that no image was ever uploaded. */}
                      <ListingImage media={l.media ?? []} glyph={l.img} alt={l.name} size={34} />
                      <span>{l.name}</span>
                      {l.kind === 'service' && <span className="chip">🔧 service</span>}
                    </div>
                    {l.description && (
                      <div className="tiny" style={{ color: 'var(--txt-3)' }}>{l.description.slice(0, 70)}</div>
                    )}
                    {/* The rest of the record, because a review decision is made
                        on these: how many photographs are actually attached, and
                        what the seller wrote for brand / condition / their own
                        stock code. An absent field is left out rather than
                        guessed at. The code keeps the storefront's words — SKU
                        for a product, Ref for a job — so one field has one name
                        across the two surfaces, and neither is confused with the
                        chain's minted code in the next column. */}
                    <div className="tiny" style={{ color: 'var(--txt-3)', marginTop: 2 }}>
                      {[
                        `${(l.media ?? []).length} image(s)`,
                        l.brand ? `brand ${l.brand}` : '',
                        l.condition ? l.condition.replace('_', ' ') : '',
                        l.sku ? `${l.kind === 'service' ? 'Ref' : 'SKU'} ${l.sku}` : '',
                      ].filter(Boolean).join(' · ')}
                    </div>
                  </td>
                  <td className="tiny">
                    {l.seller || <span style={{ color: 'var(--txt-3)' }}>no display name</span>}
                    {/* The shop is a live join, so this is the name buyers are
                        shown now — not the one copied onto the listing when it
                        was posted. */}
                    {l.shop?.shopName && l.shop.shopName !== l.seller && (
                      <div className="tiny" style={{ color: 'var(--txt-3)' }}>shop: {l.shop.shopName}</div>
                    )}
                    <div className="mono" style={{ color: 'var(--txt-3)' }}>
                      {l.sellerAddress ? `${l.sellerAddress.slice(0, 10)}…${l.sellerAddress.slice(-6)}` : '—'}
                    </div>
                  </td>
                  <td className="tiny">{l.cat}</td>
                  <td className="tiny">
                    {/* The code the chain minted, not the seller's own reference:
                        this is the column that says whether a buyer could verify
                        the listing at all. */}
                    {l.chain?.listing_id
                      ? <>
                        <span className="mono" style={{ color: 'var(--txt-2)' }}>{l.chain.listing_id}</span>
                        {l.chain.sku && <div className="mono" style={{ color: 'var(--txt-3)' }}>{l.chain.sku}</div>}
                        <div>
                          <span className={`chip ${l.chain.state === 'active' ? 'green' : l.chain.state === 'retired' ? 'gold' : 'red'}`}>
                            {l.chain.state === 'active' && !l.chain.hash_matches ? 'edited after anchoring' : l.chain.state}
                          </span>
                        </div>
                      </>
                      : <span style={{ color: 'var(--txt-3)' }}>
                        {/* A backend that mints nothing shows as such rather than as
                            an empty cell a moderator reads as "no data yet". */}
                        {l.chain?.state === 'pending' ? 'signed, not read back' : 'not registered'}
                      </span>}
                  </td>
                  {/* Token price, the same unit the storefront and escrow use —
                      never a currency symbol on an amount that settles in MALL. */}
                  <td className="num tiny">{l.price.toFixed(2)} MALL</td>
                  <td className="num tiny">{l.quantity}</td>
                  <td>
                    <span className={`chip ${l.status === 'active' ? 'green' : l.status === 'paused' ? 'gold' : 'red'}`}>
                      {l.status}
                    </span>
                  </td>
                  <td className="tiny">{l.createdAt ? timeAgo(l.createdAt) : '—'}</td>
                  <td>
                    {/* A removed listing is already out of the storefront; the
                        only moderation left to do is put it back, which the
                        seller themselves must do through PATCH. */}
                    {l.status !== 'removed' && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          className="btn btn-ghost btn-sm"
                          disabled={busyListing === l.id}
                          onClick={() => void pauseListing(l)}
                        >
                          {l.status === 'paused' ? 'Restart' : 'Pause'}
                        </button>
                        <button
                          className="btn btn-danger btn-sm"
                          disabled={busyListing === l.id}
                          onClick={() => setRemoveTarget(l)}
                        >
                          Remove
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {removeTarget && (
        <Modal title="Remove listing" onClose={() => setRemoveTarget(null)}>
          <p style={{ fontSize: 13.5, color: 'var(--txt-2)' }}>
            Remove <b>{removeTarget.name}</b> from {removeTarget.seller || removeTarget.sellerAddress}?
            It leaves the storefront immediately. This is a soft removal: purchases and escrows that
            already reference it stay resolvable, and the seller can post it again.
          </p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setRemoveTarget(null)}>Cancel</button>
            <button
              className="btn btn-danger"
              disabled={busyListing === removeTarget.id}
              onClick={() => void removeListing(removeTarget)}
            >
              {busyListing === removeTarget.id ? 'Removing…' : 'Confirm removal'}
            </button>
          </div>
        </Modal>
      )}

      <div className="card mt">
        <div className="sec-title">
          <h2>Marketplace burns</h2>
          <span className="sub">{loading ? 'loading…' : error ? 'unavailable' : `${ledger.length} entries`}</span>
        </div>
        {error && (
          <div style={{ color: 'var(--danger, #FF7A70)', padding: 20 }}>
            {error}
          </div>
        )}
        {!error && !loading && !ledger.length && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>
            No burn events recorded yet — marketplace purchase burns land here once deals settle.
          </div>
        )}
        {!error && ledger.length > 0 && (
        <table className="tbl">
          <thead>
            <tr>
              <th>Activity</th>
              <th>Direction</th>
              <th>Amount</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {ledger.map((l) => (
              <tr key={l._id}>
                <td>{l.activity}</td>
                <td>
                  <span className="chip gold">{l.direction}</span>
                </td>
                <td className="num">{l.amount}</td>
                <td className="tiny">{timeAgo(l.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        )}
      </div>
    </>
  );
}

// ============================================================================
// MLPTS & LIQUIDITY — uses /api/admin/liquidity/activity (admin-gated) +
// /api/admin/treasury/metrics so a category admin only has the MLPTS lens.
// ============================================================================

// The backend LiquidityPoolActivity `flow` enum grows (mallpoints_purchase,
// reward, transfer, faucet, refund were added alongside the original
// buy/withdraw/reconciliation/mallpoints_convert). Keep a friendly label for
// every known flow, but never hardcode the *rendered set*: unknown flows fall
// back to a prettified raw value so the panel can't silently hide new data.
const LIQUIDITY_FLOW_LABELS: Record<string, string> = {
  buy: 'Mallcoin buy (M-Pesa in)',
  withdraw: 'Withdrawal (M-Pesa out)',
  reconciliation: 'Reconciliation',
  mallpoints_convert: 'Mallpoints → Mallcoin conversion',
  mlcns_swap_to_points: 'Mallcoin → Mallpoints swap',
  mallpoints_purchase: 'Mallpoints purchase',
  reward: 'Reward payout',
  transfer: 'Wallet transfer',
  faucet: 'Faucet',
  refund: 'Refund',
};

function flowLabel(flow: string): string {
  if (LIQUIDITY_FLOW_LABELS[flow]) return LIQUIDITY_FLOW_LABELS[flow];
  return flow.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function MlptsAdmin() {
  const [items, setItems] = useState<LiquidityActivityItem[]>([]);
  const [flowFilter, setFlowFilter] = useState<string>('all');
  const [flowsSeen, setFlowsSeen] = useState<string[]>([]);
  const [errors, setErrors] = useState<ReturnType<typeof collectErrors>>([]);
  // Monthly MLPTS + MLCNS ledger (GET /api/liquidity/mallpoints/metrics):
  // purchases in, rewards issued, spend, conversions out, MLCNS bought vs
  // paid out with the running remainder — the "nothing left behind" view.
  const [mpMetrics, setMpMetrics] = useState<MallpointsMetrics | null>(null);
  // Every MLPTS→MLCNS conversion collection, not just whatever shares the
  // latest-25 page with buy/withdraw noise — /api/liquidity/activity filters
  // server-side by flow and reports the unfiltered-by-page `total`.
  const [conversions, setConversions] = useState<{ items: LiquidityActivityItem[]; total: number }>({ items: [], total: 0 });
  // The reverse leg (MLCNS → MLPTS) is its own collection for the same reason:
  // it creates Mallpoints instead of redeeming them, so it belongs beside the
  // conversion list rather than inside it.
  const [swaps, setSwaps] = useState<{ items: LiquidityActivityItem[]; total: number }>({ items: [], total: 0 });
  // Quotes whose credit never completed (GET /api/liquidity/mallpoints/swaps/uncredited).
  // The metrics above count that MLCNS as custodied; this list is what the pool owes
  // against it, so a swap that did not self-heal is not silently invisible.
  const [swapBacklog, setSwapBacklog] = useState<UncreditedSwapList | null>(null);

  const load = async () => {
    const [l, c, sw, mp, sb] = await Promise.all([
      adminApi.listLiquidityActivity(flowFilter === 'all' ? { limit: 50 } : { flow: flowFilter, limit: 50 }),
      adminApi.listLiquidityActivity({ flow: 'mallpoints_convert', limit: 500 }),
      adminApi.listLiquidityActivity({ flow: 'mlcns_swap_to_points', limit: 500 }),
      adminApi.getMallpointsMetrics(),
      adminApi.getUncreditedSwaps(50),
    ]);
    if (l.ok && l.data) {
      setItems(l.data.items);
      if (flowFilter === 'all') {
        setFlowsSeen((prev) => Array.from(new Set([...prev, ...l.data!.items.map((i) => i.flow)])));
      }
    }
    if (c.ok && c.data) setConversions({ items: c.data.items, total: c.data.total });
    if (sw.ok && sw.data) setSwaps({ items: sw.data.items, total: sw.data.total });
    if (mp.ok && mp.data) setMpMetrics(mp.data);
    if (sb.ok && sb.data) setSwapBacklog(sb.data);
    setErrors(collectErrors([
      ['liquidity activity', l],
      ['conversion ledger', c],
      ['swap ledger', sw],
      ['mallpoints metrics', mp],
      ['swap backlog', sb],
    ]));
  };

  // Changing the flow filter is a new question, so that run is a load; the
  // timer afterwards is a refresh of the same question.
  useAdminPoller(() => void load(), 30000, [flowFilter]);

  // Filter options = the known enum ∪ flows actually observed in the data —
  // so new backend flow types are filterable as soon as they appear.
  const flowOptions = useMemo(
    () => Array.from(new Set([...Object.keys(LIQUIDITY_FLOW_LABELS), ...flowsSeen])),
    [flowsSeen]
  );

  const at = mpMetrics?.allTime;

  return (
    <>
      <AdminErrorBanner errors={errors} />

      <div className="stat-grid">
        <div className="card">
          <div className="card-label">MLPTS bought (all-time)</div>
          <div className="card-value">{at ? formatKes(at.purchases.kes) : '—'}</div>
          <div className="card-sub">
            {at ? `${at.purchases.mlpts} MLPTS across ${at.purchases.count} M-Pesa purchases` : 'metrics not read'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">MLPTS held now</div>
          <div className="card-value">{at ? fmtNum(at.heldNow.balance) : '—'}</div>
          <div className="card-sub">{at ? `${fmtNum(at.heldNow.accounts)} Mallpoint accounts` : 'metrics not read'}</div>
        </div>
        <div className="card">
          <div className="card-label">MLPTS issued as rewards</div>
          <div className="card-value">{at ? fmtNum(at.rewardsIssuedMlpts) : '—'}</div>
          <div className="card-sub">{at ? `${fmtNum(at.rewardTxCount)} credit transactions (task, review, referral, edu, admin)` : 'metrics not read'}</div>
        </div>
        <div className="card">
          <div className="card-label">MLPTS spent</div>
          <div className="card-value">{at ? fmtNum(at.spentMlpts) : '—'}</div>
          <div className="card-sub">{at ? `${fmtNum(at.spendTxCount)} debit transactions` : 'metrics not read'}</div>
        </div>
        <div className="card">
          <div className="card-label">Conversions → MLCNS</div>
          <div className="card-value">{at ? `${fmtNum(at.conversions.mlcnsIssued)}` : '—'}</div>
          <div className="card-sub">
            {at ? `MLCNS issued · ${formatKes(at.conversions.kesValue)} MLPTS value · ${at.conversions.count} settled` : 'metrics not read'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">Swaps MLCNS → MLPTS</div>
          <div className="card-value">{at ? fmtNum(at.swaps.mlptsCreated) : '—'}</div>
          <div className="card-sub">
            {at
              ? `MLPTS created · ${fmtNum(at.swaps.mlcnsIn)} MLCNS custodied at the swap pool · ${at.swaps.count} settled`
              : 'metrics not read'}
          </div>
        </div>
        <div className="card">
          <div className="card-label">MLCNS remaining (bought − paid)</div>
          <div className="card-value">{at ? fmtNum(at.mlcns.remaining) : '—'}</div>
          <div className="card-sub">
            {at
              ? `bought ${fmtNum(at.mlcns.boughtIn)} (${formatKes(at.mlcns.buyKes)}) · paid out ${fmtNum(at.mlcns.paidOut)} (${formatKes(at.mlcns.payoutKes)})`
              : 'metrics not read'}
          </div>
        </div>
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Mallpoints & Mallcoin ledger by month</h2>
          <span className="sub">last 12 months, UTC · remaining = bought − paid out, carried forward</span>
        </div>
        {!mpMetrics && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>Mallpoints metrics could not be read.</div>
        )}
        {mpMetrics && (
          <table className="tbl">
            <thead>
              <tr>
                <th>Month</th>
                <th>MLPTS bought</th>
                <th>KES in</th>
                <th>Rewarded (MLPTS)</th>
                <th>Spent (MLPTS)</th>
                <th>Converted → MLCNS</th>
                <th>Swapped → MLPTS</th>
                <th>MLCNS bought</th>
                <th>MLCNS paid out</th>
                <th>MLCNS remaining</th>
              </tr>
            </thead>
            <tbody>
              {mpMetrics.monthly.map((r) => {
                const inactive = !r.purchaseCount && !r.rewardCount && !r.spendCount && !r.conversionCount && !r.swapCount && !r.buyCount && !r.payoutCount;
                return (
                  <tr key={r.month} style={inactive ? { color: 'var(--txt-3)' } : undefined}>
                    <td>{r.month}</td>
                    <td className="num">{r.purchaseCount ? `${r.mlptsPurchased} (${r.purchaseCount})` : '—'}</td>
                    <td className="num">{r.purchaseKes ? formatKes(r.purchaseKes) : '—'}</td>
                    <td className="num">{r.rewardCount ? `${r.rewardedMlpts} (${r.rewardCount})` : '—'}</td>
                    <td className="num">{r.spendCount ? `${r.spentMlpts} (${r.spendCount})` : '—'}</td>
                    <td className="num">{r.conversionCount ? `${r.conversionMlcnsIssued} (${r.conversionCount})` : '—'}</td>
                    <td className="num">{r.swapCount ? `${r.swapMlptsCreated} (${r.swapCount})` : '—'}</td>
                    <td className="num">{r.buyCount ? `${r.mlcnsBoughtIn} (${r.buyCount})` : '—'}</td>
                    <td className="num">{r.payoutCount ? `${r.mlcnsPaidOut} (${r.payoutCount})` : '—'}</td>
                    <td className="num" style={{ fontWeight: 600 }}>{r.mlcnsRemaining}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Mallpoints → Mallcoin conversions</h2>
          <span className="sub">every conversion collection · admin-only</span>
        </div>
        {!conversions.items.length && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>No Mallpoints conversions have been settled yet.</div>
        )}
        {conversions.items.length > 0 && (
          <table className="tbl">
            <thead>
              <tr>
                <th>Wallet</th>
                <th>MLCNS credited</th>
                <th>MLPTS value (KES)</th>
                <th>Status</th>
                <th>Stage</th>
                <th>Reference</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {conversions.items.map((i) => (
                <tr key={i._id}>
                  <td className="tiny mono">{i.walletAddress ? `${i.walletAddress.slice(0, 12)}…${i.walletAddress.slice(-6)}` : '—'}</td>
                  <td className="num">{i.amountMlcns != null ? `${i.amountMlcns} MLCNS` : '—'}</td>
                  <td className="num">{i.fiatAmount != null ? formatKes(i.fiatAmount) : '—'}</td>
                  <td>
                    <span className={`chip ${i.status === 'success' ? 'green' : i.status === 'failed' ? 'red' : 'gold'}`}>{i.status}</span>
                  </td>
                  <td className="tiny">{i.stage}</td>
                  <td className="tiny mono">{i.creditTxHash ? `${i.creditTxHash.slice(0, 14)}…` : '—'}</td>
                  <td className="tiny">{timeAgo(i.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Mallcoin → Mallpoints swaps</h2>
          <span className="sub">every settled reverse leg · the Mallcoin is custodied at the pool, not cashed out · admin-only</span>
        </div>
        {!swaps.items.length && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>No Mallcoin-to-Mallpoints swaps have been settled yet.</div>
        )}
        {swaps.items.length > 0 && (
          <table className="tbl">
            <thead>
              <tr>
                <th>Wallet</th>
                <th>MLCNS in</th>
                <th>MLPTS created</th>
                <th>Status</th>
                <th>Transfer</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {swaps.items.map((i) => (
                <tr key={i._id}>
                  <td className="tiny mono">{i.walletAddress ? `${i.walletAddress.slice(0, 12)}…${i.walletAddress.slice(-6)}` : '—'}</td>
                  <td className="num">{i.amountMlcns != null ? `${i.amountMlcns} MLCNS` : '—'}</td>
                  <td className="num">{typeof i.metadata?.mlptsCredited === 'number' ? `${i.metadata.mlptsCredited} MLPTS` : '—'}</td>
                  <td>
                    <span className={`chip ${i.status === 'success' ? 'green' : i.status === 'failed' ? 'red' : 'gold'}`}>{i.status}</span>
                  </td>
                  <td className="tiny mono">{i.creditTxHash ? `${i.creditTxHash.slice(0, 14)}…` : '—'}</td>
                  <td className="tiny">{timeAgo(i.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Swap backlog</h2>
          <span className="sub">
            {swapBacklog
              ? `${swapBacklog.count} swap${swapBacklog.count === 1 ? '' : 's'} not yet credited · ${fmtNum(swapBacklog.heldMlcns)} MLCNS held at the pool · ${fmtNum(swapBacklog.owedPoints)} MLPTS owed`
              : 'backlog not read'}
          </span>
        </div>
        {swapBacklog === null && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>Loading swap backlog…</div>
        )}
        {swapBacklog !== null && swapBacklog.count === 0 && (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>
            No swap is waiting on a credit — every Mallcoin that reached the pool has had its Mallpoints minted.
          </div>
        )}
        {(swapBacklog?.items.length ?? 0) > 0 && (
          <>
            <div style={{ color: 'var(--txt-3)', fontSize: 12, padding: '0 0 10px' }}>
              Settling again with the same transfer hash finishes these; the credit is never counted twice for one transfer.
            </div>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Wallet</th>
                  <th>MLCNS held</th>
                  <th>MLPTS owed</th>
                  <th>State</th>
                  <th>Transfer</th>
                  <th>Why it stopped</th>
                  <th>Age</th>
                </tr>
              </thead>
              <tbody>
                {swapBacklog!.items.map((s) => (
                  <tr key={s._id}>
                    <td className="tiny mono">{`${s.address.slice(0, 12)}…${s.address.slice(-6)}`}</td>
                    <td className="num">{fmtNum(s.mlcns)}</td>
                    <td className="num">{fmtNum(s.points)}</td>
                    <td>
                      <span className={`chip ${s.status === 'credit_failed' ? 'red' : 'gold'}`}>
                        {s.status === 'crediting' ? 'interrupted mid-settle' : s.status}
                      </span>
                    </td>
                    <td className="tiny mono">{s.txHash ? `${s.txHash.slice(0, 14)}…` : '— no transfer recorded'}</td>
                    <td className="tiny">{s.creditError || (s.txHash ? 'settle did not finish' : 'quote opened, transfer never claimed')}</td>
                    <td className="tiny">{timeAgo(s.updatedAt || s.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      <div className="card mt">
        <div className="sec-title">
          <h2>Liquidity activity</h2>
          <span className="sub">latest 50 entries · admin-only</span>
          <select
            className="input"
            style={{ marginLeft: 'auto', width: 'auto', padding: '6px 10px', fontSize: 12 }}
            value={flowFilter}
            onChange={(e) => setFlowFilter(e.target.value)}
            title="Filter by transaction flow type"
          >
            <option value="all">All flows</option>
            {flowOptions.map((f) => (
              <option key={f} value={f}>{flowLabel(f)}</option>
            ))}
          </select>
        </div>
        {!items.length && <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>No liquidity events yet{flowFilter !== 'all' ? ` for flow "${flowLabel(flowFilter)}"` : ''}.</div>}
        <table className="tbl">
          <thead>
            <tr>
              <th>Flow</th>
              <th>Stage</th>
              <th>Status</th>
              <th>Amount</th>
              <th>Wallet</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i._id}>
                <td>
                  <span className="chip gold" title={i.flow}>{flowLabel(i.flow)}</span>
                </td>
                <td>{i.stage}</td>
                <td>
                  <span
                    className={`chip ${i.status === 'success' ? 'green' : i.status === 'failed' ? 'red' : 'gold'}`}
                  >
                    {i.status}
                  </span>
                </td>
                <td className="num">
                  {i.amountMlcns ? `${i.amountMlcns} MLCNS` : i.fiatAmount ? formatKes(i.fiatAmount) : '—'}
                </td>
                <td className="tiny mono">{i.walletAddress ? `${i.walletAddress.slice(0, 10)}…` : '—'}</td>
                <td className="tiny">{timeAgo(i.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// Suppress unused-imports lint hints for types referenced only in JSDoc.
export type _CategoryTypeRefs =
  | AdminDashboardStats
  | AdminUser
  | AdminValidatorApplication
  | AdminKycSubmission
  | AdminAmlReview
  | AdminStructuringFlag
  | AdminCampaign
  | AdminSubmission
  | AdminBadgePurchase
  | AdminBadgeIssuance
  | BurnPolicyEntry
  | DynamicBurnThresholdEntry
  | LiquidityActivityItem;
