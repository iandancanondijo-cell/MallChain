/**
 * Sidebar — fixed 252px, never moves (desktop). Collapsible colour-coded groups
 * mirroring the v14 OS navigation: Home, Wallet, Marketplace, Staking (which
 * carries governance alongside the stake, since voting power comes from the
 * same stake), Mines, Creator Space, Validators, Explorer, Ecosystem. Admin
 * access isn't listed here — admin credentials are routed straight to the
 * dedicated admin shell (#/admin) on login instead.
 *
 * Below 768px this becomes an off-canvas drawer (see styles/global.css's
 * .sidebar.open transform) instead of the old permanent icon-only rail,
 * which had no way to open/close or to reach an item's label at all —
 * `mobileOpen`/`onClose` are driven from App.tsx, which also owns the
 * hamburger toggle (TopBar) and the backdrop.
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { handleTopOverlayEscape, registerOverlay } from '../services/overlayStack';
import type { LucideIcon } from 'lucide-react';
import {
  Home, Bell, Wallet, Send, Download, Repeat, History, List,
  ShoppingBag, Layers, Scale, Vote, SlidersHorizontal, Compass, Megaphone,
  CheckCircle, DollarSign, Trophy, BarChart3, ShieldCheck, Lock, Shield,
  ClipboardEdit, User, Search, Link as LinkIcon, FileCode,
  Code, Briefcase, Settings as SettingsIcon, PieChart, GraduationCap, Sparkles, Server, X,
  ChevronDown, MessageCircle, Mail, Bookmark, Globe, PiggyBank,
} from 'lucide-react';
import { store, type AppState } from '../store/store';
import { useStoreVersion } from './ui';
import { ThemeToggle } from './ThemeToggle';
import { t } from '../services/i18n';

export interface NavEntry {
  label: string;
  path: string;
  icon: LucideIcon;
  badge?: (s: AppState) => number;
  /** Restricts visibility to these roles — absent means visible to every authenticated user. */
  roles?: ('admin' | 'superadmin')[];
  /** Overrides the group's colour family — used where one group spans two sections. */
  tone?: string;
}

/** `tone` names a colour family declared in global.css (.side-group[data-tone=…])
 *  so each section of the OS reads as its own colour instead of a wall of grey. */
interface NavGroup {
  title: string;
  tone: string;
  items: NavEntry[];
}

const GROUPS: NavGroup[] = [
  {
    title: 'Home',
    tone: 'home',
    items: [
      { label: 'Dashboard', path: '/', icon: Home },
      { label: 'Notifications', path: '/notifications', icon: Bell },
    ],
  },
  {
    title: 'Community',
    tone: 'community',
    items: [
      { label: 'Home', path: '/community', icon: MessageCircle },
      { label: 'Explore', path: '/community/explore', icon: Search },
      { label: 'Activity', path: '/community/notifications', icon: Bell },
      { label: 'Messages', path: '/community/messages', icon: Mail },
      { label: 'Bookmarks', path: '/community/bookmarks', icon: Bookmark },
    ],
  },
  {
    title: 'Wallet',
    tone: 'wallet',
    items: [
      { label: 'Overview', path: '/wallet', icon: Wallet },
      { label: 'Send', path: '/wallet/send', icon: Send },
      { label: 'Receive', path: '/wallet/receive', icon: Download },
      { label: 'Swap', path: '/wallet/swap', icon: Repeat },
      { label: 'Mallpoints', path: '/wallet/points', icon: Sparkles },
      { label: 'History', path: '/wallet/history', icon: History },
      { label: 'Performance', path: '/wallet/performance', icon: BarChart3 },
      { label: 'Transactions', path: '/transactions', icon: List },
    ],
  },
  {
    title: 'Marketplace',
    tone: 'marketplace',
    items: [{ label: 'Browse', path: '/marketplace', icon: ShoppingBag }],
  },
  {
    title: 'Staking',
    tone: 'staking',
    items: [
      { label: 'Stake MALL', path: '/staking', icon: Layers },
      { label: 'Proposals', path: '/governance', icon: Scale, tone: 'governance' },
      { label: 'Voting', path: '/governance/voting', icon: Vote, tone: 'governance' },
    ],
  },
  {
    title: 'Mines',
    tone: 'mines',
    items: [
      { label: 'Command Center', path: '/mines', icon: SlidersHorizontal },
      { label: 'Discover', path: '/mines/discover', icon: Compass },
      { label: 'Participation', path: '/mines/participation', icon: CheckCircle },
      { label: 'Earnings', path: '/mines/earnings', icon: DollarSign },
      { label: 'Leaderboard', path: '/mines/leaderboard', icon: Trophy },
      { label: 'Analytics', path: '/mines/analytics', icon: BarChart3 },
      { label: 'History', path: '/mines/history', icon: History },
      { label: 'Proof Reviewer Queue', path: '/mines/validator-queue', icon: ShieldCheck },
      { label: 'Stake to Review', path: '/mines/reviewer/stake', icon: Lock },
    ],
  },
  {
    title: 'Creator Space',
    tone: 'creator',
    items: [
      /* campaigns are managed on the Mines My Campaigns page (2-step wizard + escrowed budgets) — sole sidebar entry lives here in Creator Space */
      { label: 'My Campaigns', path: '/mines/my-campaigns', icon: Megaphone },
      { label: 'Purchase Mallpoints', path: '/mallpoints-purchase', icon: DollarSign },
    ],
  },
  {
    title: 'Validators',
    tone: 'validators',
    items: [
      { label: 'Become a Validator', path: '/validators', icon: Shield },
      { label: 'Run a Node', path: '/run-node', icon: Server },
      { label: 'Apply', path: '/validators/apply', icon: ClipboardEdit },
      { label: 'Leaderboard', path: '/validators/leaderboard', icon: Trophy },
      { label: 'My Application', path: '/validators/profile', icon: User },
    ],
  },
  {
    title: 'Explorer',
    tone: 'explorer',
    items: [
      { label: 'Blocks & Txs', path: '/explorer', icon: Search },
      { label: 'Interchain (IBC)', path: '/explorer/ibc', icon: Globe },
      { label: 'Economy', path: '/economy', icon: PieChart },
    ],
  },
  {
    title: 'Ecosystem',
    tone: 'ecosystem',
    items: [
      { label: 'EDU', path: '/edu', icon: GraduationCap },
      { label: 'Referrals', path: '/referrals', icon: LinkIcon },
      { label: 'Chamas', path: '/chamas', icon: PiggyBank },
      { label: 'Trust Passport', path: '/trust', icon: ShieldCheck },
      { label: 'Smart Contracts', path: '/contracts', icon: FileCode },
      { label: 'Developer Hub', path: '/devhub', icon: Code },
      { label: 'Careers', path: '/careers', icon: Briefcase },
      { label: 'Profile & Settings', path: '/settings', icon: SettingsIcon },
    ],
  },
];

export default function Sidebar({ path, mobileOpen, onClose }: { path: string; mobileOpen?: boolean; onClose?: () => void }) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const asideRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useStoreVersion();
  const st = store.state;
  const isActive = (p: string) => (p === '/' ? path === '/' : path.startsWith(p));

  useEffect(() => {
    if (!mobileOpen || !onClose) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overlay = registerOverlay('drawer', onClose);
    const frame = window.requestAnimationFrame(() => closeRef.current?.focus());

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleTopOverlayEscape(overlay.id);
        return;
      }
      if (event.key !== 'Tab' || !asideRef.current) return;
      const focusable = Array.from(asideRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter((element) => element.getClientRects().length > 0);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const desktop = window.matchMedia('(min-width: 768px)');
    const onDesktop = (event: MediaQueryListEvent) => { if (event.matches) onClose(); };
    document.addEventListener('keydown', onKeyDown);
    desktop.addEventListener('change', onDesktop);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown);
      desktop.removeEventListener('change', onDesktop);
      overlay.remove();
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [mobileOpen, onClose]);

  return (
    <aside
      ref={asideRef}
      id="mobile-navigation-drawer"
      className={'sidebar' + (mobileOpen ? ' open' : '')}
      role={mobileOpen ? 'dialog' : undefined}
      aria-modal={mobileOpen ? true : undefined}
      aria-label="Mallchain navigation"
    >
      <button ref={closeRef} type="button" className="side-close" aria-label="Close navigation menu" onClick={() => onClose?.()}>
        <X size={18} aria-hidden="true" />
      </button>
      <div className="side-brand">
        <a href="#/" className="side-logo" onClick={() => onClose?.()}>
          <span className="hex" aria-hidden="true">
            <img src="/mallchain.svg" alt="Mallchain" width={28} height={28} />
          </span>
          <span className="txt">Mallchain</span>
        </a>
        <ThemeToggle />
      </div>
      {/* The list lives in its own scroller so the brand row stays put and the
          nav rows animate against this one scrollport (see .side-scroll). */}
      <div className="side-scroll">
        <nav aria-label="Main navigation">
        {GROUPS.map((g) => {
          const items = g.items.filter((it) => !it.roles || it.roles.includes(st.user.role as 'admin' | 'superadmin'));
          const isCollapsed = !!collapsed[g.title];
          return (
            <div
              key={g.title}
              data-tone={g.tone}
              className={'side-group' + (isCollapsed ? ' collapsed' : '')}
            >
              <button
                type="button"
                className="side-group-title"
                aria-expanded={!isCollapsed}
                onClick={() => setCollapsed((c) => ({ ...c, [g.title]: !c[g.title] }))}
              >
                {t(g.title)}
                <ChevronDown className="caret" size={13} aria-hidden="true" />
              </button>
              <div className="side-group-body" inert={isCollapsed}>
                <div className="side-items">
                  {items.map((it, i) => {
                    const badge = it.badge?.(st) ?? 0;
                    const Icon = it.icon;
                    const active = isActive(it.path);
                    return (
                      <a
                        key={it.path}
                        href={'#' + it.path}
                        data-tone={it.tone}
                        style={{ '--i': i } as CSSProperties}
                        className={'side-item' + (active ? ' active' : '')}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => onClose?.()}
                      >
                        <span className="ic" aria-hidden="true"><Icon size={16} /></span>
                        <span className="txt">{t(it.label)}</span>
                        {badge > 0 && <span className="badge">{badge}<span className="sr-only"> unread</span></span>}
                      </a>
                    );
                  })}
                </div>
              </div>
            </div>
          );
        })}
        </nav>
      </div>
    </aside>
  );
}
