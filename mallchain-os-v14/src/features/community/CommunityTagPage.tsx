/**
 * #/community/tag/:tag — posts carrying a hashtag.
 *
 * There is no dedicated tag endpoint; the search route already matches the
 * literal "#tag" in post text, which is exactly the set the hashtag index
 * was built from (communityFeed.extractHashtags).
 */
import { useCallback, useEffect, useState } from 'react';
import { communityApi, type CommunityPost } from '../../services/communityApi';
import PostCard from './PostCard';
import {
  CommunityHeader, CommunityLayout, EmptyStream, StreamLoading,
} from './CommunityCommon';

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

export default function CommunityTagPage({ navigate, tag }: { navigate: (p: string) => void; tag: string }) {
  const clean = safeDecode(tag).replace(/^#/, '').toLowerCase();
  const [posts, setPosts] = useState<CommunityPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!clean) {
      setLoading(false);
      setError('That topic link is not valid.');
      return;
    }
    setLoading(true);
    setError(null);
    const result = await communityApi.search(`#${clean}`);
    setLoading(false);
    if (!result.ok) {
      setError(result.error || 'Could not load this topic');
      return;
    }
    setPosts(result.data?.posts || []);
  }, [clean]);

  useEffect(() => { void load(); }, [load]);

  return (
    <CommunityLayout navigate={navigate}>
      <CommunityHeader
        title={`#${clean}`}
        subtitle={loading ? undefined : `${posts.length} ${posts.length === 1 ? 'post' : 'posts'}`}
        onBack={() => navigate('/community/explore')}
      />

      {loading ? (
        <StreamLoading />
      ) : error ? (
        <div className="cm-error">
          <p>{error}</p>
          <button type="button" className="cm-pill" onClick={() => void load()}>Try again</button>
        </div>
      ) : posts.length === 0 ? (
        <EmptyStream
          icon="#"
          title={`No posts with #${clean} yet`}
          message="Be the first to use this hashtag in a post."
        />
      ) : posts.map((post) => (
        <PostCard
          key={post.id}
          post={post}
          navigate={navigate}
          onChange={(next) => setPosts((current) => current.map((row) => (row.id === next.id ? next : row)))}
          onRemoved={(id) => setPosts((current) => current.filter((row) => row.id !== id))}
        />
      ))}
    </CommunityLayout>
  );
}
