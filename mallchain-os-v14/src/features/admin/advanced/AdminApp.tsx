import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BadgeCheck,
  Blocks,
  ChevronRight,
  Coins,
  Landmark,
  LayoutDashboard,
  LockKeyhole,
  LogOut,
  Menu,
  MessagesSquare,
  Pickaxe,
  Settings2,
  ShieldCheck,
  Store,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import { store } from '../../../store/store';
import { useStoreVersion } from '../../../components/ui';
import { handleTopOverlayEscape, registerOverlay } from '../../../services/overlayStack';
import { ThemeToggle } from '../../../components/ThemeToggle';
import CategoryPage from '../categories/CategoryPage';
import ReportsAdmin from '../categories/ReportsAdmin';
import PlatformAdmin from '../categories/PlatformAdmin';
import '../admin.css';

export type AdminCategoryId =
  | 'users'
  | 'blockchain'
  | 'validator'
  | 'kyc'
  | 'mining'
  | 'treasury'
  | 'marketplace'
  | 'mlpts'
  | 'reports'
  | 'platform';

export type AdminView = 'home' | AdminCategoryId;

type AdminGroup = 'Operations' | 'Network & compliance' | 'Administration';

export interface AdminCategory {
  id: AdminCategoryId;
  title: string;
  description: string;
  group: AdminGroup;
  icon: LucideIcon;
  provenance: string;
}

/**
 * The category registry is the single source for navigation, deep links and the
 * control-room directory. Server-side category middleware remains authoritative;
 * this registry only keeps an admin from mounting a window outside their remit.
 */
export const ADMIN_CATEGORIES: AdminCategory[] = [
  {
    id: 'users',
    title: 'Users',
    description: 'Account search, bans and scoped administrator provisioning.',
    group: 'Operations',
    icon: Users,
    provenance: 'MongoDB account records',
  },
  {
    id: 'mining',
    title: 'Mining & badges',
    description: 'Campaign payouts, task proof review and badge issuance.',
    group: 'Operations',
    icon: Pickaxe,
    provenance: 'Mining and badge ledgers',
  },
  {
    id: 'treasury',
    title: 'Treasury',
    description: 'Withdrawal ceilings, pool margin, AML flags and burn policy.',
    group: 'Operations',
    icon: Landmark,
    provenance: 'Treasury ledger and payout gates',
  },
  {
    id: 'marketplace',
    title: 'Marketplace',
    description: 'Catalog moderation, on-chain escrows and purchase burns.',
    group: 'Operations',
    icon: Store,
    provenance: 'Catalog, chain escrow and treasury',
  },
  {
    id: 'mlpts',
    title: 'MLPTS & liquidity',
    description: 'Mallpoints conversions and liquidity movement by flow.',
    group: 'Operations',
    icon: Coins,
    provenance: 'Conversion and liquidity journals',
  },
  {
    id: 'blockchain',
    title: 'Blockchain',
    description: 'Chain height, finalized blocks, validators and governance.',
    group: 'Network & compliance',
    icon: Blocks,
    provenance: 'Live chain REST and governance',
  },
  {
    id: 'validator',
    title: 'Validators',
    description: 'Review sign-up applications for the active validator set.',
    group: 'Network & compliance',
    icon: ShieldCheck,
    provenance: 'Validator application queue',
  },
  {
    id: 'kyc',
    title: 'KYC & AML',
    description: 'Identity evidence, AML provenance, decisions and flags.',
    group: 'Network & compliance',
    icon: BadgeCheck,
    provenance: 'Identity records and review proofs',
  },
  {
    id: 'reports',
    title: 'Reports',
    description: 'Category escalations, replies and action status.',
    group: 'Administration',
    icon: MessagesSquare,
    provenance: 'Admin report channel',
  },
  {
    id: 'platform',
    title: 'Platform control',
    description: 'Maintenance, broadcasts, reconciliation, audit and roles.',
    group: 'Administration',
    icon: Settings2,
    provenance: 'System-wide operational controls',
  },
];

const GROUPS: AdminGroup[] = ['Operations', 'Network & compliance', 'Administration'];
const CATEGORY_IDS = new Set(ADMIN_CATEGORIES.map((category) => category.id));
const HOME: AdminCategory = {
  id: 'users',
  title: 'Control room',
  description: 'Every administrative window, grouped by operational responsibility.',
  group: 'Administration',
  icon: LayoutDashboard,
  provenance: 'Live category registry',
};

/** Backwards-compatible description lookup used by older admin links/tests. */
export const CATEGORY_DESCRIPTIONS: Record<AdminCategoryId, { title: string; sub: string }> =
  Object.fromEntries(ADMIN_CATEGORIES.map((category) => [
    category.id,
    { title: category.title, sub: category.description },
  ])) as Record<AdminCategoryId, { title: string; sub: string }>;

function parseHashView(): AdminView | null {
  const hash = window.location.hash || '';
  const match = hash.match(/cat=([a-z]+)/);
  const candidate = match?.[1];
  if (candidate === 'home' || (candidate && CATEGORY_IDS.has(candidate as AdminCategoryId))) {
    return candidate as AdminView;
  }
  return hash.includes('view=home') ? 'home' : null;
}

function getInitialView(): AdminView {
  const fromHash = parseHashView();
  if (fromHash) return fromHash;
  const { role, adminCategory } = store.state.user;
  if (role === 'admin' && adminCategory && CATEGORY_IDS.has(adminCategory)) return adminCategory;
  return 'home';
}

function canAccess(view: AdminView, role = store.state.user.role, category = store.state.user.adminCategory): boolean {
  if (role === 'superadmin') return true;
  if (role !== 'admin') return false;
  if (view === 'home') return false;
  return view === 'reports' || view === category;
}

function categoryFor(view: AdminView): AdminCategory {
  if (view === 'home') return HOME;
  return ADMIN_CATEGORIES.find((category) => category.id === view)!;
}

function availableCategories(): AdminCategory[] {
  const { role, adminCategory } = store.state.user;
  if (role === 'superadmin') return ADMIN_CATEGORIES;
  return ADMIN_CATEGORIES.filter((category) => category.id === 'reports' || category.id === adminCategory);
}

export default function AdminApp() {
  useStoreVersion();
  const [view, setView] = useState<AdminView>(getInitialView);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const me = store.state.user;
  const current = categoryFor(view);
  const permitted = canAccess(view);

  useEffect(() => {
    const compute = () => {
      const next = getInitialView();
      setView((previous) => (previous === next ? previous : next));
    };
    return store.subscribe(compute);
  }, []);

  useEffect(() => {
    const onHash = () => setView(parseHashView() || getInitialView());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const drawer = drawerRef.current;
    const focusable = () => Array.from(
      drawer?.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([tabindex="-1"]), a[href], [tabindex]:not([tabindex="-1"])',
      ) ?? [],
    ).filter((element) => !element.hidden && element.getAttribute('aria-hidden') !== 'true');

    focusable()[0]?.focus();
    const overlay = registerOverlay('drawer', () => setMobileNavOpen(false));

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleTopOverlayEscape(overlay.id);
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusable();
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !drawer?.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      overlay.remove();
      menuButtonRef.current?.focus();
    };
  }, [mobileNavOpen]);

  const syncHash = (next: AdminView) => {
    window.location.hash = next === 'home' ? '#/admin' : `#/admin?cat=${next}`;
  };

  const chooseCategory = (next: AdminView) => {
    if (!canAccess(next)) return;
    try {
      localStorage.setItem('admin_view_preference', next);
    } catch {}
    setView(next);
    syncHash(next);
    setMobileNavOpen(false);
  };

  const navigation = (
    <>
      <div className="admin-rail__brand">
        <img className="admin-rail__mark" src="/mallchain.svg" alt="" width={34} height={34} aria-hidden="true" />
        <div>
          <strong>Mallchain</strong>
          <span>Administration</span>
        </div>
        <ThemeToggle />
      </div>

      {me.role === 'superadmin' && (
        <button
          type="button"
          className="admin-rail__home"
          aria-current={view === 'home' ? 'page' : undefined}
          onClick={() => chooseCategory('home')}
        >
          <LayoutDashboard size={17} aria-hidden="true" />
          Control room
        </button>
      )}

      <nav className="admin-rail__nav" aria-label="Admin categories">
        {GROUPS.map((group) => {
          const categories = availableCategories().filter((category) => category.group === group);
          if (!categories.length) return null;
          return (
            <div className="admin-rail__group" key={group}>
              <h2>{group}</h2>
              {categories.map((category) => {
                const Icon = category.icon;
                return (
                  <button
                    type="button"
                    key={category.id}
                    className="admin-rail__link"
                    aria-current={view === category.id ? 'page' : undefined}
                    onClick={() => chooseCategory(category.id)}
                  >
                    <Icon size={17} aria-hidden="true" />
                    <span>{category.title}</span>
                    {view === category.id && <span className="admin-rail__active" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>

      <div className="admin-rail__foot">
        <div className="admin-rail__scope">
          <LockKeyhole size={15} aria-hidden="true" />
          <span>
            {me.role === 'superadmin'
              ? 'All categories'
              : me.adminCategory
                ? `${categoryFor(me.adminCategory).title} scope`
                : 'No category assigned'}
          </span>
        </div>
        <a className="admin-rail__exit" href="#/">
          <LogOut size={16} aria-hidden="true" />
          Exit admin
        </a>
      </div>
    </>
  );

  return (
    <div className="admin-shell">
      <aside className="admin-rail" inert={mobileNavOpen ? true : undefined}>{navigation}</aside>

      {mobileNavOpen && (
        <div
          ref={drawerRef}
          className="admin-drawer-layer"
          role="dialog"
          aria-modal="true"
          aria-label="Admin navigation"
        >
          <button
            type="button"
            className="admin-drawer-backdrop"
            aria-hidden="true"
            tabIndex={-1}
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="admin-rail admin-rail--mobile" aria-label="Admin navigation">
            <button
              type="button"
              className="admin-drawer-close"
              aria-label="Close admin navigation"
              onClick={() => setMobileNavOpen(false)}
            >
              <X size={20} aria-hidden="true" />
            </button>
            {navigation}
          </aside>
        </div>
      )}

      <div className="admin-frame" inert={mobileNavOpen ? true : undefined}>
        <header className="admin-header">
          <div className="admin-header__identity">
            <button
              ref={menuButtonRef}
              type="button"
              className="admin-menu-button"
              aria-label="Open admin navigation"
              aria-expanded={mobileNavOpen}
              onClick={() => setMobileNavOpen(true)}
            >
              <Menu size={21} aria-hidden="true" />
            </button>
            <div className="admin-header__title">
              <div className="admin-header__path">
                <span>Admin</span>
                <ChevronRight size={13} aria-hidden="true" />
                <span>{current.title}</span>
              </div>
              <h1>{current.title}</h1>
            </div>
          </div>

          <div className="admin-header__meta">
            <div className="admin-header__account">
              <strong>{me.name || me.email || 'Administrator'}</strong>
              <span>{me.email || 'Signed-in administrator'}</span>
            </div>
            <span className={`admin-role ${me.role === 'superadmin' ? 'admin-role--super' : ''}`}>
              {me.role === 'superadmin' ? 'Superadmin' : 'Category admin'}
            </span>
          </div>
        </header>

        <div id="admin-content" className="admin-workspace" tabIndex={-1}>
          {!permitted ? (
            <section className="admin-access-denied" aria-labelledby="admin-access-title">
              <LockKeyhole size={24} aria-hidden="true" />
              <h2 id="admin-access-title">This category is outside your assignment</h2>
              <p>
                You are signed in as {me.adminCategory ? categoryFor(me.adminCategory).title : 'an unassigned'} admin.
                Open your assigned category or contact a superadmin if your responsibilities changed.
              </p>
              {me.adminCategory && me.adminCategory !== 'reports' && (
                <button type="button" className="btn btn-primary" onClick={() => chooseCategory(me.adminCategory!)}>
                  Open {categoryFor(me.adminCategory).title}
                </button>
              )}
            </section>
          ) : view === 'home' ? (
            <ControlRoomDirectory onPickCategory={chooseCategory} />
          ) : view === 'reports' ? (
            <ReportsAdmin />
          ) : view === 'platform' ? (
            <PlatformAdmin />
          ) : (
            <CategoryPage category={view} />
          )}
        </div>
      </div>
    </div>
  );
}

function ControlRoomDirectory({ onPickCategory }: { onPickCategory: (category: AdminView) => void }) {
  const categories = useMemo(() => availableCategories(), []);
  return (
    <div className="admin-directory">
      <section className="admin-directory__intro" aria-labelledby="admin-directory-title">
        <div>
          <h2 id="admin-directory-title">Operational windows</h2>
          <p>
            Choose the surface that matches the decision in front of you. Each window exposes its
            data source, review state and actions without mixing in consumer dashboard features.
          </p>
        </div>
        <div className="admin-directory__access">
          <Activity size={18} aria-hidden="true" />
          <span>Server-enforced category scope</span>
        </div>
      </section>

      {GROUPS.map((group) => (
        <section className="admin-directory__group" key={group} aria-labelledby={`admin-group-${group.replace(/\W/g, '-')}`}>
          <div className="admin-directory__group-head">
            <h3 id={`admin-group-${group.replace(/\W/g, '-')}`}>{group}</h3>
            <span>{categories.filter((category) => category.group === group).length} windows</span>
          </div>
          <div className="admin-directory__rows">
            {categories.filter((category) => category.group === group).map((category) => {
              const Icon = category.icon;
              return (
                <button
                  type="button"
                  className="admin-directory__row"
                  key={category.id}
                  onClick={() => onPickCategory(category.id)}
                >
                  <span className="admin-directory__icon"><Icon size={20} aria-hidden="true" /></span>
                  <span className="admin-directory__copy">
                    <strong>{category.title}</strong>
                    <span>{category.description}</span>
                    <small>{category.provenance}</small>
                  </span>
                  <ChevronRight size={18} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
