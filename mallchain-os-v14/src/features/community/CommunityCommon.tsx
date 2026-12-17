/**
 * Shared pieces of the X-style community surface: the center/rail layout,
 * avatars, relative timestamps, rich text, and the right-hand rail.
 *
 * The visual grammar is X's: flat rows separated by hairlines, bold section
 * headings, pill buttons — no card-per-post stream. Colors come from the app's
 * tokens so dark/light and the rose [data-section="community"] accent both
 * apply without a second palette.
 */
import { useEffect, useState } from 'react';
import {
  Search, TrendingUp, UserPlus, Check, Loader2,
} from 'lucide-react';
import { toast } from '../../components/ui';
import { store } from '../../store/store';
import { resolveAssetUrl } from '../../services/assets';
import { communityApi, type CommunityTrend, type SuggestedUser } from '../../services/communityApi';

/** "12s", "5m", "3h", "6d", then a short date — X's scale. */
export function timeAgo(input: string | null | undefined): string {
  if (!input) return '';
  const then = new Date(input).getTime();
  if (Number.isNaN(then)) return '';
  const diff = Math.max(0, Date.now() - then);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const date = new Date(then);
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function fullDate(input: string | null | undefined): string {
  if (!input) return '';
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function hueOf(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) % 360;
  return hash;
}

export function Avatar({
  name, avatarUrl, id, size = 44,
}: { name: string; avatarUrl?: string | null; id: string; size?: number }) {
  const asset = resolveAssetUrl(avatarUrl);
  const [broken, setBroken] = useState(false);
  const [seenUrl, setSeenUrl] = useState(avatarUrl);
  if (seenUrl !== avatarUrl) {
    setSeenUrl(avatarUrl);
    setBroken(false);
  }
  const showImage = Boolean(asset && !broken);
  const initial = (name || '?').trim().charAt(0).toUpperCase() || '?';
  const hue = hueOf(id || name || '?');
  return (
    <span
      className="cm-avatar"
      style={{
        width: size,
        height: size,
        background: showImage ? 'transparent' : `linear-gradient(135deg, hsl(${hue} 60% 52%), hsl(${(hue + 46) % 360} 58% 36%))`,
        fontSize: Math.round(size * 0.42),
      }}
      aria-hidden="true"
    >
      {showImage && asset
        ? <img src={asset.url} alt="" loading="lazy" onError={() => setBroken(true)} />
        : initial}
    </span>
  );
}

const TOKEN_RE = /(#[\p{L}\p{N}_]+|@[A-Za-z0-9_.]+|https?:\/\/[^\s]+)/gu;

/**
 * Post text with hashtags, mentions and URLs turned into links. Everything
 * else is plain text (React escapes it), so no server-side HTML is trusted.
 */
export function RichText({ text }: { text: string }) {
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(TOKEN_RE)) {
    const token = match[0];
    const at = match.index ?? 0;
    if (at > last) nodes.push(text.slice(last, at));
    if (token.startsWith('#')) {
      const tag = token.slice(1).toLowerCase();
      nodes.push(
        <a key={key++} className="cm-link" href={`#/community/tag/${encodeURIComponent(tag)}`}>
          {token}
        </a>,
      );
    } else if (token.startsWith('@')) {
      nodes.push(
        <a key={key++} className="cm-link" href={`#/community/explore?q=${encodeURIComponent(token.slice(1))}`}>
          {token}
        </a>,
      );
    } else {
      nodes.push(
        <a key={key++} className="cm-link" href={token} target="_blank" rel="noopener noreferrer nofollow">
          {token.replace(/^https?:\/\//, '')}
        </a>,
      );
    }
    last = at + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return <span className="cm-text">{nodes}</span>;
}

export function CommunityLayout({
  children, rail, navigate, className = '',
}: {
  children: React.ReactNode;
  rail?: boolean;
  navigate: (p: string) => void;
  className?: string;
}) {
  return (
    <div className={`cm-page${rail ? ' cm-page--rail' : ''} ${className}`.trim()}>
      <div className="cm-col">{children}</div>
      {rail && (
        <aside className="cm-rail" aria-label="Community sidebar">
          <CommunityRail navigate={navigate} />
        </aside>
      )}
    </div>
  );
}

export function CommunityHeader({
  title, subtitle, onBack, children,
}: { title: string; subtitle?: string; onBack?: () => void; children?: React.ReactNode }) {
  return (
    <header className="cm-header">
      <div className="cm-header-main">
        {onBack && (
          <button type="button" className="cm-icon-btn" onClick={onBack} aria-label="Back">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
          </button>
        )}
        <div>
          <h1>{title}</h1>
          {subtitle && <p>{subtitle}</p>}
        </div>
      </div>
      {children}
    </header>
  );
}

export function EmptyStream({ icon = '💬', title, message }: { icon?: string; title: string; message: string }) {
  return (
    <div className="cm-empty">
      <div className="cm-empty-icon" aria-hidden="true">{icon}</div>
      <h3>{title}</h3>
      <p>{message}</p>
    </div>
  );
}

export function StreamLoading() {
  return (
    <div className="cm-loading" role="status" aria-live="polite">
      <Loader2 size={20} className="cm-spin" aria-hidden="true" />
      <span>Loading the stream…</span>
    </div>
  );
}

/** The right rail: search, trends, people to connect with. */
export function CommunityRail({ navigate }: { navigate: (p: string) => void }) {
  const [query, setQuery] = useState('');
  const [trends, setTrends] = useState<CommunityTrend[]>([]);
  const [people, setPeople] = useState<SuggestedUser[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      const [trendResult, peopleResult] = await Promise.all([communityApi.trends(7), communityApi.suggested()]);
      if (!live) return;
      if (trendResult.ok) setTrends(trendResult.data?.trends || []);
      if (peopleResult.ok) setPeople(peopleResult.data?.users || []);
    })();
    return () => { live = false; };
  }, []);

  const follow = async (user: SuggestedUser) => {
    setBusy(user.id);
    const result = await communityApi.follow(user.id);
    setBusy(null);
    if (!result.ok) {
      toast(result.error || 'Could not connect', false);
      return;
    }
    const following = Boolean(result.data?.following);
    setPeople((rows) => rows.map((row) => (row.id === user.id ? { ...row, isFollowing: following } : row)));
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    navigate(`/community/explore?q=${encodeURIComponent(q)}`);
    setQuery('');
  };

  return (
    <div className="cm-rail-inner">
      <form className="cm-search" onSubmit={submit} role="search">
        <Search size={17} aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search Mallchain"
          aria-label="Search community"
        />
      </form>

      <section className="cm-rail-card" aria-label="Trending topics">
        <h2><TrendingUp size={17} aria-hidden="true" /> Trends for you</h2>
        {trends.length === 0 ? (
          <p className="cm-rail-muted">No hashtags in the last 7 days yet.</p>
        ) : trends.slice(0, 6).map((trend, index) => (
          <a
            key={trend.tag}
            className="cm-trend"
            href={`#/community/tag/${encodeURIComponent(trend.tag)}`}
          >
            <span className="cm-trend-rank">{index + 1} · Trending</span>
            <strong>#{trend.tag}</strong>
            <span className="cm-trend-count">{trend.posts} {trend.posts === 1 ? 'post' : 'posts'}</span>
          </a>
        ))}
        <button type="button" className="cm-rail-more" onClick={() => navigate('/community/explore')}>
          Show more
        </button>
      </section>

      <section className="cm-rail-card" aria-label="People to connect">
        <h2>People to connect</h2>
        {people.length === 0 ? (
          <p className="cm-rail-muted">You've connected with everyone we know about.</p>
        ) : people.slice(0, 5).map((person) => (
          <div key={person.id} className="cm-suggest">
            <a className="cm-suggest-id" href={`#/community/u/${person.id}`}>
              <Avatar name={person.name} avatarUrl={person.avatarUrl} id={person.id} size={40} />
              <span>
                <strong>{person.name}</strong>
                {person.username && person.username !== person.name && <small>@{person.username}</small>}
              </span>
            </a>
            <button
              type="button"
              className={person.isFollowing ? 'cm-pill cm-pill--ghost' : 'cm-pill'}
              disabled={busy === person.id}
              onClick={() => void follow(person)}
            >
              {busy === person.id
                ? <Loader2 size={14} className="cm-spin" aria-hidden="true" />
                : person.isFollowing ? <Check size={14} aria-hidden="true" /> : <UserPlus size={14} aria-hidden="true" />}
              {person.isFollowing ? 'Connected' : 'Connect'}
            </button>
          </div>
        ))}
        <button type="button" className="cm-rail-more" onClick={() => navigate('/community/explore')}>
          Show more
        </button>
      </section>

      <footer className="cm-rail-footer">
        <span>© {new Date().getFullYear()} Mallchain</span>
        <a href="#/terms">Terms</a>
        <a href="#/privacy">Privacy</a>
        <a href="#/docs">Docs</a>
      </footer>
    </div>
  );
}

/** The signed-in viewer, as the stream needs it. */
export function viewer() {
  const user = store.state.user;
  return {
    id: user.id,
    name: user.username || 'You',
    username: user.username || null,
    avatarUrl: user.avatarUrl,
    role: user.role,
  };
}
