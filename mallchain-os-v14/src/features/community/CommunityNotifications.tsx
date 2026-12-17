/**
 * #/community/notifications — the activity tab: likes, replies, reposts,
 * quotes, follows and mentions aimed at the viewer.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Heart, MessageCircle, Repeat2, Quote, UserPlus, AtSign, Check, Loader2,
} from 'lucide-react';
import { toast } from '../../components/ui';
import {
  communityApi, type CommunityActivityEvent,
} from '../../services/communityApi';
import {
  Avatar, CommunityHeader, CommunityLayout, EmptyStream, StreamLoading, timeAgo,
} from './CommunityCommon';

const EVENT_COPY: Record<CommunityActivityEvent['type'], string> = {
  like: 'liked your post',
  reply: 'replied to your post',
  repost: 'reposted your post',
  quote: 'quoted your post',
  follow: 'connected with you',
  mention: 'mentioned you',
};

function EventIcon({ type }: { type: CommunityActivityEvent['type'] }) {
  const size = 18;
  switch (type) {
    case 'like': return <Heart size={size} fill="currentColor" aria-hidden="true" />;
    case 'reply': return <MessageCircle size={size} aria-hidden="true" />;
    case 'repost': return <Repeat2 size={size} aria-hidden="true" />;
    case 'quote': return <Quote size={size} aria-hidden="true" />;
    case 'follow': return <UserPlus size={size} aria-hidden="true" />;
    default: return <AtSign size={size} aria-hidden="true" />;
  }
}

export default function CommunityNotifications({ navigate }: { navigate: (p: string) => void }) {
  const [events, setEvents] = useState<CommunityActivityEvent[]>([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [marking, setMarking] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await communityApi.activity();
    setLoading(false);
    if (!result.ok) {
      setError(result.error || 'Could not load your activity');
      return;
    }
    setEvents(result.data?.events || []);
    setUnread(result.data?.unread || 0);
    // Opening the tab is reading it: clear the unread badge, keep the rows'
    // own read flags as fetched so the "new" dots still show this visit.
    if ((result.data?.unread || 0) > 0) void communityApi.markActivityRead();
  }, []);

  useEffect(() => { void load(); }, [load]);

  const markAll = async () => {
    setMarking(true);
    const result = await communityApi.markActivityRead();
    setMarking(false);
    if (!result.ok) {
      toast(result.error || 'Could not mark activity read', false);
      return;
    }
    setUnread(0);
    setEvents((current) => current.map((event) => ({ ...event, read: true })));
    toast('All activity marked read');
  };

  return (
    <CommunityLayout rail navigate={navigate}>
      <CommunityHeader
        title="Activity"
        subtitle={unread > 0 ? `${unread} new` : 'Everything aimed at you'}
        onBack={() => navigate('/community')}
      >
        <button type="button" className="cm-pill cm-pill--ghost" onClick={() => void markAll()} disabled={marking || unread === 0}>
          {marking ? <Loader2 size={14} className="cm-spin" aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
          Mark all read
        </button>
      </CommunityHeader>

      {loading ? (
        <StreamLoading />
      ) : error ? (
        <div className="cm-error">
          <p>{error}</p>
          <button type="button" className="cm-pill" onClick={() => void load()}>Try again</button>
        </div>
      ) : events.length === 0 ? (
        <EmptyStream
          icon="🔔"
          title="No activity yet"
          message="Likes, replies and connects on your posts will appear here."
        />
      ) : events.map((event) => {
        const target = event.postId ? `/community/post/${event.postId}` : `/community/u/${event.actor.id}`;
        return (
          <a
            key={event.id}
            className={'cm-event' + (event.read ? '' : ' cm-event--unread')}
            href={`#${target}`}
            onClick={(e) => { e.preventDefault(); navigate(target); }}
          >
            <span className={`cm-event-icon cm-event-icon--${event.type}`} aria-hidden="true">
              <EventIcon type={event.type} />
            </span>
            <div className="cm-event-body">
              <div className="cm-event-head">
                <Avatar name={event.actor.name} avatarUrl={event.actor.avatarUrl} id={event.actor.id} size={32} />
                <p>
                  <strong>{event.actor.name}</strong>
                  {event.actor.username && event.actor.username !== event.actor.name && <span> @{event.actor.username}</span>}
                  {' '}{EVENT_COPY[event.type]}
                </p>
                <time dateTime={event.ts}>{timeAgo(event.ts)}</time>
              </div>
              {event.excerpt && <p className="cm-event-excerpt">{event.excerpt}</p>}
            </div>
            {!event.read && <span className="cm-event-dot" aria-label="Unread" />}
          </a>
        );
      })}
    </CommunityLayout>
  );
}
