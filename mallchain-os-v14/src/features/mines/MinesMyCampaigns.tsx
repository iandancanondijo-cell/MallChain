import { useCallback, useEffect, useState } from 'react';
import { useStoreVersion, fmtNum, StatusChip, toast } from '../../components/ui';
import { minesApi, type MinesCampaign, type MinesProfile, type RewardRatesTable } from '../../services/minesApi';
import { blockedLinkTitle, pointsAtSpecificContent, resolveContentLink, specificContentWarning } from '../../services/proofLink';
import { PlatformIcon, PlatformBadge, PLATFORM_BRAND, PLATFORM_ORDER } from './platformIcons';

/**
 * My Campaigns — bring a content link + description, pick a platform/
 * activity, set a Mallpoints budget, and the reward per completion is
 * computed server-side as Base Reward x Campaign Multiplier (see
 * backend/src/services/rewardEngineService.js). Budget is escrowed from the
 * creator's own Mallpoints balance at creation time (backend/src/routes/
 * mines.js: POST /campaigns/create), and participants only get paid once a
 * reviewer-vote approves their submission — see MinesDiscover.tsx.
 *
 * Creation is a 2-step flow: pick a platform first (real brand marks, one
 * tap), then fill in the campaign's details against that platform's real
 * activity rates — rather than one long form with every field, including
 * platform, in a single flat list.
 */
export default function MinesMyCampaigns() {
  useStoreVersion();

  const [profile, setProfile] = useState<MinesProfile | null>(null);
  const [campaigns, setCampaigns] = useState<MinesCampaign[] | null>(null);
  const [rates, setRates] = useState<RewardRatesTable | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [profileResult, ratesResult] = await Promise.all([minesApi.getProfile(), minesApi.getRewardRates()]);
    if (!profileResult.ok || !profileResult.data) {
      setError(profileResult.error || 'Failed to load your profile');
      setLoading(false);
      return;
    }
    setProfile(profileResult.data);
    if (ratesResult.ok && ratesResult.data) setRates(ratesResult.data);
    const campaignsResult = await minesApi.myCampaigns(profileResult.data.id);
    if (campaignsResult.ok && campaignsResult.data) {
      setCampaigns(campaignsResult.data);
    } else {
      setError(campaignsResult.error || 'Failed to load your campaigns');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">My Campaigns</h1>
        <span className="sub">Bring a content link, set your budget, and let the network circulate it</span>
      </div>

      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>⚠ {error}</div>
        </div>
      )}

      {rates && profile && (
        <CreateCampaignWizard
          rates={rates}
          balance={profile.mlpts_balance}
          purchasedBalance={profile.mlpts_purchased_balance ?? 0}
          onCreated={load}
        />
      )}

      {!loading && campaigns?.length === 0 && (
        <div className="empty-state">
          <div className="es-ico">📣</div>
          <div className="es-t">You haven't created any campaigns yet</div>
          <div className="es-m">Use the form above to launch your first one.</div>
        </div>
      )}

      {/* A grid, not a stack: campaigns are compared side by side — rate,
          budget left, completions — and one column per row makes that
          comparison a scroll instead of a glance. */}
      <div className="c-grid">
        {(campaigns || []).map((c) => {
          const link = resolveContentLink(c.content_link);
          return (
            <div key={c._id} className="card card-glow bg-gradient-card camp-card">
              <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                {c.platform && <PlatformIcon platform={c.platform} />}
                <div className="grow"><b>{c.title}</b> <StatusChip status={c.status} /></div>
              </div>
              <div className="camp-card-stats">
                <span className="chip">{fmtNum(c.rate_per_task)} MLPTS/task</span>
                <span className="chip">budget {fmtNum(c.budget_remaining)}</span>
                <span className="chip">{c.completions_count} done</span>
              </div>
              {c.description && <div className="tiny mt" style={{ color: 'var(--txt-2)' }}>{c.description}</div>}
              {c.directive && <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>Directive: {c.directive}</div>}
              {link.kind === 'external' ? (
                <div className="tiny mt">
                  <a className="mc-link-open" href={link.href} target="_blank" rel="noopener noreferrer nofollow">🔗 Published task link · {link.label} <span aria-hidden>↗</span></a>
                </div>
              ) : c.content_link ? (
                <div className="tiny mt mc-link-row--blocked" title={blockedLinkTitle(link)}>🔗 {link.display} — participants cannot open it</div>
              ) : (
                <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>No task link was published with this campaign.</div>
              )}
              <div className="tiny mt">
                {c.completions_count} completions so far
                {c.performance?.expected_completions != null && ` of the ${c.performance.expected_completions} your budget funded`}
                {c.performance?.spent_mlpts != null && ` · ${fmtNum(c.performance.spent_mlpts)} MLPTS paid out`}
              </div>
              {c.fundable === false && c.status === 'active' && (
                <div className="tiny mt" style={{ color: 'var(--amber)' }}>
                  ⚠ Out of budget — the remaining {fmtNum(c.budget_remaining)} MLPTS cannot cover one {fmtNum(c.rate_per_task)} MLPTS reward,
                  so this campaign is no longer offered to participants.
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CreateCampaignWizard({
  rates,
  balance,
  purchasedBalance,
  onCreated,
}: {
  rates: RewardRatesTable;
  balance: number;
  purchasedBalance: number;
  onCreated: () => void;
}) {
  const platformKeys = PLATFORM_ORDER.filter((k: string) => rates.platforms[k] && PLATFORM_BRAND[k]);
  const [platform, setPlatform] = useState<string | null>(null);

  // Step 1: platform picker.
  if (!platform) {
    return (
      <div className="card card-glow bg-gradient-card mb">
        <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: 0.3, color: 'var(--txt-3)', textTransform: 'uppercase', marginBottom: 12 }}>Step 1 · Choose a platform</div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))',
            gap: 12,
          }}
        >
          {platformKeys.map((k: string) => (
            <button
              key={k}
              type="button"
              onClick={() => setPlatform(k)}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 8,
                padding: '14px 8px',
                background: 'var(--bg-2)',
                border: '1px solid var(--border)',
                borderRadius: 12,
                cursor: 'pointer',
                color: 'var(--txt)',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.borderColor = 'var(--gold)')}
              onMouseLeave={(e) => (e.currentTarget.style.borderColor = 'var(--border)')}
            >
              <PlatformBadge platform={k} size={44} />
              <span style={{ fontSize: 12, fontWeight: 600, textAlign: 'center' }}>{rates.platforms[k].label}</span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <CampaignDetailsStep
      platform={platform}
      rates={rates}
      balance={balance}
      purchasedBalance={purchasedBalance}
      onBack={() => setPlatform(null)}
      onCreated={() => {
        setPlatform(null);
        onCreated();
      }}
    />
  );
}

function CampaignDetailsStep({
  platform,
  rates,
  balance,
  purchasedBalance,
  onBack,
  onCreated,
}: {
  platform: string;
  rates: RewardRatesTable;
  balance: number;
  purchasedBalance: number;
  onBack: () => void;
  onCreated: () => void;
}) {
  const activities = Object.keys(rates.platforms[platform]?.activities || {});
  const [activity, setActivity] = useState(activities[0] || '');
  const [contentLink, setContentLink] = useState('');
  const [description, setDescription] = useState('');
  const [directive, setDirective] = useState('');
  const [multiplier, setMultiplier] = useState(1);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [budget, setBudget] = useState('50');
  const [busy, setBusy] = useState(false);

  const brand = PLATFORM_BRAND[platform];
  const activityDef = activity ? rates.platforms[platform]?.activities[activity] : null;
  const baseRate = activityDef ? (activityDef.rate ?? ((activityDef.min! + activityDef.max!) / 2)) : 0;
  const clampedMultiplier = Math.min(rates.maxMultiplier, Math.max(rates.minMultiplier, multiplier || 1));
  const previewRate = Math.round(baseRate * clampedMultiplier * 10000) / 10000;
  const budgetNum = parseFloat(budget) || 0;
  const maxCompletions = previewRate > 0 ? Math.floor(budgetNum / previewRate) : 0;

  const submit = async () => {
    if (!activity) {
      toast('Choose an activity', false);
      return;
    }
    if (!contentLink.trim()) {
      toast('Add a content link', false);
      return;
    }
    
    // The scheme is checked here with the same allowlist the backend enforces
    // on POST /campaigns (see utils/linkPolicy.js) — `new URL()` alone also
    // accepts javascript:, data: and file:, and this address becomes the href
    // every participant's task panel opens.
    if (resolveContentLink(contentLink).kind !== 'external') {
      toast('Content link must be a full http(s) address, e.g. https://x.com/…', false);
      return;
    }
    // POST /campaigns/create also refuses an app home: the link is handed out
    // once per participant as the whole task, so it has to name one piece of
    // content. Catching it here saves the creator a failed publish.
    if (!pointsAtSpecificContent(contentLink)) {
      toast(specificContentWarning(contentLink) || 'Link the specific post, video or profile to open.', false);
      return;
    }

    // Validate directive (if provided) is specific and not vague
    if (directive.trim()) {
      if (directive.length < 20) {
        toast('Task directive must be at least 20 characters - be specific', false);
        return;
      }
      if (directive.length > 500) {
        toast('Task directive must be under 500 characters', false);
        return;
      }
      const vaguePhrases = ['engage', 'do something', 'interact', 'participate', 'like'];
      const hasVaguePhrases = vaguePhrases.some(phrase => directive.toLowerCase().includes(phrase) && directive.toLowerCase().indexOf(phrase) === 0);
      if (hasVaguePhrases) {
        toast(`Task directive too vague - be specific (e.g., "Like the video" not just "like content")`, false);
        return;
      }
    }

    if (budgetNum <= 0) {
      toast('Enter a Mallpoints budget', false);
      return;
    }
    if (budgetNum > purchasedBalance) {
      const earned = Math.max(0, balance - purchasedBalance);
      toast(
        earned > 0
          ? `Campaigns can only be funded with purchased Mallpoints (${fmtNum(purchasedBalance)} available). Your ${fmtNum(earned)} earned Mallpoints convert to Mallcoin instead.`
          : `Budget exceeds your purchased Mallpoints (${fmtNum(purchasedBalance)}). Earned Mallpoints cannot fund campaigns.`,
        false,
      );
      return;
    }

    setBusy(true);
    const res = await minesApi.createCampaign({
      platform,
      activity_type: activity,
      content_link: contentLink.trim(),
      description: description.trim() || undefined,
      directive: directive.trim() || undefined,
      multiplier: clampedMultiplier,
      budget_mlpts: budgetNum,
    });
    setBusy(false);

    if (res.ok) {
      toast(`Campaign live — ${previewRate} MLPTS per completion`);
      onCreated();
    } else {
      toast(res.error || 'Failed to create campaign', false);
    }
  };

  return (
    <div className="grid-2 mb">
      <div className="card card-glow bg-gradient-card">
        <div className="row" style={{ alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <PlatformBadge platform={platform} size={36} />
          <div className="grow">
            <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: 0.3, color: 'var(--txt-3)', textTransform: 'uppercase' }}>Step 2 · Campaign details</div>
            <div style={{ fontWeight: 700 }}>{brand?.label}</div>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onBack} disabled={busy}>
            ← Change platform
          </button>
        </div>

        <div className="field">
          <label>What should count as a completion?</label>
          <select className="input" value={activity} onChange={(e) => setActivity(e.target.value)} disabled={busy}>
            {activities.map((a) => (
              <option key={a} value={a}>{a.replace(/_/g, ' ')}</option>
            ))}
          </select>
        </div>

        <div className="field">
          <label>Content link</label>
          <input
            className="input"
            value={contentLink}
            onChange={(e) => setContentLink(e.target.value)}
            placeholder="https://… the exact post, video or profile"
            disabled={busy}
          />
          <div className="hint">
            Participants get this address once each — the moment they open it, an attempt is spent. Publish the exact post, reel or
            video, not the {platform} home page, or there is nothing for reviewers to check their screenshot against.
          </div>
          {specificContentWarning(contentLink) && (
            <div className="hint" style={{ color: 'var(--red-2)' }}>⚠ {specificContentWarning(contentLink)}</div>
          )}
        </div>

        <div className="field">
          <label>Description</label>
          <textarea
            className="input"
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What is this campaign about?"
            disabled={busy}
          />
        </div>

        <div className="field">
          <label>Directive (instructions for participants)</label>
          <textarea
            className="input"
            rows={2}
            value={directive}
            onChange={(e) => setDirective(e.target.value)}
            placeholder="Exactly what should someone do? e.g. Follow the page and comment 'done'"
            disabled={busy}
          />
        </div>

        <div className="field">
          <label>Mallpoints you'd like to spend</label>
          <input className="input" type="number" min="0" value={budget} onChange={(e) => setBudget(e.target.value)} disabled={busy} />
          <div className="hint">
            Purchased balance: <b>{fmtNum(purchasedBalance)} MLPTS</b> · earned {fmtNum(Math.max(0, balance - purchasedBalance))} MLPTS
            (converts to Mallcoin, cannot fund campaigns)
          </div>
          {purchasedBalance <= 0 && (
            <div className="hint" style={{ color: 'var(--amber)' }}>
              You have no purchased Mallpoints yet. Buy Mallpoints to fund a campaign — earned points only convert to Mallcoin.
            </div>
          )}
        </div>

        <button className="btn btn-primary btn-block" onClick={submit} disabled={busy || purchasedBalance <= 0} style={{ marginTop: 8 }}>
          {busy && <span className="spin" />} Launch campaign
        </button>
      </div>

      <div>
        <div className="card card-glow bg-gradient-card mb">
          <div className="sec-title"><h2>Outcome</h2></div>
          <div style={{ fontSize: 22, fontWeight: 800 }}>
            <span className="gold">{fmtNum(previewRate)}</span> <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--txt-3)' }}>MLPTS / completion</span>
          </div>
          <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>
            Funds ~<b style={{ color: 'var(--txt)' }}>{maxCompletions}</b> completion{maxCompletions === 1 ? '' : 's'} from a {fmtNum(budgetNum)} MLPTS budget
          </div>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ marginTop: 12, padding: '2px 0' }}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? '− Hide' : '+ Adjust'} reward boost
          </button>
          {showAdvanced && (
            <div style={{ marginTop: 8 }}>
              <input
                className="input"
                type="number"
                min={rates.minMultiplier}
                max={rates.maxMultiplier}
                step="0.1"
                value={multiplier}
                onChange={(e) => setMultiplier(parseFloat(e.target.value))}
                disabled={busy}
              />
              <div className="hint">
                Boost multiplier ({rates.minMultiplier}x – {rates.maxMultiplier}x) · base rate {fmtNum(baseRate)} MLPTS × {clampedMultiplier}x
              </div>
            </div>
          )}
        </div>

        <div className="card card-glow bg-gradient-card">
          <div className="sec-title"><h2>What participants will see</h2></div>
          <div className="row" style={{ alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <PlatformBadge platform={platform} size={28} />
            <b>{brand?.label}</b>
            <span className="chip gold" style={{ marginLeft: 'auto' }}>{fmtNum(previewRate)} MLPTS</span>
          </div>
          <div className="tiny" style={{ color: 'var(--txt-2)' }}>{description.trim() || 'Your campaign description will appear here.'}</div>
          {directive.trim() && <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>Directive: {directive.trim()}</div>}
          {contentLink.trim() && (
            <div className="tiny mt" style={{ color: 'var(--cyan)', wordBreak: 'break-all' }}>{contentLink.trim()}</div>
          )}
          {contentLink.trim() && resolveContentLink(contentLink).kind !== 'external' && (
            <div className="tiny mt" style={{ color: 'var(--red-2)' }}>⚠ Participants need a full http(s) address before this can launch.</div>
          )}
          {resolveContentLink(contentLink).kind === 'external' && !specificContentWarning(contentLink) && (
            <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>
              This opens once per participant. They then upload a screenshot, and {fmtNum(previewRate)} MLPTS move only if reviewers approve it.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
