/**
 * CommandPalette — Ctrl/Cmd+K global palette. Commands cover every route
 * plus actions: New transaction, Create campaign, Contract records,
 * Switch currency.
 */
import { useEffect, useMemo, useState } from 'react';
import { store } from '../store/store';
import { toast } from './ui';
import { COMMON_CURRENCIES } from '../services/locale';

interface Cmd { label: string; icon?: string; hint?: string; run: () => void }

// Lets a control outside this component (TopBar's mobile search trigger —
// the Ctrl/Cmd+K shortcut isn't discoverable/reachable on a touch device
// with no keyboard) open the palette too, without lifting `open` state up
// through App.tsx. Mirrors the toastBus pattern already used in ui.tsx.
const openBus = new Set<() => void>();
export function openCommandPalette() {
  openBus.forEach((fn) => fn());
}

export default function CommandPalette({ navigate, isAdminRoute }: { navigate: (p: string) => void; isAdminRoute?: boolean }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);

  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
        setQ('');
        setSel(0);
      }
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', fn);

    const openNow = () => { setOpen(true); setQ(''); setSel(0); };
    openBus.add(openNow);

    return () => {
      window.removeEventListener('keydown', fn);
      openBus.delete(openNow);
    };
  }, []);

  const cmds = useMemo<Cmd[]>(() => {
    const go = (p: string) => () => { navigate(p); setOpen(false); };

    // In an admin session, the palette should offer the same minimal set of
    // options as the rest of the admin shell — no user-facing routes/actions.
    if (isAdminRoute) {
      return [{ label: 'Exit admin — back to app', icon: '←', run: go('/') }];
    }

    return [
      { label: 'Go to Dashboard', icon: '⌂', run: go('/') },
      { label: 'Go to Wallet', icon: '◈', run: go('/wallet') },
      { label: 'Send MALL', icon: '➤', run: go('/wallet/send') },
      { label: 'Receive MALL', icon: '⬇', run: go('/wallet/receive') },
      { label: 'Swap tokens', icon: '⇄', run: go('/wallet/swap') },
      { label: 'Go to Marketplace', icon: '🛍', run: go('/marketplace') },
      { label: 'Go to Staking', icon: '⛁', run: go('/staking') },
      { label: 'Go to Governance', icon: '⚖', run: go('/governance') },
      { label: 'Mines Command Center', icon: '🎛', run: go('/mines') },
      { label: 'Discover Campaigns', icon: '🧭', run: go('/mines/discover') },
      { label: 'My Campaigns', icon: '📣', run: go('/mines/my-campaigns') },
      { label: 'Proof Reviewer Queue', icon: '🛂', run: go('/mines/validator-queue') },
      { label: 'Become a Validator', icon: '🛡', run: go('/validators') },
      // Both boards, because the page now answers two different questions and a
      // reader searching for "leaderboard" has to pick which pool they mean.
      { label: 'Mines Leaderboard', icon: '🏆', run: go('/mines/leaderboard') },
      { label: 'Validators Leaderboard', icon: '🏅', run: go('/validators/leaderboard') },
      { label: 'Community Home', icon: '💬', run: go('/community') },
      { label: 'Explore Community', icon: '🔭', run: go('/community/explore') },
      { label: 'Community Activity', icon: '🔔', run: go('/community/notifications') },
      { label: 'Community Messages', icon: '✉', run: go('/community/messages') },
      { label: 'Community Bookmarks', icon: '🔖', run: go('/community/bookmarks') },
      { label: 'Write a post', icon: '✍', run: go('/community') },
      { label: 'Explorer', icon: '🔎', run: go('/explorer') },
      { label: 'Referrals', icon: '🔗', run: go('/referrals') },
      { label: 'Smart Contracts', icon: '📜', run: go('/contracts') },
      { label: 'Developer Hub', icon: '⚙', run: go('/devhub') },
      ...(store.state.user.role === 'admin' || store.state.user.role === 'superadmin'
        ? [{ label: 'Admin', icon: '🛠', run: go('/admin') }]
        : []),
      { label: 'Profile & Settings', icon: '⚙', run: go('/settings') },
      { label: 'New transaction', icon: '💸', run: go('/wallet/send') },
      { label: 'Create campaign', icon: '➕', run: go('/mines/my-campaigns') },
      { label: 'Contract records', icon: '📜', run: go('/contracts') },
      {
        label: 'Cycle currency', icon: '💱', run: () => {
          const cur = store.state.prefs.currency;
          const idx = COMMON_CURRENCIES.indexOf(cur);
          const next = COMMON_CURRENCIES[(idx + 1) % COMMON_CURRENCIES.length] || COMMON_CURRENCIES[0];
          store.state.prefs.currency = next as never;
          store.commit();
          toast('Currency → ' + next);
          setOpen(false);
        },
      },
    ];
  }, [navigate, isAdminRoute]);

  const filtered = cmds.filter((c) => c.label.toLowerCase().includes(q.toLowerCase()));
  useEffect(() => { setSel(0); }, [q]);

  if (!open) return null;

  return (
    <div className="palette-backdrop" onClick={() => setOpen(false)} role="presentation">
      <div className="palette" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Command palette">
        <input
          autoFocus
          aria-label="Type a command or search"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-listbox"
          aria-activedescendant={filtered[sel] ? `palette-item-${sel}` : undefined}
          placeholder="Type a command or search…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, filtered.length - 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
            if (e.key === 'Enter' && filtered[sel]) { filtered[sel].run(); }
          }}
        />
        <div className="palette-list" role="listbox" id="palette-listbox">
          {filtered.length === 0 && <div style={{ padding: 16, color: 'var(--txt-3)', fontSize: 13 }}>No matching commands.</div>}
          {filtered.map((c, i) => (
            <div
              key={c.label}
              id={`palette-item-${i}`}
              role="option"
              aria-selected={i === sel}
              className={'palette-item' + (i === sel ? ' sel' : '')}
              onClick={c.run}
              onMouseEnter={() => setSel(i)}
            >
              <span aria-hidden="true">{c.icon}</span>
              <span>{c.label}</span>
              {c.hint && <span className="k">{c.hint}</span>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
