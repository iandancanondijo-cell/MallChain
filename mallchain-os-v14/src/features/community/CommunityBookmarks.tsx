/**
 * #/community/bookmarks — the viewer's saved posts, private to this account.
 */
import { useCallback, useEffect, useState } from 'react';
import { communityApi, type CommunityPost } from '../../services/communityApi';
import PostCard from './PostCard';
import {
  CommunityHeader, CommunityLayout, EmptyStream, StreamLoading,
} from './CommunityCommon';

export default function CommunityBookmarks({ navigate }: { navigate: (p: string) => void }) {
  const [posts, setPosts] = useState<CommunityPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await communityApi.bookmarks();
    setLoading(false);
    if (!result.ok) {
      setError(result.error || 'Could not load your bookmarks');
      return;
    }
    setPosts(result.data?.posts || []);
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <CommunityLayout rail navigate={navigate}>
      <CommunityHeader
        title="Bookmarks"
        subtitle="Saved posts, visible only to you"
        onBack={() => navigate('/community')}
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
          icon="🔖"
          title="Nothing saved yet"
          message="Tap the bookmark icon on a post to keep it here."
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
