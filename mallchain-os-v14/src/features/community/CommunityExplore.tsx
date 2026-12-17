/**
 * #/community/explore — search across posts and people, with trends as the
 * landing state. ?q= deep-links a search.
 */
import { useEffect, useState } from 'react';
import { Search, Loader2, X } from 'lucide-react';
import { toast } from '../../components/ui';
import {
  communityApi, type CommunityPost, type CommunitySearchResult, type CommunityTrend,
} from '../../services/communityApi';
import PostCard from './PostCard';
import {
  Avatar, CommunityHeader, CommunityLayout, EmptyStream, StreamLoading,
} from './CommunityCommon';

export default function CommunityExplore({
  navigate, initialQuery,
}: { navigate: (p: string) => void; initialQuery: string }) {
  const [query, setQuery] = useState(initialQuery);
  const [result, setResult] = useState<CommunitySearchResult | null>(null);
  const [trends, setTrends] = useState<CommunityTrend[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      const trendsResult = await communityApi.trends(7);
      if (live && trendsResult.ok) setTrends(trendsResult.data?.trends || []);
    })();
    return () => { live = false; };
  }, []);

  useEffect(() => {
    const q = initialQuery.trim();
    if (!q) return;
    let live = true;
    setSearching(true);
    void (async () => {
      const found = await communityApi.search(q);
      if (!live) return;
      setSearching(false);
      if (!found.ok) {
        toast(found.error || 'Search failed', false);
        return;
      }
      setResult(found.data || { query: q, posts: [], users: [] });
    })();
    return () => { live = false; };
  }, [initialQuery]);

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) {
      setResult(null);
      return;
    }
    setSearching(true);
    const found = await communityApi.search(q);
    setSearching(false);
    if (!found.ok) {
      toast(found.error || 'Search failed', false);
      return;
    }
    setResult(found.data || { query: q, posts: [], users: [] });
  };

  const clear = () => {
    setQuery('');
    setResult(null);
  };

  const updateRow = (next: CommunityPost) => {
    setResult((current) => (current
      ? { ...current, posts: current.posts.map((row) => (row.id === next.id ? next : row)) }
      : current));
  };

  return (
    <CommunityLayout rail navigate={navigate}>
      <CommunityHeader title="Explore" subtitle="Search posts and people across Mallchain" />

      <form className="cm-explore-search" onSubmit={(e) => void runSearch(e)} role="search">
        <Search size={18} aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search posts, people, hashtags"
          aria-label="Search"
          autoFocus
        />
        {query && (
          <button type="button" className="cm-icon-btn" onClick={clear} aria-label="Clear search">
            <X size={16} aria-hidden="true" />
          </button>
        )}
        <button type="submit" className="cm-pill cm-pill--primary" disabled={searching}>
          {searching ? <Loader2 size={14} className="cm-spin" aria-hidden="true" /> : null}
          Search
        </button>
      </form>

      {searching ? (
        <StreamLoading />
      ) : result ? (
        <>
          {result.users.length > 0 && (
            <section className="cm-explore-people" aria-label="People">
              <h2>People</h2>
              {result.users.map((person) => (
                <a key={person.id} className="cm-person-row" href={`#/community/u/${person.id}`}>
                  <Avatar name={person.name} avatarUrl={person.avatarUrl} id={person.id} size={44} />
                  <span>
                    <strong>{person.name}</strong>
                    {person.username && person.username !== person.name && <small>@{person.username}</small>}
                    {person.bio && <em>{person.bio}</em>}
                  </span>
                </a>
              ))}
            </section>
          )}

          {result.posts.length === 0 && result.users.length === 0 ? (
            <EmptyStream
              icon="🔎"
              title={`No results for “${result.query}”`}
              message="Try a different word, a @name or a #hashtag."
            />
          ) : result.posts.map((post) => (
            <PostCard
              key={post.id}
              post={post}
              navigate={navigate}
              onChange={updateRow}
              onRemoved={(id) => setResult((current) => (current
                ? { ...current, posts: current.posts.filter((row) => row.id !== id) }
                : current))}
            />
          ))}
        </>
      ) : (
        <section className="cm-explore-trends" aria-label="Trending">
          <h2>Trends for you</h2>
          {trends.length === 0 ? (
            <p className="cm-rail-muted">No hashtags in the last 7 days yet.</p>
          ) : trends.map((trend, index) => (
            <a key={trend.tag} className="cm-trend" href={`#/community/tag/${encodeURIComponent(trend.tag)}`}>
              <span className="cm-trend-rank">{index + 1} · Trending on Mallchain</span>
              <strong>#{trend.tag}</strong>
              <span className="cm-trend-count">{trend.posts} {trend.posts === 1 ? 'post' : 'posts'}</span>
            </a>
          ))}
        </section>
      )}
    </CommunityLayout>
  );
}
