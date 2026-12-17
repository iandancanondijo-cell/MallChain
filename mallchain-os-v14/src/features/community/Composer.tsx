/**
 * The composer: text, up to four images, and a poll — reply and quote modes
 * are the same component with a parentId or an attached original.
 */
import { useRef, useState } from 'react';
import {
  ImagePlus, BarChart2, Smile, X, Loader2, Send,
} from 'lucide-react';
import { toast } from '../../components/ui';
import { resolveAssetUrl } from '../../services/assets';
import {
  communityApi, COMMUNITY_MAX_TEXT, COMMUNITY_MAX_MEDIA,
  COMMUNITY_MAX_POLL_OPTIONS, COMMUNITY_POLL_OPTION_CHARS,
  type CommunityPost,
} from '../../services/communityApi';
import { Avatar, RichText } from './CommunityCommon';

const EMOJI = ['😀', '😂', '🔥', '🚀', '💜', '👏', '🤝', '📈', '🌍', '⛓️', '💰', '✨'];

export default function Composer({
  name, avatarUrl, avatarId,
  parentId, quoteOf, placeholder, compact, autoFocus,
  onPosted, onCancel, submitLabel,
}: {
  name: string;
  avatarUrl?: string | null;
  avatarId: string;
  parentId?: string;
  quoteOf?: CommunityPost;
  placeholder?: string;
  compact?: boolean;
  autoFocus?: boolean;
  onPosted?: (post: CommunityPost) => void;
  onCancel?: () => void;
  submitLabel?: string;
}) {
  const [text, setText] = useState('');
  const [media, setMedia] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [pollOpen, setPollOpen] = useState(false);
  const [pollOptions, setPollOptions] = useState<string[]>(['', '']);
  const [pollHours, setPollHours] = useState(24);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const remaining = COMMUNITY_MAX_TEXT - text.length;
  const overLimit = remaining < 0;
  const hasPoll = pollOpen && pollOptions.some((option) => option.trim());
  const canSubmit = !busy && !uploading && !overLimit && Boolean(text.trim() || media.length || hasPoll || quoteOf);

  const grow = () => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  };

  const addFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const room = COMMUNITY_MAX_MEDIA - media.length;
    if (room <= 0) {
      toast(`Up to ${COMMUNITY_MAX_MEDIA} images per post`, false);
      return;
    }
    setUploading(true);
    const chosen = Array.from(files).slice(0, room);
    for (const file of chosen) {
      const uploaded = await communityApi.uploadImage(file);
      if (!uploaded.ok) {
        toast(uploaded.error, false);
        continue;
      }
      setMedia((current) => (current.length < COMMUNITY_MAX_MEDIA ? [...current, uploaded.url] : current));
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
  };

  const submit = async () => {
    if (!canSubmit) return;
    const trimmed = text.trim();
    if (!trimmed && !media.length && !hasPoll && !quoteOf) return;
    setBusy(true);
    const options = pollOptions.map((option) => option.trim()).filter(Boolean);
    const result = await communityApi.create({
      text: trimmed,
      ...(media.length ? { media } : {}),
      ...(parentId ? { parentId } : {}),
      ...(quoteOf ? { repostOf: quoteOf.id } : {}),
      ...(hasPoll ? { poll: { options, endsAtHours: pollHours } } : {}),
    });
    setBusy(false);
    if (!result.ok) {
      toast(result.error || 'Could not publish', false);
      return;
    }
    const post = result.data?.post;
    setText('');
    setMedia([]);
    setPollOpen(false);
    setPollOptions(['', '']);
    setEmojiOpen(false);
    if (areaRef.current) areaRef.current.style.height = 'auto';
    if (post) onPosted?.(post);
    if (result.data?.review) {
      toast('Sent to the community for review');
    } else {
      toast(quoteOf ? 'Quote posted' : parentId ? 'Reply posted' : 'Posted');
    }
  };

  return (
    <div className={`cm-composer${compact ? ' cm-composer--compact' : ''}`}>
      <Avatar name={name} avatarUrl={avatarUrl} id={avatarId} size={compact ? 36 : 44} />
      <div className="cm-composer-body">
        <textarea
          ref={areaRef}
          className="cm-composer-input"
          value={text}
          onChange={(e) => { setText(e.target.value); grow(); }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void submit();
            }
          }}
          placeholder={placeholder || (parentId ? 'Post your reply' : 'What is happening?!')}
          maxLength={COMMUNITY_MAX_TEXT + 200}
          rows={compact ? 2 : 3}
          autoFocus={autoFocus}
          aria-label={parentId ? 'Write a reply' : 'Write a post'}
        />

        {quoteOf && (
          <div className="cm-quoted" aria-label="Quoted post">
            <div className="cm-quoted-head">
              <Avatar name={quoteOf.author} avatarUrl={quoteOf.avatarUrl} id={quoteOf.authorId} size={20} />
              <strong>{quoteOf.author}</strong>
              {quoteOf.username && quoteOf.username !== quoteOf.author && <span>@{quoteOf.username}</span>}
            </div>
            <p><RichText text={quoteOf.text} /></p>
            {quoteOf.media[0] && resolveAssetUrl(quoteOf.media[0]) && (
              <img src={resolveAssetUrl(quoteOf.media[0])!.url} alt="" loading="lazy" />
            )}
          </div>
        )}

        {pollOpen && (
          <div className="cm-poll-editor">
            {pollOptions.map((option, index) => (
              <div key={index} className="cm-poll-editor-row">
                <input
                  value={option}
                  onChange={(e) => setPollOptions((rows) => rows.map((row, i) => (i === index ? e.target.value : row)))}
                  maxLength={COMMUNITY_POLL_OPTION_CHARS}
                  placeholder={`Choice ${index + 1}`}
                  aria-label={`Poll choice ${index + 1}`}
                />
                {pollOptions.length > 2 && (
                  <button
                    type="button"
                    className="cm-icon-btn"
                    aria-label={`Remove choice ${index + 1}`}
                    onClick={() => setPollOptions((rows) => rows.filter((_, i) => i !== index))}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
            <div className="cm-poll-editor-foot">
              {pollOptions.length < COMMUNITY_MAX_POLL_OPTIONS && (
                <button
                  type="button"
                  className="cm-pill cm-pill--ghost cm-pill--sm"
                  onClick={() => setPollOptions((rows) => [...rows, ''])}
                >
                  Add choice
                </button>
              )}
              <label className="cm-poll-duration">
                Closes
                <select value={pollHours} onChange={(e) => setPollHours(Number(e.target.value))}>
                  <option value={1}>in 1 hour</option>
                  <option value={6}>in 6 hours</option>
                  <option value={24}>in 1 day</option>
                  <option value={72}>in 3 days</option>
                  <option value={168}>in 7 days</option>
                </select>
              </label>
            </div>
          </div>
        )}

        {media.length > 0 && (
          <div className={`cm-media cm-media--n${media.length}`}>
            {media.map((url) => {
              const asset = resolveAssetUrl(url);
              return asset ? (
                <figure key={url} className="cm-media-item">
                  <img src={asset.url} alt="" loading="lazy" />
                  <button
                    type="button"
                    className="cm-media-remove"
                    aria-label="Remove image"
                    onClick={() => setMedia((rows) => rows.filter((row) => row !== url))}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </figure>
              ) : null;
            })}
          </div>
        )}

        {emojiOpen && (
          <div className="cm-emoji" role="listbox" aria-label="Emoji">
            {EMOJI.map((emoji) => (
              <button
                key={emoji}
                type="button"
                role="option"
                aria-selected={false}
                onClick={() => { setText((current) => current + emoji); setEmojiOpen(false); grow(); }}
              >
                {emoji}
              </button>
            ))}
          </div>
        )}

        <div className="cm-composer-actions">
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(e) => void addFiles(e.target.files)}
          />
          <button
            type="button"
            className="cm-icon-btn cm-icon-btn--accent"
            onClick={() => fileRef.current?.click()}
            disabled={uploading || media.length >= COMMUNITY_MAX_MEDIA}
            aria-label="Add images"
            title="Add images"
          >
            {uploading ? <Loader2 size={18} className="cm-spin" aria-hidden="true" /> : <ImagePlus size={18} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className={'cm-icon-btn' + (pollOpen ? ' cm-icon-btn--accent' : '')}
            onClick={() => setPollOpen((open) => !open)}
            aria-pressed={pollOpen}
            aria-label="Add a poll"
            title="Add a poll"
          >
            <BarChart2 size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="cm-icon-btn"
            onClick={() => setEmojiOpen((open) => !open)}
            aria-expanded={emojiOpen}
            aria-label="Add emoji"
            title="Add emoji"
          >
            <Smile size={18} aria-hidden="true" />
          </button>

          {remaining <= 120 && (
            <span className={'cm-counter' + (overLimit ? ' over' : '')} aria-live="polite">
              {remaining}
            </span>
          )}
          {onCancel && (
            <button type="button" className="cm-pill cm-pill--ghost" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button
            type="button"
            className="cm-pill cm-pill--primary"
            onClick={() => void submit()}
            disabled={!canSubmit}
          >
            {busy ? <Loader2 size={15} className="cm-spin" aria-hidden="true" /> : <Send size={15} aria-hidden="true" />}
            {submitLabel || (parentId ? 'Reply' : 'Post')}
          </button>
        </div>
      </div>
    </div>
  );
}
