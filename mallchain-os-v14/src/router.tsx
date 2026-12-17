/**
 * Mallchain Mission Control v14 — hash router (mirrors the dashboard's
 * #/ route map). Every route is deep-linkable on reload.
 *
 * Every route below Landing/Dashboard/AuthFlow is code-split via lazy() —
 * previously all ~40 feature modules were eagerly bundled into one ~2.5MB
 * chunk loaded before first paint, most of which any given session never
 * visits (nobody opens Admin, DevHub, Contracts, and every Mines/Validators
 * sub-page in the same session). App.tsx wraps route.render() in a single
 * <Suspense> boundary to show a loading state while a chunk fetches.
 */
import { useEffect, useState, lazy } from 'react';

/* pages */
import Landing from './pages/Landing';
const WalletSettings = lazy(() => import('./pages/WalletSettings'));
const AddressBook = lazy(() => import('./pages/AddressBook'));
const SecuritySettings = lazy(() => import('./pages/SecuritySettings'));
const TransactionHistory = lazy(() => import('./pages/TransactionHistory'));
const BlockchainExplorer = lazy(() => import('./pages/BlockchainExplorer'));
const TransactionReceipt = lazy(() => import('./pages/TransactionReceipt'));
const MallpointsPurchase = lazy(() => import('./pages/MallpointsPurchase'));
const Dmca = lazy(() => import('./pages/Dmca'));
const PublicDocumentPage = lazy(() => import('./pages/PublicPages'));

/* feature modules — each maps to a v14 view */
const Dashboard = lazy(() => import('./features/dashboard/Dashboard'));
import AuthPage from './features/auth/AuthPage';
const EnhancedRegistrationFlow = lazy(() => import('./features/auth/EnhancedRegistrationFlow'));
const KycSession = lazy(() => import('./features/kyc/KycSession'));
const WalletHub = lazy(() => import('./features/wallet/WalletHub'));
const WalletFlow = lazy(() => import('./features/wallet/WalletFlow'));
const WalletSend = lazy(() => import('./features/wallet/WalletSend'));
const WalletReceive = lazy(() => import('./features/wallet/WalletReceive'));
const WalletRequest = lazy(() => import('./features/wallet/WalletRequest'));
const PayRequest = lazy(() => import('./features/wallet/PayRequest'));
const WalletSwap = lazy(() => import('./features/wallet/WalletSwap'));
const WalletHistory = lazy(() => import('./features/wallet/WalletHistory'));
const WalletBuy = lazy(() => import('./features/wallet/WalletBuy'));
const WalletWithdraw = lazy(() => import('./features/wallet/WalletWithdraw'));
const WalletPoints = lazy(() => import('./features/wallet/WalletPoints'));
const WalletGuard = lazy(() => import('./features/wallet/WalletGuard'));
const Performance = lazy(() => import('./features/wallet/Performance'));
const Marketplace = lazy(() => import('./features/marketplace/Marketplace'));
const Staking = lazy(() => import('./features/staking/Staking'));
const Governance = lazy(() => import('./features/governance/Governance'));
const MinesHome = lazy(() => import('./features/mines/MinesHome'));
const MinesDiscover = lazy(() => import('./features/mines/MinesDiscover'));
const MinesMyCampaigns = lazy(() => import('./features/mines/MinesMyCampaigns'));
const MinesParticipation = lazy(() => import('./features/mines/MinesParticipation'));
const MinesEarnings = lazy(() => import('./features/mines/MinesEarnings'));
const MinesLeaderboard = lazy(() => import('./features/mines/MinesLeaderboard'));
const MinesAnalytics = lazy(() => import('./features/mines/MinesAnalytics'));
const MinesHistory = lazy(() => import('./features/mines/MinesHistory'));
const MinesValidatorQueue = lazy(() => import('./features/mines/MinesValidatorQueue'));
const MinesReviewerStake = lazy(() => import('./features/mines/MinesReviewerStake'));
const ValidatorsHome = lazy(() => import('./features/validators/ValidatorsHome'));
const ValidatorsApply = lazy(() => import('./features/validators/ValidatorsApply'));
const ValidatorsLeaderboard = lazy(() => import('./features/validators/ValidatorsLeaderboard'));
const ValidatorsProfile = lazy(() => import('./features/validators/ValidatorsProfile'));
const Referrals = lazy(() => import('./features/referrals/Referrals'));
const ChamaPage = lazy(() => import('./features/chama/ChamaPage'));
const TrustPassport = lazy(() => import('./features/trust/TrustPassport'));
const Admin = lazy(() => import('./features/admin/advanced/AdminApp'));
const Settings = lazy(() => import('./features/settings/Settings'));
const Contracts = lazy(() => import('./features/contracts/Contracts'));
const DevHub = lazy(() => import('./features/devhub/DevHub'));
const RunANode = lazy(() => import('./features/node/RunANode'));
const Economy = lazy(() => import('./features/economy/Economy'));
const Interchain = lazy(() => import('./features/explorer/Interchain'));
const Edu = lazy(() => import('./features/edu/Edu'));
const SearchResults = lazy(() => import('./features/search/SearchResults'));
const CommunityHome = lazy(() => import('./features/community/CommunityHome'));
const CommunityExplore = lazy(() => import('./features/community/CommunityExplore'));
const CommunityNotifications = lazy(() => import('./features/community/CommunityNotifications'));
const CommunityBookmarks = lazy(() => import('./features/community/CommunityBookmarks'));
const CommunityMessages = lazy(() => import('./features/community/CommunityMessages'));
const CommunityPostPage = lazy(() => import('./features/community/CommunityPostPage'));
const CommunityProfilePage = lazy(() => import('./features/community/CommunityProfilePage'));
const CommunityTagPage = lazy(() => import('./features/community/CommunityTagPage'));

/* misc views — named exports from one shared module, so each gets its own .then() to pick the right export */
const Careers = lazy(() => import('./features/careers/Careers'));
const Learning = lazy(() => import('./features/misc/MiscViews').then(m => ({ default: m.Learning })));
const NotificationsView = lazy(() => import('./features/misc/MiscViews').then(m => ({ default: m.NotificationsView })));
const Help = lazy(() => import('./features/help/HelpCenter'));

/* routes: specific-before-generic */
export interface RouteParams {
  /** The full path being rendered, query string stripped. */
  path: string;
  /** Segments after the route's own path — e.g. /community/u/abc → ['abc']. */
  rest: string[];
  /** The raw query string, so a page can read ?q=/?c= without re-parsing the hash. */
  query: URLSearchParams;
}

export interface RouteDef {
  path: string;
  /** Rendered as `${title} · Mallchain` on document.title (see App.tsx) — every route gets an accurate, announced page title instead of the one static <title> in index.html never changing. */
  title: string;
  render: (navigate: (p: string) => void, params?: RouteParams) => React.ReactNode;
  /** Filled in by matchRoute(); absent on the static table. */
  params?: RouteParams;
}

export const ROUTES: RouteDef[] = [
  { path: '/landing', title: 'Welcome', render: (n) => <Landing navigate={n} /> },
  { path: '/', title: 'Dashboard', render: (n) => <Dashboard navigate={n} /> },
  /* auth - unified new auth page */
  { path: '/auth', title: 'Sign in', render: (n) => <AuthPage /> },
  { path: '/login', title: 'Sign in', render: (n) => <AuthPage /> },
  /* new enhanced signup flow (gradual rollout) */
  { path: '/signup-v2', title: 'Create Account', render: (n) => <EnhancedRegistrationFlow navigate={n} /> },
  /* identity verification wizard (opened by the KYC gate) */
  { path: '/kyc', title: 'Identity Verification', render: (n) => <KycSession navigate={n} /> },
  /* wallet */
  { path: '/wallet/settings', title: 'Wallet Settings', render: () => <WalletSettings /> },
  { path: '/wallet/address-book', title: 'Address Book', render: () => <AddressBook /> },
  { path: '/security', title: 'Security Settings', render: () => <SecuritySettings /> },
  { path: '/transactions', title: 'Transaction History', render: () => <TransactionHistory /> },
  { path: '/wallet/send', title: 'Send', render: () => <WalletSend /> },
  { path: '/wallet/receive', title: 'Receive', render: () => <WalletReceive /> },
  { path: '/wallet/request', title: 'Request Payment', render: (n) => <WalletRequest navigate={n} /> },
  /* the page behind a shared payment-request link — public, so a payer without
     an account can see what is being asked before signing in */
  { path: '/pay', title: 'Payment Request', render: (n, p) => <PayRequest navigate={n} token={p?.rest[0] || ''} /> },
  { path: '/wallet/swap', title: 'Swap', render: (n) => <WalletSwap navigate={n} /> },
  { path: '/wallet/history', title: 'Wallet History', render: () => <WalletHistory /> },
  { path: '/wallet/buy', title: 'Buy Mallcoin', render: (n) => <WalletBuy navigate={n} /> },
  { path: '/wallet/withdraw', title: 'Withdraw', render: () => <WalletWithdraw /> },
  { path: '/wallet/points', title: 'Mallpoints', render: (n) => <WalletPoints navigate={n} /> },
  { path: '/wallet/guard', title: 'Money Guard', render: (n) => <WalletGuard navigate={n} /> },
  { path: '/wallet/performance', title: 'Performance', render: () => <Performance /> },
  { path: '/wallet/connect', title: 'Connect Wallet', render: (n) => <WalletFlow navigate={n} onBack={() => n('/wallet')} /> },
  { path: '/wallet', title: 'Wallet', render: (n) => <WalletHub navigate={n} /> },
  /* marketplace / staking / governance */
  { path: '/marketplace', title: 'Marketplace', render: (n) => <Marketplace navigate={n} /> },
  { path: '/staking', title: 'Staking', render: () => <Staking /> },
  { path: '/governance', title: 'Governance', render: () => <Governance /> },
  { path: '/governance/voting', title: 'Governance', render: () => <Governance /> },
  /* mines */
  { path: '/mines/discover', title: 'Discover Campaigns', render: (n) => <MinesDiscover navigate={n} /> },
  { path: '/mines/my-campaigns', title: 'My Campaigns', render: () => <MinesMyCampaigns /> },
  { path: '/mines/participation', title: 'Participation', render: (n) => <MinesParticipation navigate={n} /> },
  { path: '/mines/earnings', title: 'Earnings', render: () => <MinesEarnings /> },
  { path: '/mines/leaderboard', title: 'Mines Leaderboard', render: () => <MinesLeaderboard /> },
  { path: '/mines/analytics', title: 'Mines Analytics', render: () => <MinesAnalytics /> },
  { path: '/mines/history', title: 'Mines History', render: () => <MinesHistory /> },
  { path: '/mines/validator-queue', title: 'Proof Reviewer Queue', render: () => <MinesValidatorQueue /> },
  { path: '/mines/reviewer/stake', title: 'Reviewer Stake', render: () => <MinesReviewerStake /> },
  { path: '/mines', title: 'Mines', render: (n) => <MinesHome navigate={n} /> },
  /* creator space (spend MLPTS) — campaigns are managed on the Mines My Campaigns page (/mines/my-campaigns); purchase is the only dedicated route */
  { path: '/mallpoints-purchase', title: 'Purchase Mallpoints', render: (n) => <MallpointsPurchase navigate={n} /> },
  /* validators — real Cosmos x/staking validators (see /mines/validator-queue for Proof Reviewers) */
  { path: '/validators/leaderboard', title: 'Validators Leaderboard', render: () => <ValidatorsLeaderboard /> },
  { path: '/validators/apply', title: 'Become a Validator', render: (n) => <ValidatorsApply navigate={n} /> },
  { path: '/validators/profile', title: 'Validator Profile', render: () => <ValidatorsProfile /> },
  { path: '/validators', title: 'Validators', render: (n) => <ValidatorsHome navigate={n} /> },
  /* explorer / referrals / admin / settings / profile / misc */
  { path: '/explorer/ibc', title: 'Interchain', render: () => <Interchain /> },
  { path: '/explorer', title: 'Blockchain Explorer', render: () => <BlockchainExplorer /> },
  /* one transaction, decoded from its signed body — public because a receipt
     is proof of payment, not account data */
  { path: '/receipt', title: 'Transaction Receipt', render: (n, p) => <TransactionReceipt navigate={n} hash={p?.rest[0] || ''} /> },
  { path: '/economy', title: 'Economy', render: () => <Economy /> },
  { path: '/edu', title: 'EDU', render: () => <Edu /> },
  { path: '/referrals', title: 'Referrals', render: () => <Referrals /> },
  { path: '/chamas', title: 'Chamas', render: (n, p) => <ChamaPage navigate={n} initialId={p?.rest?.[0] || ''} /> },
  { path: '/trust', title: 'Trust Passport', render: (n, p) => <TrustPassport navigate={n} token={p?.rest?.[0] || ''} /> },
  { path: '/admin', title: 'Admin', render: () => <Admin /> },
  { path: '/settings', title: 'Profile & Settings', render: () => <Settings /> },
  { path: '/contracts', title: 'Smart Contracts', render: () => <Contracts /> },
  { path: '/devhub', title: 'Developer Hub', render: () => <DevHub /> },
  { path: '/run-node', title: 'Run a Node', render: (n) => <RunANode navigate={n} /> },
  { path: '/careers', title: 'Careers', render: () => <Careers /> },
  { path: '/learning', title: 'Learning', render: () => <Learning /> },
  { path: '/notifications', title: 'Notifications', render: () => <NotificationsView /> },
  /* community — the X-style social surface (backend: routes/community.js).
     Parameterised pages ride the prefix fallback: /community/post/abc renders
     the /community/post entry with rest = ['abc']. */
  { path: '/community/explore', title: 'Explore', render: (n, p) => <CommunityExplore navigate={n} initialQuery={p?.query.get('q') || ''} /> },
  { path: '/community/notifications', title: 'Activity', render: (n) => <CommunityNotifications navigate={n} /> },
  { path: '/community/bookmarks', title: 'Bookmarks', render: (n) => <CommunityBookmarks navigate={n} /> },
  { path: '/community/messages', title: 'Messages', render: (n, p) => <CommunityMessages navigate={n} initialConversationId={p?.query.get('c') || undefined} /> },
  { path: '/community/post', title: 'Post', render: (n, p) => <CommunityPostPage navigate={n} id={p?.rest[0] || ''} /> },
  { path: '/community/u', title: 'Profile', render: (n, p) => <CommunityProfilePage navigate={n} userId={p?.rest[0] || ''} /> },
  { path: '/community/tag', title: 'Topic', render: (n, p) => <CommunityTagPage navigate={n} tag={p?.rest[0] || ''} /> },
  { path: '/community', title: 'Community', render: (n) => <CommunityHome navigate={n} /> },
  { path: '/help', title: 'Help Center', render: () => <Help /> },
  { path: '/search', title: 'Search', render: (n) => <SearchResults navigate={n} /> },
  { path: '/dmca', title: 'DMCA Policy', render: () => <Dmca /> },
  /* public documents — one lazy module, shared versioned content */
  { path: '/terms', title: 'Terms of Service', render: () => <PublicDocumentPage id="terms" /> },
  { path: '/privacy', title: 'Privacy Policy', render: () => <PublicDocumentPage id="privacy" /> },
  { path: '/tokenomics', title: 'Tokenomics & Value Flows', render: () => <PublicDocumentPage id="tokenomics" /> },
  { path: '/docs', title: 'Documentation', render: () => <PublicDocumentPage id="docs" /> },
  { path: '/security-audit', title: 'Security & Disclosure', render: () => <PublicDocumentPage id="security-audit" /> },
];

/** Routes only 'admin'/'superadmin' may reach — checked as an exact-or-prefix match, same as the public-route check below. */
const ADMIN_ROUTES = ['/admin'];

/**
 * Addresses a surface used to answer at, mapped to where it lives now.
 *
 * Bookmarks and browser-history entries outlive a rename, and an unmatched hash
 * falls through to the dashboard — so an alias keeps an old address showing the
 * page it used to instead of reading as "go home".
 */
export const PATH_ALIASES: Record<string, string> = {};

/** The canonical form of a hash path, query string preserved. */
export function canonicalizePath(raw: string): string {
  const path = String(raw || '');
  const clean = path.split('?')[0];
  const target = PATH_ALIASES[clean];
  return target ? target + path.slice(clean.length) : path;
}

/**
 * The anonymous surface of the product — everything else requires a session.
 *
 * Exported because the guard in App.tsx needs the identical list. It used to
 * keep its own inline copy of four paths, so a route opened here (/dmca,
 * /run-node, and now /explorer) still bounced to /landing: App's effect
 * rewrites the hash before matchRoute is ever consulted, which made the router
 * table look authoritative while a second, narrower list decided. One source of
 * truth, and `src/router.test.ts` pins the contents.
 */
export const PUBLIC_ROUTE_PATHS = [
  '/landing',
  '/auth',
  '/login',
  '/dmca',
  // The wallet hub and the import screen only, not everything under /wallet/:
  // see the exclusion in isPublicRoute. A scanned payment QR points at
  // /wallet/send, and a guest must be walked to the sign-in door with that
  // destination kept, not handed a Send page whose code they cannot spend.
  '/wallet',
  '/wallet/connect',
  // A shared payment request names its own amount and pay-to address, and the
  // payer may not have an account yet — the card must be readable first, with
  // sign-in only needed at the moment of paying.
  '/pay',
  '/run-node',
  // Read-only chain data and catalog discovery answer anonymously. Transaction,
  // order, listing and shop actions keep their own account/wallet gates.
  '/explorer',
  // A shared transaction receipt is the same class of public chain data: a
  // payer can hand it to someone without an account as proof of settlement.
  '/receipt',
  '/trust',
  '/marketplace',
  // Public reading routes use their own document shell and must remain
  // readable before account acceptance, KYC or geographic gates.
  '/terms',
  '/privacy',
  '/tokenomics',
  '/docs',
  '/security-audit',
];

/** Documents that render outside the signed-in app chrome and compliance gates. */
export const PUBLIC_READING_ROUTES = ['/terms', '/privacy', '/tokenomics', '/docs', '/security-audit'];

/**
 * Wallet surfaces that stay sealed until this browser tab has confirmed its
 * cipher — see services/walletUnlock.ts and components/WalletUnlockGate.tsx.
 *
 * Written as a rule over paths rather than a per-route flag so a page added
 * under `/wallet/` later is locked by default instead of by memory.
 *
 * `/wallet/connect` is the only exception: it is how a wallet gets back onto a
 * device that lost it, and it holds no key material of its own. `/wallet/settings`
 * used to be exempt too, on the reasoning that requiring the secret to reach the
 * page which enrolls it would make the wallet unrecoverable. That was wrong on
 * the facts — the settings page prints the full address, the live balance and the
 * receive QR, so the exemption was the leak rather than the rescue. Recovery
 * needs no exemption: the seal itself offers "remove this wallet from this
 * device", three wrong ciphers already drop the local copy, and the connect page
 * re-imports from the recovery phrase.
 *
 * `/transactions` is the same account's history under a different name, so it
 * is sealed with the rest; `/explorer` is not, because chain data is public by
 * design and reaches no account.
 */
export const WALLET_UNLOCK_EXEMPT_PATHS = ['/wallet/connect'];

export function requiresWalletUnlock(path: string): boolean {
  const clean = (path || '').split('?')[0];
  if (WALLET_UNLOCK_EXEMPT_PATHS.includes(clean)) return false;
  return clean === '/wallet' || clean.startsWith('/wallet/') || clean === '/transactions';
}

export function isPublicReadingRoute(path: string): boolean {
  const clean = (path || '').split('?')[0];
  return PUBLIC_READING_ROUTES.some((route) => clean === route || clean.startsWith(route + '/'));
}

/** Exact-or-prefix match, so /explorer/329000 and /auth?mode=login count. */
export function isPublicRoute(path: string): boolean {
  const clean = (path || '').split('?')[0];
  // '/wallet' is the hub a guest may open, so its prefix must not carry the rest
  // of the wallet pages along — /wallet/send, /wallet/receive and every page
  // added under /wallet/ later belong to an account, matching the default that
  // requiresWalletUnlock() already applies to them.
  if (clean.startsWith('/wallet/') && clean !== '/wallet/connect') return false;
  return PUBLIC_ROUTE_PATHS.some((p) => clean === p || clean.startsWith(p + '/'));
}

/**
 * Where this session should be sent, or null when the current path may render.
 *
 * Shared by App.tsx's synchronous render decision and its hash-correctness
 * effect so the two can never disagree: previously the effect redirected to
 * /landing only after paint, while the shell had already rendered the sign-in
 * page (inside the dashboard chrome) from the persisted `authed` flag — the
 * "dashboard flashes, then the landing page" boot.
 */
export function bootRedirectTarget(path: string, authed: boolean, sessionLapsed: boolean): string | null {
  const clean = (path || '').split('?')[0];
  if (!authed && !isPublicRoute(path)) {
    // A lapsed session goes to the sign-in screen, which explains the timeout;
    // someone who never signed in stays on the landing page they came for.
    return sessionLapsed ? '/auth?mode=login' : '/landing';
  }
  if (authed && clean === '/landing') return '/';
  return null;
}

/**
 * The path the app shell should render for this tick, or null while the session
 * probe is still running. Returning null lets App show its boot state instead
 * of a dashboard built from the persisted `authed` hint that is about to be
 * corrected. Once the probe finishes, the redirect target is returned directly
 * (before the hash is rewritten) so the sender never sees the intermediate
 * screen.
 */
export function resolveVisiblePath(
  path: string,
  authed: boolean,
  authInitialized: boolean,
  sessionLapsed: boolean,
): string | null {
  if (!authInitialized) return null;
  return bootRedirectTarget(path, authed, sessionLapsed) ?? path;
}

/** Copy the table entry and attach the segments that followed its path. */
function withParams(route: RouteDef, cleanPath: string, query: URLSearchParams): RouteDef {
  const base = route.path.split('/').filter(Boolean).length;
  const rest = cleanPath.split('/').filter(Boolean).slice(base);
  return { ...route, params: { path: cleanPath, rest, query } };
}

export function matchRoute(path: string, isAuthenticated: boolean = true, role: string = 'user'): RouteDef {
  const clean = path.split('?')[0];
  const query = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '');

  // Public routes that don't require authentication — see PUBLIC_ROUTE_PATHS.
  const isAdmin = role === 'admin' || role === 'superadmin';

  const denyIfAdminOnly = (routePath: string): RouteDef | null => {
    const isAdminRoute = ADMIN_ROUTES.some((r) => routePath === r || routePath.startsWith(r + '/'));
    // Block authenticated non-admin users from admin routes — they go to dashboard instead.
    // Unauthenticated users are already redirected to /auth by the isPublicRoute
    // check below.
    if (isAdminRoute && isAuthenticated && !isAdmin) {
      return { path: '/', title: 'Dashboard', render: (n) => <Dashboard navigate={n} /> };
    }
    return null;
  };

  const exact = ROUTES.find((r) => r.path === clean);
  if (exact) {
    // If route requires auth but user not authenticated, return login page
    if (!isAuthenticated && !isPublicRoute(clean)) {
      return { path: '/auth', title: 'Sign in', render: (n) => <AuthPage /> };
    }
    return denyIfAdminOnly(clean) || withParams(exact, clean, query);
  }

  /* prefix fallback: /mines/campaign/x → mines home, etc. */
  const byPrefix = [...ROUTES].sort((a, b) => b.path.length - a.path.length).find((r) => r.path !== '/' && clean.startsWith(r.path + '/'));
  if (byPrefix) {
    // Check auth for prefix routes too
    if (!isAuthenticated && !isPublicRoute(byPrefix.path)) {
      return { path: '/auth', title: 'Sign in', render: (n) => <AuthPage /> };
    }
    return denyIfAdminOnly(byPrefix.path) || withParams(byPrefix, clean, query);
  }

  // Default: if unauthenticated, go to login; otherwise dashboard
  if (!isAuthenticated) {
    return { path: '/auth', title: 'Sign in', render: (n) => <AuthPage /> };
  }
  return { path: '/', title: 'Dashboard', render: (n) => <Dashboard navigate={n} /> };
}

export function useHashRoute(): { path: string; navigate: (p: string) => void } {
  const [path, setPath] = useState(() => canonicalizePath(window.location.hash.replace(/^#\/?/, '/') || '/'));

  useEffect(() => {
    // An aliased hash is rewritten once, so the address bar and the rendered
    // surface agree instead of the URL quietly naming a page nobody can reach.
    const raw = () => window.location.hash.replace(/^#\/?/, '/') || '/';
    if (canonicalizePath(raw()) !== raw()) window.history.replaceState({}, '', '#' + canonicalizePath(raw()));
    const onHash = () => {
      setPath(canonicalizePath(raw()));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = (p: string) => {
    if (!p.startsWith('/')) p = '/' + p;
    window.location.hash = '#' + canonicalizePath(p);
  };

  return { path, navigate };
}