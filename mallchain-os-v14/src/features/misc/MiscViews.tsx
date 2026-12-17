import { useEffect, useMemo, useRef, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import { settingsApi } from '../../services/settingsApi';
import { useContentProtection } from '../../hooks/useContentProtection';
import {
  NOTIF_KINDS,
  NOTIF_KIND_LABEL,
  type NotifKind,
} from '../../services/notificationsApi';
import {
  groupByDay,
  notifFieldLabel,
  timeAgo,
  useNotificationFeed,
  type FeedEntry,
} from '../../services/notificationFeed';

/** Small utility views — Learning and the Notifications centre.
 *  Careers lives in features/careers now that it reads and writes real
 *  openings; the old Social Tasks and Network Analytics pages were removed
 *  rather than shipped, because their only content was a list of rewards no
 *  backend pays out and a stats panel no endpoint serves. */
const LESSONS = [
  {
    t: 'What is Mallcoin (MALL)?',
    d: 'Core token economics',
    body: [
      'MALL has a fixed total supply of 670,000,000 — nothing beyond that ever gets minted. New coins enter circulation on a fixed emission schedule, not on demand.',
      'Emission runs in 36-month phases. Phase 1 releases 3,000,000 MALL per month; every phase after that halves the previous rate (phase 2 = 1,500,000/month, phase 3 = 750,000/month, and so on). Nobody can speed this up — it\'s a fixed schedule, not a market decision.',
      'MALL is also what you actually hold and spend day to day (buy/sell, send, stake). On-chain and in the API the same coin is recorded under the MLCNS denomination, so an explorer row or a developer document may call it MLCNS — it is the same token, one balance in the wallet.',
      'Transfers carry a small fee (currently 1% at time of writing). Half goes to active stakers, split proportionally to how much they\'ve staked; half goes to the treasury. This is what "staking rewards" actually are on this chain — a share of real transaction activity, not tokens created from nothing.',
    ],
  },
  {
    t: 'Mining vs participation',
    d: 'Campaign Participants model',
    body: [
      'There\'s no proof-of-work mining here — "Mines" is this app\'s name for its content/task-review system, unrelated to how the underlying chain reaches consensus (see the next lesson for that).',
      'A Campaign Participant completes tasks from active campaigns (the Mines tab) and submits proof of completion. A separate pool of reviewers — a random 6 per submission — votes to approve or reject it.',
      'Each reviewer\'s vote is weighted by their own reputation score (0–100, starting at 50 for a brand-new reviewer), not counted equally — a reviewer with a track record of careful, responsive voting carries more weight than one who doesn\'t.',
      'A submission is approved once the reputation-weighted "yes" votes clear 60% of the total weight cast. Reviewers who never show up to vote lose reputation, and three consecutive no-shows suspends their reviewer stake — the incentive is to actually review, not just hold the role.',
    ],
  },
  {
    t: 'Validators & consensus',
    d: 'How blocks actually get produced',
    body: [
      'This is a completely different "validator" from the reviewers in the previous lesson — this one is about how the blockchain itself reaches agreement on every block, using the standard Cosmos SDK proof-of-stake model (Tendermint/CometBFT consensus).',
      'A validator runs a node and bonds `stake` (this chain\'s native gas/staking token — see the runbook on operator funding if you want the full "where does stake come from" answer). Delegators can add their own stake behind a validator they trust, sharing in that validator\'s rewards minus its commission.',
      'Missing blocks past a configured threshold (currently: signing fewer than 50% of the last 100 blocks) gets a validator jailed — temporarily removed from duty, earning nothing, until it un-jails itself. Double-signing (the same validator signing two conflicting blocks, usually from running the same key on two machines by mistake) is slashed — a real, non-refundable loss of 5% of that validator\'s stake. Ordinary downtime is a smaller 1% slash on top of the jailing.',
      'Anyone can become a validator — see the "Become a Validator" guide for the actual step-by-step (it\'s a technical, operator-level task, not something done through this app\'s UI).',
    ],
  },
  {
    t: 'Escrow & marketplace safety',
    d: 'How a marketplace purchase is actually protected',
    body: [
      'When a buyer pays for something through the marketplace, their funds move into an on-chain escrow — not directly to the seller — where they\'re held until the deal is confirmed.',
      'The buyer releases funds once they\'re satisfied (only the buyer can trigger a release), or the seller can refund the buyer (only the seller can trigger a refund) if the deal falls through. Neither side can unilaterally take the other\'s side of that decision.',
      'If something\'s wrong, the buyer can open a dispute during the escrow\'s dispute window, freezing the funds until it\'s resolved rather than letting a release happen on autopilot.',
      'Every one of these actions — create, release, refund, dispute — is validated on-chain before anything moves: real addresses, a real positive amount, a real (non-empty) escrow reference. Malformed or malicious-looking requests get rejected before they ever touch anyone\'s balance.',
    ],
  },
];

export const Learning = () => {
  useStoreVersion();
  const st = store.state;
  const authed = Boolean(st.user.authed && st.user.id);
  const accountId = st.user.id;
  const [syncing, setSyncing] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);

  // Pull saved lesson progress from the account document once per account so
  // progress follows the user across devices. Local store stays the instant
  // paint; the server answer fills in what this browser has not seen.
  useEffect(() => {
    if (!authed) return;
    let cancelled = false;
    settingsApi.get().then((res) => {
      if (cancelled || !res.ok || !res.data) return;
      const completed = res.data.learning?.completed ?? [];
      let changed = false;
      for (const i of completed) {
        if (Number.isInteger(i) && i >= 0 && i < LESSONS.length && !st.learning[i]) {
          st.learning[i] = true;
          changed = true;
        }
      }
      if (changed) store.commit();
    }).catch(() => { /* offline: local progress still renders */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed, accountId]);

  const toggle = (i: number) => {
    const next = !st.learning[i];
    st.learning[i] = next;
    store.commit();
    if (!authed) return;
    const completed = LESSONS.map((_, idx) => idx).filter((idx) => st.learning[idx]);
    setSyncing(true);
    settingsApi.update({ learning: { completed } }).then((res) => {
      setSyncing(false);
      if (!res.ok) toast(res.error || 'Progress saved on this device, but could not sync to your account', false);
    }).catch(() => {
      setSyncing(false);
      toast('Progress saved on this device, but could not sync to your account', false);
    });
  };
  const lessons = LESSONS.map((l, i) => ({ ...l, done: st.learning[i] }));
  return (
    <div>
      <div className="view-head"><h1 className="text-gradient">Learning</h1><span className="sub">Mallchain Academy</span></div>
      <div className="stagger">
      {lessons.map((l, i) => (
        <div key={l.t} className="card card-glow bg-gradient-card card-hover mb">
          <div className="row" style={{ cursor: 'pointer' }} onClick={() => setExpanded(expanded === i ? null : i)}>
            <div className="grow"><b>{l.t}</b><div className="tiny">{l.d}</div></div>
            <span className="tiny muted" style={{ marginRight: 8 }}>{expanded === i ? '▲' : '▼'}</span>
            <button
              className="btn btn-ghost btn-sm"
              onClick={(e) => { e.stopPropagation(); toggle(i); }}
            >
              {l.done ? '✓ Completed' : 'Mark complete'}
            </button>
          </div>
          {expanded === i && (
            <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {l.body.map((p, pi) => (
                <p key={pi} className="tiny" style={{ margin: 0, lineHeight: 1.6 }}>{p}</p>
              ))}
            </div>
          )}
        </div>
      ))}
      </div>
      <div className="tiny">
        Progress {lessons.filter((l) => l.done).length}/{lessons.length} lessons —{' '}
        {authed
          ? (syncing ? 'saving to your account…' : 'synced to your account.')
          : 'marked on this device. Sign in to sync progress to your account.'}
      </div>
    </div>
  );
};

const KIND_ICONS: Record<NotifKind, string> = {
  transaction: '↔',
  security: '🛡',
  governance: '⚖',
  campaign: '📣',
  badge: '🏅',
  marketing: '📣',
  system: '⚙',
};

/** Where each kind is acted on — every notification card gets an "Open" link
 *  so the row leads somewhere usable, not just readable. */
const KIND_ROUTES: Partial<Record<NotifKind, string>> = {
  transaction: '/wallet',
  security: '/settings',
  governance: '/governance',
  campaign: '/mines',
  marketing: '/marketplace',
  badge: '/profile',
};

/** Only primitives get rendered out of a notification's `data` payload — the
 *  backend stores it as Mixed, so a nested object or array would otherwise
 *  show up as "[object Object]" or crash on React's child rules. */
function dataFields(data: unknown): Array<[string, string]> {
  if (!data || typeof data !== 'object') return [];
  return Object.entries(data as Record<string, unknown>)
    .filter(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
    .slice(0, 6)
    .map(([k, v]) => [notifFieldLabel(k), v === null ? '—' : String(v)]);
}

export const NotificationsView = () => {
  useStoreVersion();
  const st = store.state;
  const pageRef = useRef<HTMLDivElement>(null);
  useContentProtection(pageRef, true);
  const [kindFilter, setKindFilter] = useState<'all' | NotifKind>('all');
  const [readFilter, setReadFilter] = useState<'all' | 'unread'>('all');
  const [query, setQuery] = useState('');

  // TopBar owns the background refresh; this page reads the same store, so a
  // row marked read here is already read in the bell when the panel next opens.
  const { state: feedState, entries, unread, hasMore, feed } =
    useNotificationFeed(st.user.authed ? st.user.id : null, { pollMs: 0 });

  const counts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const entry of entries) out[entry.kind] = (out[entry.kind] || 0) + 1;
    return out;
  }, [entries]);

  const needle = query.trim().toLowerCase();
  const shown = entries.filter((e) =>
    (kindFilter === 'all' || e.kind === kindFilter)
    && (readFilter === 'all' || !e.read)
    && (!needle || `${e.title} ${e.body}`.toLowerCase().includes(needle)),
  );
  const sections = groupByDay(shown);

  const markAll = async () => {
    if (await feed.markAllRead()) toast('All notifications marked read');
    else toast(feedState.error || 'Could not mark your notifications as read', false);
  };
  const dismiss = async (entry: FeedEntry) => {
    if (await feed.dismiss(entry.key)) return;
    toast(feedState.error || 'Could not dismiss that notification', false);
  };
  const openEntry = async (entry: FeedEntry) => {
    if (entry.read) return;
    if (entry.source === 'device') {
      feed.markDeviceRead(entry.key);
      return;
    }
    if (await feed.markRead(entry.key)) return;
    toast(feedState.error || 'Could not mark that notification as read', false);
  };

  const filtersActive = kindFilter !== 'all' || readFilter !== 'all' || !!needle;
  const clearFilters = () => { setQuery(''); setKindFilter('all'); setReadFilter('all'); };
  // Filters did work, there is simply nothing to show. The empty state below
  // offers the way out, so the toolbar must not offer the same button twice.
  const nothingMatches = !feedState.loading && entries.length > 0 && shown.length === 0;

  // A fragment list ("are type Security, matching “badge”") is only grammatical
  // for one filter at a time. Naming the active filters after a colon reads
  // correctly for every combination.
  const activeFilters = [
    kindFilter !== 'all' ? NOTIF_KIND_LABEL[kindFilter].toLowerCase() : '',
    readFilter === 'unread' ? 'unread only' : '',
    needle ? `“${query.trim()}”` : '',
  ].filter(Boolean);

  return (
    <div ref={pageRef}>
      <div className="view-head">
        <h1 className="text-gradient">Notifications</h1>
        <span className="sub">{unread > 0 ? `${unread} unread` : 'All caught up'}</span>
        <span className="nc-head-actions">
          {unread > 0 && (
            <button className="btn btn-ghost btn-sm" onClick={() => void markAll()}>Mark all read</button>
          )}
          <a className="btn btn-ghost btn-sm" href="#/settings">Notification settings</a>
        </span>
      </div>

      {feedState.error && (
        <div className="card card-glow nc-error mb" role="alert">
          <span>{feedState.error}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => void feed.refresh()}>Try again</button>
        </div>
      )}

      <div className="mc-subnav" style={{ marginBottom: 10 }}>
        {(['all', 'unread'] as const).map((f) => (
          <button key={f} className={readFilter === f ? 'on' : ''} onClick={() => setReadFilter(f)}>
            {f === 'all' ? `All${feedState.total ? ` (${feedState.total})` : ''}` : `Unread${unread ? ` (${unread})` : ''}`}
          </button>
        ))}
      </div>

      {/* One chip per value the server's `type` enum can actually hold. The
          tabs this page used before — wallet, mines, validators — matched
          nothing in that enum, so three of the six were permanently empty. */}
      <div className="nc-chips">
        <button className={kindFilter === 'all' ? 'on' : ''} onClick={() => setKindFilter('all')}>All types</button>
        {NOTIF_KINDS.map((k) => (
          <button key={k} className={kindFilter === k ? 'on' : ''} onClick={() => setKindFilter(k)}>
            {KIND_ICONS[k]} {NOTIF_KIND_LABEL[k]}{counts[k] ? ` ${counts[k]}` : ''}
          </button>
        ))}
      </div>

      <div className="nc-search">
        <input
          type="search"
          aria-label="Search your notifications"
          placeholder="Search your notifications…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {filtersActive && !nothingMatches && (
          <button className="btn btn-ghost btn-sm" onClick={clearFilters}>Clear filters</button>
        )}
      </div>

      {feedState.loading && entries.length === 0 && (
        <div className="nc-skel" aria-hidden="true">
          {[0, 1, 2, 3].map((i) => <div key={i} className="nc-skel-row"><span className="sk-ico" /><span className="sk-line" /><span className="sk-line short" /></div>)}
        </div>
      )}

      {!feedState.loading && entries.length === 0 && (
        <div className="empty-state">
          <div className="es-ico">🔔</div>
          <div className="es-t">Nothing here yet</div>
          <div className="es-m">
            {feedState.owner
              ? 'Wallet, marketplace, governance and security events land here as they happen. Everything you see is the server’s copy for this account, so it is the same on any device you sign in from.'
              : 'Notifications belong to your account — sign in to see them.'}
          </div>
        </div>
      )}

      {nothingMatches && (
        <div className="empty-state">
          <div className="es-ico">🔍</div>
          <div className="es-t">No notifications match</div>
          <div className="es-m">
            {`None of your ${entries.length} loaded notifications match${activeFilters.length ? `: ${activeFilters.join(', ')}` : ' the current filters'}.`}
            {hasMore && ' Older notifications are still waiting below — load them and search again.'}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={clearFilters}>Clear filters</button>
        </div>
      )}

      {sections.map((section) => (
        <section key={section.label} className="nc-day">
          <div className="nc-day-head">{section.label}</div>
          <div className="stagger">
            {section.entries.map((entry) => {
              const fields = dataFields(entry.data);
              return (
                <article
                  key={entry.key}
                  role="button"
                  tabIndex={0}
                  className={'card card-glow bg-gradient-card card-hover mb list-row nc-item' + (entry.read ? '' : ' unread')}
                  onClick={() => void openEntry(entry)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    void openEntry(entry);
                  }}
                >
                  <span className="nc-ico" aria-hidden="true">{KIND_ICONS[entry.kind]}</span>
                  <div className="grow">
                    <div className="t">{entry.title}</div>
                    {entry.body && <div className="m">{entry.body}</div>}
                    <div className="nc-meta">
                      <span className="chip">{NOTIF_KIND_LABEL[entry.kind]}</span>
                      <span className="tiny nc-time" title={new Date(entry.createdAt).toLocaleString()}>{timeAgo(entry.createdAt)}</span>
                      {KIND_ROUTES[entry.kind] && (
                        <a className="nc-open" href={'#' + KIND_ROUTES[entry.kind]} onClick={(e) => e.stopPropagation()}>Open</a>
                      )}
                      {entry.source === 'device' && (
                        <span className={'chip ' + (entry.sync === 'unsynced' ? 'red' : 'gold')}>
                          {entry.sync === 'unsynced' ? 'This device only' : 'Saving…'}
                        </span>
                      )}
                      {entry.source === 'device' && entry.sync === 'unsynced' && entry.reason && (
                        <span className="tiny nc-reason">Not saved to your account — {entry.reason}.</span>
                      )}
                    </div>
                    {fields.length > 0 && (
                      <details className="nc-data" onClick={(e) => e.stopPropagation()}>
                        <summary>Details</summary>
                        <dl>
                          {fields.map(([k, v]) => (
                            <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
                          ))}
                        </dl>
                      </details>
                    )}
                  </div>
                  {!entry.read && <span className="nc-dot" aria-label="Unread" />}
                  <button
                    className="btn btn-ghost btn-sm"
                    aria-label="Dismiss"
                    onClick={(e) => {
                      e.stopPropagation();
                      void dismiss(entry);
                    }}
                  >
                    ✕
                  </button>
                </article>
              );
            })}
          </div>
        </section>
      ))}

      {(hasMore || feedState.loadingMore) && (
        <div className="nc-foot">
          <span className="tiny">{feedState.loadedCount} of {feedState.total} loaded</span>
          <button className="btn btn-ghost btn-sm" disabled={feedState.loadingMore} onClick={() => void feed.loadMore()}>
            {feedState.loadingMore ? 'Loading…' : 'Load older'}
          </button>
        </div>
      )}

      <div className="tiny nc-note">
        Dismissing archives a notification on your account — it disappears from every device and stops counting towards your unread total. Filters and search apply to the notifications loaded here; older ones arrive as you load them.
      </div>

      <div className="capture-note">
        Content protected — copy and screenshots blocked
      </div>
    </div>
  );
};
