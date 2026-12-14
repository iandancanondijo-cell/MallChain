/**
 * #/community/u/:id — profile, with posts/replies/media/likes tabs, follow,
 * bio editing (self) and a direct-message entry point.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  CalendarDays, Loader2, MessageCircle, UserPlus, Check, Pencil,
  Ban, ShieldOff, Download, Coins,
} from 'lucide-react';
import { Modal, toast, useStoreVersion } from '../../components/ui';
import { store } from '../../store/store';
import { socketManager } from '../../services/socket';
import {
  communityApi, type BalanceSharing, type CommunityPoll, type CommunityPost,
  type CommunityProfile,
} from '../../services/communityApi';
import { messagingApi } from '../../services/messagingApi';
import PostCard from './PostCard';
import {
  Avatar, CommunityHeader, CommunityLayout, EmptyStream, StreamLoading,
} from './CommunityCommon';

type Tab = 'posts' | 'replies' | 'media' | 'likes';

function count(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export default function CommunityProfilePage({ navigate, userId }: { navigate: (p: string) => void; userId: string }) {
  useStoreVersion();
  const me = store.state.user;
  const [profile, setProfile] = useState<CommunityProfile | null>(null);
  const [tab, setTab] = useState<Tab>('posts');
  const [posts, setPosts] = useState<CommunityPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [tabLoading, setTabLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editBio, setEditBio] = useState(false);
  const [bioDraft, setBioDraft] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  const [usernameDraft, setUsernameDraft] = useState('');
  const [savingBio, setSavingBio] = useState(false);
  const [importing, setImporting] = useState(false);
  const [sharingOpen, setSharingOpen] = useState(false);
  const [sharing, setSharing] = useState<BalanceSharing | null>(null);
  const [sharingEnabled, setSharingEnabled] = useState(false);
  const [hiddenSet, setHiddenSet] = useState<Set<string>>(new Set());
  const [sharingLoading, setSharingLoading] = useState(false);
  const [savingSharing, setSavingSharing] = useState(false);

  const loadProfile = useCallback(async () => {
    if (!/^[0-9a-fA-F]{24}$/.test(userId)) {
      setLoading(false);
      setError('That profile link is not valid.');
      return;
    }
    setLoading(true);
    setError(null);
    const result = await communityApi.profile(userId);
    setLoading(false);
    if (!result.ok) {
      setError(result.error || 'Could not load this profile');
      return;
    }
    setProfile(result.data?.user || null);
    setBioDraft(result.data?.user?.bio || '');
  }, [userId]);

  const loadTab = useCallback(async (next: Tab) => {
    setTabLoading(true);
    const result = await communityApi.userPosts(userId, next);
    setTabLoading(false);
    if (!result.ok) {
      toast(result.error || 'Could not load this tab', false);
      setPosts([]);
      return;
    }
    setPosts(result.data?.posts || []);
  }, [userId]);

  useEffect(() => { void loadProfile(); }, [loadProfile]);
  useEffect(() => { if (profile) void loadTab(tab); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [tab, profile?.id]);

  useEffect(() => {
    if (!profile) return;
    socketManager.subscribeCommunity();
    const offPost = socketManager.on<CommunityPost>('community:post', (incoming) => {
      if (!incoming || incoming.authorId !== profile.id || incoming.status !== 'published') return;
      if (tab === 'posts' && incoming.parentId) return;
      if (tab === 'replies' && !incoming.parentId) return;
      if (tab === 'media' && (!incoming.parentId && incoming.media.length === 0)) return;
      setPosts((current) => (current.some((row) => row.id === incoming.id) ? current : [incoming, ...current]));
    });
    const offRemove = socketManager.on<{ id: string }>('community:remove', ({ id }) => {
      setPosts((current) => current.filter((row) => row.id !== id && row.repostOf?.id !== id));
    });
    const offLike = socketManager.on<{ id: string; likes: number }>('community:like', ({ id, likes }) => {
      setPosts((current) => current.map((row) => {
        if (row.id === id) return { ...row, likes };
        if (row.repostOf?.id === id) return { ...row, repostOf: { ...row.repostOf, likes } };
        return row;
      }));
    });
    const offPoll = socketManager.on<{ id: string; poll: CommunityPoll }>('community:poll', ({ id, poll }) => {
      setPosts((current) => current.map((row) => (row.id === id ? { ...row, poll } : row)));
    });
    const offReward = socketManager.on<{ id: string; rewardPoints: number }>('community:reward', ({ id, rewardPoints }) => {
      setPosts((current) => current.map((row) => {
        if (row.id === id) return { ...row, rewardPoints };
        if (row.repostOf?.id === id) return { ...row, repostOf: { ...row.repostOf, rewardPoints } };
        return row;
      }));
    });
    const offTip = socketManager.on<{ id: string; tips: { total: number } }>('community:tip', ({ id, tips }) => {
      const total = Number(tips?.total) || 0;
      setPosts((current) => current.map((row) => {
        if (row.id === id) return { ...row, tips: { total, myTotal: row.tips?.myTotal ?? 0 } };
        if (row.repostOf?.id === id) {
          return { ...row, repostOf: { ...row.repostOf, tips: { total, myTotal: row.repostOf.tips?.myTotal ?? 0 } } };
        }
        return row;
      }));
    });
    return () => { offPost(); offRemove(); offLike(); offPoll(); offReward(); offTip(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.id, tab]);

  /** Re-read the header without the page-level spinner (balance gates move). */
  const refreshProfile = useCallback(async () => {
    const result = await communityApi.profile(userId);
    if (result.ok && result.data?.user) setProfile(result.data.user);
  }, [userId]);

  const follow = async () => {
    if (!profile || busy) return;
    setBusy('follow');
    const was = profile.isFollowing;
    const nextFollow = !was;
    setProfile({
      ...profile,
      isFollowing: nextFollow,
      connection: nextFollow ? true : profile.connection,
      followers: Math.max(0, profile.followers + (was ? -1 : 1)),
    });
    const result = await communityApi.follow(profile.id);
    setBusy(null);
    if (!result.ok) {
      setProfile((current) => (current ? { ...current, isFollowing: was, followers: profile.followers } : current));
      toast(result.error || 'Could not connect', false);
      return;
    }
    setProfile((current) => (current
      ? { ...current, isFollowing: Boolean(result.data?.following), followers: Number(result.data?.followers) || 0 }
      : current));
    // Unfollowing can drop the last follow direction, which re-hides the balance.
    if (!result.data?.following) void refreshProfile();
  };

  const toggleBlock = async () => {
    if (!profile || busy) return;
    setBusy('block');
    const result = await communityApi.block(profile.id);
    setBusy(null);
    if (!result.ok) {
      toast(result.error || 'Could not update the block', false);
      return;
    }
    if (result.data?.blocked) {
      setProfile({
        ...profile, isBlocked: true, isFollowing: false, connection: false, balance: null,
      });
      setPosts([]);
      toast('Account blocked');
      return;
    }
    setProfile({ ...profile, isBlocked: false });
    toast('Account unblocked');
    void refreshProfile();
    void loadTab(tab);
  };

  const message = async () => {
    if (!profile || busy) return;
    setBusy('message');
    const result = await messagingApi.start({ recipientId: profile.id });
    setBusy(null);
    if (!result.ok || !result.data?.conversation) {
      toast(result.error || 'Could not start the conversation', false);
      return;
    }
    navigate(`/community/messages?c=${result.data.conversation.id}`);
  };

  const saveProfile = async () => {
    setSavingBio(true);
    const result = await communityApi.updateProfile({
      bio: bioDraft.trim(),
      name: nameDraft.trim(),
      username: usernameDraft.trim(),
    });
    setSavingBio(false);
    if (!result.ok) {
      toast(result.error || 'Could not save your profile', false);
      return;
    }
    const name = result.data?.name || '';
    const username = result.data?.username || '';
    const bio = result.data?.bio || '';
    setProfile((current) => (current ? {
      ...current,
      name: name || current.name,
      username: username || null,
      bio: bio || null,
    } : current));
    store.state.user.name = name || store.state.user.name;
    store.state.user.bio = bio;
    store.commit();
    setEditBio(false);
    toast('Profile updated');
  };

  /** Fill the editor from the name, handle and bio the account registered with. */
  const importAccount = async () => {
    if (importing) return;
    setImporting(true);
    const result = await communityApi.account();
    setImporting(false);
    if (!result.ok || !result.data?.account) {
      toast(result.error || 'Could not read your account details', false);
      return;
    }
    const account = result.data.account;
    setNameDraft(account.name || '');
    setUsernameDraft(account.username || '');
    if (account.bio) setBioDraft(account.bio);
    toast('Registration details loaded — review and save');
  };

  const openSharing = async () => {
    setSharingOpen(true);
    setSharingLoading(true);
    const result = await communityApi.balanceSharing();
    setSharingLoading(false);
    if (!result.ok || !result.data) {
      toast(result.error || 'Could not load balance sharing', false);
      return;
    }
    setSharing(result.data);
    setSharingEnabled(result.data.enabled);
    setHiddenSet(new Set(result.data.connections.filter((entry) => entry.hidden).map((entry) => entry.id)));
  };

  const toggleSharingConnection = (id: string, share: boolean) => {
    setHiddenSet((current) => {
      const next = new Set(current);
      if (share) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const saveSharing = async () => {
    setSavingSharing(true);
    const result = await communityApi.updateBalanceSharing({
      enabled: sharingEnabled,
      hiddenFrom: [...hiddenSet],
    });
    setSavingSharing(false);
    if (!result.ok) {
      toast(result.error || 'Could not save balance sharing', false);
      return;
    }
    setProfile((current) => (current ? { ...current, sharesBalance: Boolean(result.data?.enabled) } : current));
    setSharingOpen(false);
    toast(result.data?.enabled ? 'Balance sharing is on' : 'Balance sharing is off');
  };

  const tabs: { id: Tab; label: string }[] = [
    { id: 'posts', label: 'Posts' },
    { id: 'replies', label: 'Replies' },
    { id: 'media', label: 'Media' },
    ...(profile?.isSelf ? [{ id: 'likes' as Tab, label: 'Likes' }] : []),
  ];

  return (
    <CommunityLayout rail navigate={navigate}>
      <CommunityHeader
        title={profile ? profile.name : 'Profile'}
        subtitle={profile ? `${count(profile.posts)} posts` : undefined}
        onBack={() => navigate('/community')}
      />

      {loading ? (
        <StreamLoading />
      ) : error || !profile ? (
        <div className="cm-error">
          <p>{error || 'Profile not found.'}</p>
          <button type="button" className="cm-pill" onClick={() => navigate('/community')}>Back to the timeline</button>
        </div>
      ) : (
        <>
          <div className="cm-profile-banner" aria-hidden="true" />
          <div className="cm-profile-head">
            <Avatar name={profile.name} avatarUrl={profile.avatarUrl} id={profile.id} size={88} />
            <div className="cm-profile-actions">
              {profile.isSelf ? (
                <>
                  <button
                    type="button"
                    className="cm-pill cm-pill--ghost"
                    onClick={() => void openSharing()}
                    title="Choose who can see your balance"
                  >
                    <Coins size={14} aria-hidden="true" /> Balance sharing
                  </button>
                  <button
                    type="button"
                    className="cm-pill cm-pill--ghost"
                    onClick={() => {
                      setBioDraft(profile.bio || '');
                      setNameDraft(profile.name);
                      setUsernameDraft(profile.username || '');
                      setEditBio(true);
                    }}
                  >
                    <Pencil size={14} aria-hidden="true" /> Edit profile
                  </button>
                </>
              ) : profile.isBlocked ? (
                <button
                  type="button"
                  className="cm-pill cm-pill--ghost"
                  onClick={() => void toggleBlock()}
                  disabled={busy === 'block'}
                >
                  <ShieldOff size={14} aria-hidden="true" /> Unblock
                </button>
              ) : (
                <>
                  {!profile.blockedByThem && (
                    <button
                      type="button"
                      className="cm-icon-btn"
                      onClick={() => void message()}
                      disabled={busy === 'message' || profile.deleted}
                      aria-label="Message"
                      title="Message"
                    >
                      {busy === 'message' ? <Loader2 size={17} className="cm-spin" aria-hidden="true" /> : <MessageCircle size={17} aria-hidden="true" />}
                    </button>
                  )}
                  <button
                    type="button"
                    className={profile.isFollowing ? 'cm-pill cm-pill--ghost' : 'cm-pill cm-pill--primary'}
                    onClick={() => void follow()}
                    disabled={busy === 'follow' || profile.deleted}
                  >
                    {profile.isFollowing ? <Check size={14} aria-hidden="true" /> : <UserPlus size={14} aria-hidden="true" />}
                    {profile.isFollowing ? 'Connected' : 'Connect'}
                  </button>
                  <button
                    type="button"
                    className="cm-icon-btn cm-icon-btn--danger"
                    onClick={() => void toggleBlock()}
                    disabled={busy === 'block' || profile.deleted}
                    aria-label="Block account"
                    title="Block account"
                  >
                    {busy === 'block' ? <Loader2 size={17} className="cm-spin" aria-hidden="true" /> : <Ban size={17} aria-hidden="true" />}
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="cm-profile-meta">
            <h2>{profile.name}</h2>
            {profile.username && <p className="cm-profile-handle">@{profile.username}</p>}
            {profile.bio && <p className="cm-profile-bio">{profile.bio}</p>}
            <p className="cm-profile-joined">
              <CalendarDays size={14} aria-hidden="true" /> Joined {new Date(profile.joinedAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
            </p>
            <p className="cm-profile-counts">
              <a href={`#/community/u/${profile.id}`}><strong>{count(profile.following)}</strong> Connections</a>
              <a href={`#/community/u/${profile.id}`}><strong>{count(profile.followers)}</strong> Network</a>
            </p>
            {profile.balance ? (
              <div className="cm-balance-card" aria-label="Balance">
                <div className="cm-balance-item">
                  <span>{profile.isSelf ? 'Your Mallpoints' : 'Mallpoints'}</span>
                  <strong>{profile.balance.mlpts.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>
                  <small>MLPTS</small>
                </div>
                <div className="cm-balance-item">
                  <span>{profile.isSelf ? 'Your stake' : 'Stake'}</span>
                  <strong>{profile.balance.mlcns === null ? '—' : profile.balance.mlcns.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>
                  <small>MLCNS</small>
                </div>
              </div>
            ) : profile.sharesBalance && !profile.isSelf ? (
              <p className="cm-balance-hint">
                <Coins size={13} aria-hidden="true" /> Balance is shared with connections only.
              </p>
            ) : null}
          </div>

          {profile.isBlocked ? (
            <div className="cm-blocked-note">
              <ShieldOff size={28} aria-hidden="true" />
              <h3>You blocked {profile.name}</h3>
              <p>Their posts are hidden from your timelines and messaging between you is disabled.</p>
              <button type="button" className="cm-pill cm-pill--ghost" onClick={() => void toggleBlock()} disabled={busy === 'block'}>
                Unblock
              </button>
            </div>
          ) : profile.blockedByThem ? (
            <div className="cm-blocked-note">
              <ShieldOff size={28} aria-hidden="true" />
              <h3>This account has blocked you</h3>
              <p>You cannot see their posts or start a conversation with them.</p>
            </div>
          ) : (
            <>
              <div className="cm-tabs" role="tablist" aria-label="Profile tabs">
                {tabs.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    role="tab"
                    aria-selected={tab === entry.id}
                    className={'cm-tab' + (tab === entry.id ? ' active' : '')}
                    onClick={() => setTab(entry.id)}
                  >
                    {entry.label}
                  </button>
                ))}
              </div>

              {tabLoading ? (
                <StreamLoading />
              ) : posts.length === 0 ? (
                <EmptyStream
                  icon={tab === 'media' ? '🖼' : tab === 'likes' ? '❤️' : '💬'}
                  title={tab === 'media' ? 'No media yet' : tab === 'likes' ? 'No likes yet' : 'No posts yet'}
                  message={profile.isSelf ? 'When you post, it shows up here.' : 'When they post, it shows up here.'}
                />
              ) : posts.map((post) => (
                <PostCard
                  key={post.id}
                  post={post}
                  navigate={navigate}
                  onChange={(next) => setPosts((current) => current.map((row) => (row.id === next.id ? next : row)))}
                  onRemoved={(id) => setPosts((current) => current.filter((row) => row.id !== id))}
                  onBlocked={() => {
                    setProfile((current) => (current
                      ? { ...current, isBlocked: true, isFollowing: false, connection: false, balance: null }
                      : current));
                    setPosts([]);
                  }}
                />
              ))}
            </>
          )}
        </>
      )}

      {editBio && (
        <Modal title="Edit your profile" onClose={() => setEditBio(false)}>
          <div className="cm-bio-editor">
            <button
              type="button"
              className="cm-pill cm-pill--ghost cm-pill--sm cm-import-account"
              onClick={() => void importAccount()}
              disabled={importing}
            >
              {importing ? <Loader2 size={14} className="cm-spin" aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}
              Import from my account
            </button>
            <label htmlFor="cm-name">Display name</label>
            <input
              id="cm-name"
              value={nameDraft}
              maxLength={50}
              onChange={(e) => setNameDraft(e.target.value.slice(0, 50))}
              placeholder="Your name"
            />
            <label htmlFor="cm-username">Username</label>
            <input
              id="cm-username"
              value={usernameDraft}
              maxLength={32}
              onChange={(e) => setUsernameDraft(e.target.value.replace(/[^a-zA-Z0-9_]/g, '').toLowerCase().slice(0, 32))}
              placeholder="letters, numbers, underscores"
            />
            <label htmlFor="cm-bio">Bio</label>
            <textarea
              id="cm-bio"
              value={bioDraft}
              maxLength={160}
              rows={4}
              onChange={(e) => setBioDraft(e.target.value.slice(0, 160))}
              placeholder="Tell people a little about yourself"
            />
            <div className="cm-bio-foot">
              <span>{160 - bioDraft.length}</span>
              <div>
                <button type="button" className="cm-pill cm-pill--ghost" onClick={() => setEditBio(false)}>Cancel</button>
                <button type="button" className="cm-pill cm-pill--primary" onClick={() => void saveProfile()} disabled={savingBio}>
                  {savingBio ? <Loader2 size={14} className="cm-spin" aria-hidden="true" /> : null}
                  Save
                </button>
              </div>
            </div>
          </div>
        </Modal>
      )}

      {sharingOpen && (
        <Modal title="Balance sharing" onClose={() => setSharingOpen(false)}>
          <div className="cm-sharing">
            <label className="cm-sharing-master">
              <span>
                <strong>Show my balance to connections</strong>
                <small>Mallpoints and MLCNS appear on your profile only to people you are connected with.</small>
              </span>
              <span className="switch">
                <input
                  type="checkbox"
                  checked={sharingEnabled}
                  onChange={(e) => setSharingEnabled(e.target.checked)}
                  aria-label="Show my balance to connections"
                />
                <span className="track" aria-hidden="true" />
                <span className="knob" aria-hidden="true" />
              </span>
            </label>

            {sharingLoading ? (
              <div className="cm-loading"><Loader2 size={16} className="cm-spin" aria-hidden="true" /> Loading connections…</div>
            ) : !sharing || sharing.connections.length === 0 ? (
              <p className="cm-sharing-empty">You have no connections yet. Once you connect with people, you can choose who sees your balance here.</p>
            ) : (
              <>
                <p className="cm-sharing-note">Everything is shared once the switch is on. Untick anyone who should not see it.</p>
                <ul className="cm-sharing-list">
                  {sharing.connections.map((entry) => (
                    <li key={entry.id}>
                      <Avatar name={entry.name} avatarUrl={entry.avatarUrl} id={entry.id} size={32} />
                      <span className="cm-sharing-id">
                        <strong>{entry.name}</strong>
                        {entry.username && <small>@{entry.username}</small>}
                      </span>
                      <label className="cm-sharing-check">
                        <input
                          type="checkbox"
                          checked={!hiddenSet.has(entry.id)}
                          onChange={(e) => toggleSharingConnection(entry.id, e.target.checked)}
                          aria-label={`Share my balance with ${entry.name}`}
                        />
                        <span>Show</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )}

            <div className="cm-bio-foot">
              <span />
              <div>
                <button type="button" className="cm-pill cm-pill--ghost" onClick={() => setSharingOpen(false)}>Cancel</button>
                <button type="button" className="cm-pill cm-pill--primary" onClick={() => void saveSharing()} disabled={savingSharing || sharingLoading}>
                  {savingSharing ? <Loader2 size={14} className="cm-spin" aria-hidden="true" /> : null}
                  Save
                </button>
              </div>
            </div>
          </div>
        </Modal>
      )}
    </CommunityLayout>
  );
}
