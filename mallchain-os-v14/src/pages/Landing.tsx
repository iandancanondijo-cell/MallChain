import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useStoreVersion } from '../components/ui';
import { store } from '../store/store';
import { useLivePrice } from '../hooks/useLivePrice';
import { useNetworkStatus, type NetworkStatusState } from '../hooks/useNetworkStatus';
import { usePwaState } from '../hooks/usePwa';
import { config } from '../services/config';
import { platform } from '../services/platform';
import { promptInstall } from '../services/pwa';
import { APP_VERSION } from '../services/appVersion';
import { ThemeToggle } from '../components/ThemeToggle';
import '../styles/landing.css';

interface LandingProps {
  navigate: (path: string) => void;
}

const NS = 'http://www.w3.org/2000/svg';

type IconSpec = { d: string; c: string; label?: string };

const BAND = ['#FFC83D', '#7d95ff', '#5CF2C0', '#FF4A3D', '#3D63FF'];

const bandSet = (paths: string[]): IconSpec[] =>
  paths.map((d, i) => ({ d, c: BAND[i % BAND.length] }));

// Platform order, labels and colors mirror backend/src/config/socialRewardRates.js
const IC: Record<string, IconSpec[]> = {
  create: [
    { d: '<path d="M19.59 6.69a4.83 4.83 0 01-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 01-2.88 2.5 2.89 2.89 0 01-2.89-2.88 2.89 2.89 0 012.89-2.89c.28 0 .54.04.79.1V9a6.33 6.33 0 00-.79-.05A6.34 6.34 0 003.15 15.3a6.34 6.34 0 006.34 6.34 6.34 6.34 0 006.34-6.34V9.05a8.28 8.28 0 004.76 1.5V7.1a4.83 4.83 0 01-1-.41z"/>', c: '#FE2C55', label: 'TikTok' },
    { d: '<rect x="2" y="2" width="20" height="20" rx="5"/><circle cx="12" cy="12" r="5"/><circle cx="17.5" cy="6.5" r="1.5"/>', c: '#E4405F', label: 'Instagram' },
    { d: '<rect x="2" y="4" width="20" height="16" rx="4"/><path d="M10 8.5v7l6-3.5z" fill="currentColor"/>', c: '#FF0000', label: 'YouTube' },
    { d: '<path d="M21 12a9 9 0 01-13.4 7.8L3 21l1.2-4.6A9 9 0 1121 12z"/><path transform="translate(4.2 4.2) scale(0.65)" d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"/>', c: '#25D366', label: 'WhatsApp' },
    { d: '<path d="M21.5 4.5L2.5 12.5l6.5 2 2 6.5 10.5-16.5z"/><path d="M9 14.5l4-4"/>', c: '#229ED9', label: 'Telegram' },
    { d: '<path d="M18 2h-3a5 5 0 00-5 5v3H7v4h3v8h4v-8h3l1-4h-4V7a1 1 0 011-1h3z"/>', c: '#1877F2', label: 'Facebook' },
    { d: '<text x="12" y="17.5" text-anchor="middle" font-family="system-ui, sans-serif" font-size="17" font-weight="700" fill="currentColor" stroke="none">@</text>', c: '#000000', label: 'Threads' },
    { d: '<path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231z"/>', c: '#000000', label: 'X' },
    { d: '<path d="M12 3c3 0 5 2.3 5 5.2 0 .8 0 1.5.1 2 .5-.2 1.1-.4 1.5-.1.5.4.2 1-.4 1.4-.5.3-1.4.6-1.4 1.1 0 .9 1.7 2.6 3.2 3-.5.7-1.7.9-2.6 1-.1.5-.2 1.1-.5 1.2-.4.2-1.2-.1-2-.1-1 0-1.6.9-2.9.9s-1.9-.9-2.9-.9c-.8 0-1.6.3-2 .1-.3-.1-.4-.7-.5-1.2-.9-.1-2.1-.3-2.6-1 1.5-.4 3.2-2.1 3.2-3 0-.5-.9-.8-1.4-1.1-.6-.4-.9-1-.4-1.4.4-.3 1-.1 1.5.1.1-.5.1-1.2.1-2C7 5.3 9 3 12 3z"/>', c: '#FFFC00', label: 'Snapchat' },
    { d: '<circle cx="12" cy="12" r="10"/><circle cx="9" cy="10" r="1.5"/><circle cx="15" cy="10" r="1.5"/><path d="M8 14c1 2 2.5 3 4 3s3-1 4-3"/>', c: '#FF4500', label: 'Reddit' },
    { d: '<path d="M18.9 6.3A13.6 13.6 0 0015.6 5l-.4.9a12.4 12.4 0 00-6.4 0L8.4 5A13.6 13.6 0 005.1 6.3C3 9.5 2.4 12.6 2.7 15.7A13.5 13.5 0 006.8 18l.9-1.4c-.5-.2-1-.4-1.4-.7l.3-.3a9.6 9.6 0 0010.8 0l.3.3c-.4.3-.9.5-1.4.7l.9 1.4a13.5 13.5 0 004.1-2.3c.4-3.6-.6-6.7-2.4-9.4z"/><ellipse cx="9.3" cy="12.2" rx="1.3" ry="1.5"/><ellipse cx="14.7" cy="12.2" rx="1.3" ry="1.5"/>', c: '#5865F2', label: 'Discord' },
    { d: '<path d="M20 2H4a2 2 0 00-2 2v16a2 2 0 002 2h16a2 2 0 002-2V4a2 2 0 00-2-2zM8 17H5v-9h3zm-1.5-10.5A1.5 1.5 0 118 5a1.5 1.5 0 01-1.5 1.5zM19 17h-3v-4.74c0-1.42-.5-2.38-1.9-2.38-.96 0-1.6.65-1.85 1.27-.1.24-.12.57-.12.91V17h-3v-9h3v1.2a3.85 3.85 0 012.85-1.36c2.07 0 3.57 1.36 3.57 4.28z"/>', c: '#0A66C2', label: 'LinkedIn' },
    { d: '<circle cx="12" cy="12" r="9.5"/><path d="M9.2 20.2l2.1-7.6M10.4 8.7A2.9 2.9 0 0112.9 7c1.8 0 3.1 1.3 3.1 3 0 2.2-1.6 4.1-3.6 4.1-1 0-1.9-.5-2.2-1.4"/>', c: '#E60023', label: 'Pinterest' },
    { d: '<path d="M4.3 3L3 6.4v14.2h4.7V23h2.6l2.5-2.4h3.9l5.3-5.3V3H4.3z"/><path d="M17.4 13.9l-3 3h-3.9l-2.5 2.4v-2.4H7V5h10.4v8.9z"/><path d="M14.8 8.1v4.3M10.7 8.1v4.3"/>', c: '#9146FF', label: 'Twitch' },
    { d: '<circle cx="12" cy="12" r="10"/><path d="M7.5 10.3c2.9-.9 6.2-.5 8.7 1M7.9 13.1c2.3-.7 5-.4 7 .8M8.4 15.7c1.8-.5 3.9-.3 5.5.6"/>', c: '#1DB954', label: 'Spotify' },
    { d: '<ellipse cx="6.8" cy="12" rx="4.8" ry="7.2"/><ellipse cx="16" cy="12" rx="2.4" ry="6.6"/><ellipse cx="21.2" cy="12" rx="1" ry="5.8"/>', c: '#000000', label: 'Medium / Blog' },
  ],
  build: bandSet([
    '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 5l-4 14"/>',
    '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 10l3 2-3 2M12 15h5"/>',
    '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10a6 6 0 01-6 6H8"/>',
    '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
    '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="10" y="10" width="4" height="4"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
    '<path d="M9 7a3 3 0 016 0v1H9zM7 11h10v4a5 5 0 01-10 0zM12 11v9M3 12h4M17 12h4M4 6l3 2M20 6l-3 2M4 20l3-2M20 20l-3-2"/>',
    '<path d="M8 4c-2 0-3 1-3 3v3c0 1-1 2-2 2 1 0 2 1 2 2v3c0 2 1 3 3 3M16 4c2 0 3 1 3 3v3c0 1 1 2 2 2-1 0-2 1-2 2v3c0 2-1 3-3 3"/>',
  ]),
  trade: bandSet([
    '<path d="M3 4h2l2.4 11h10.2l2-8H6.2"/><circle cx="9" cy="19" r="1.5"/><circle cx="17" cy="19" r="1.5"/>',
    '<path d="M3 9l1.5-5h15L21 9M3 9a3 3 0 006 0 3 3 0 006 0 3 3 0 006 0M5 12v8h14v-8M10 20v-5h4v5"/>',
    '<path d="M2 6h11v10H2zM13 9h4l3 3v4h-7"/><circle cx="6" cy="18" r="2"/><circle cx="17" cy="18" r="2"/>',
    '<circle cx="6" cy="16" r="4"/><circle cx="18" cy="16" r="4"/><path d="M6 16l3.5-7h5L18 16M9.5 9L13 16M8 7h3"/>',
    '<circle cx="5" cy="17" r="3"/><circle cx="19" cy="17" r="3"/><path d="M5 17h5l3-6h4l2 6M13 11l-2-3H8M15 8h3"/>',
    '<circle cx="13" cy="4.5" r="1.6"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="18" r="3"/><path d="M12 7l-3 4 4 2 1 5M9 11l-3 2M6 18l3-5"/>',
    '<circle cx="14" cy="4" r="1.6"/><circle cx="5" cy="18" r="3"/><circle cx="19" cy="18" r="3"/><path d="M13 7l-2 4h5l2 4M16 11l3 2M5 18h6l2-5"/>',
    '<path d="M6 8h12v4H6zM12 12v9M9 21h6"/>',
    '<path d="M5 9h10M10 9V5M7 5h6M15 9a3 3 0 013 3v1M18 16c-1 1.5-1.5 2.2-1.5 3a1.5 1.5 0 003 0c0-.8-.5-1.5-1.5-3z"/>',
    '<path d="M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10"/>',
    '<path d="M3 12V4h8l10 10-8 8zM7.5 8.5h.01"/>',
  ]),
  study: bandSet([
    '<path d="M12 6c-2-1.5-5-2-9-2v14c4 0 7 .5 9 2 2-1.5 5-2 9-2V4c-4 0-7 .5-9 2zM12 6v14"/>',
    '<path d="M4 4h12v16H6a2 2 0 01-2-2zM16 8h4v10a2 2 0 01-2 2h-2M7 8h6M7 12h6M7 16h3"/>',
    '<path d="M5 5h14v10H5zM2 19h20l-2-4H4z"/>',
    '<path d="M6 3h8l5 5v13H6zM14 3v5h5M9 13h6M9 17h6"/>',
    '<path d="M2 9l10-5 10 5-10 5zM6 11v5c0 1.5 3 3 6 3s6-1.5 6-3v-5M22 9v6"/>',
    '<path d="M4 20l1-4L16 5l3 3L8 19zM14 7l3 3"/>',
  ]),
  validate: bandSet([
    '<path d="M12 3l8 3v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6zM8.5 12l2.5 2.5 4.5-5"/>',
    '<circle cx="12" cy="5" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><circle cx="12" cy="13" r="1.4"/><path d="M12 7l-6 9M12 7l6 9M7 18h10M12 7v5"/>',
    '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"/>',
    '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l3 3 5-6"/>',
    '<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/>',
  ]),
};

const ICON_SETS: { set: string; label: string }[] = [
  { set: 'create', label: 'Create' },
  { set: 'build', label: 'Build' },
  { set: 'trade', label: 'Buy, sell and deliver' },
  { set: 'study', label: 'Study' },
  { set: 'validate', label: 'Validate' },
];

// In-page anchors. Hash links would fight the hash router, so nav items
// scrollIntoView by element id instead.
const NAV_LINKS: { id: string; label: string }[] = [
  { id: 'ecosystem', label: 'Ecosystem' },
  { id: 'network-status', label: 'Network Status' },
  { id: 'developers', label: 'Developers' },
  { id: 'run-node', label: 'Run a Node' },
  { id: 'join', label: 'Join' },
];

// Ecosystem pillars — the four components of the Mallchain ecosystem.
const ECOSYSTEM = [
  {
    title: 'Mallchain Network',
    body: 'The underlying blockchain infrastructure powering transactions, digital assets and applications across the ecosystem.',
    color: '#FFC83D',
    link: 'Explore the network',
    to: 'network-status',
  },
  {
    title: 'Mallcoin (MLCNS)',
    body: 'A six-decimal ledger asset used in Mallchain economic activity. It is distinct from MALL, the native stake asset used for gas and marketplace escrow.',
    color: '#7d95ff',
    link: 'See live status',
    to: 'network-status',
  },
  {
    title: 'Mallpoints (MLPTS)',
    body: 'A platform point balance for eligible creator activities, with a configured peg. It is not a live market quote and does not pay automatic shopping rewards.',
    color: '#5CF2C0',
    link: 'See live status',
    to: 'network-status',
  },
  {
    title: 'The Market Place',
    body: 'A digital commerce platform connecting buyers, sellers, creators and other participants.',
    color: '#FF4A3D',
    link: 'Open the marketplace',
    to: '/marketplace',
  },
];

// "One Ecosystem. Multiple Opportunities." — what you can do.
const OPPORTUNITIES = [
  { title: 'Build on Mallchain', body: 'Create applications, websites, games and blockchain-powered projects.', color: '#FFC83D' },
  { title: 'Digital Wallets', body: 'Manage supported digital assets and blockchain transactions.', color: '#7d95ff' },
  { title: 'Digital Commerce', body: 'Browse the public catalog and use account-gated order and seller tools.', color: '#5CF2C0' },
  { title: 'Creator Economy', body: 'Connect creators, campaigns and eligible participation activities.', color: '#FF4A3D' },
  { title: 'Smart Contracts', body: 'Inspect custom-ABI WASM modules locally; browser deployment and execution are unavailable.', color: '#3D63FF' },
  { title: 'Digital Payments', body: 'Use supported wallet transfers; fiat routes depend on provider and production configuration.', color: '#FFC83D' },
];

// Infrastructure statements. `state` stays honest: only what genuinely runs
// today is claimed live; the rest is marked as in development.
const INFRA = [
  { title: 'Independent blockchain architecture', state: 'live', body: 'Mallchain runs its own network on Cosmos SDK with CometBFT consensus — independently verifiable, and you can run a node to check it yourself.' },
  { title: 'On-chain transactions', state: 'live', body: 'Signed wallet transfers and marketplace escrow actions are submitted to the chain. Check each transaction result and resulting state rather than treating a hash as success.' },
  { title: 'Digital wallet & payments', state: 'live', body: 'Create, import, send, receive and swap supported assets from the in-app wallet; node and provider availability still apply.' },
  { title: 'Connected marketplace', state: 'live', body: 'Browse the public catalog, then use an account for checkout, orders, listings and shop management. Checkout escrow uses MALL, not MLCNS or MLPTS.' },
  { title: 'Smart contract infrastructure', state: 'dev', body: 'The WASM lab inspects custom-ABI modules locally. Browser deployment and execution are unavailable, and no public SDK package is advertised.' },
  { title: 'Open node distribution', state: 'live', body: 'Bundle download routes and setup documentation are available; the download index reports which artifacts are present. Peer onboarding is operator-assisted until a stable public peer exists.' },
];

// Why Mallchain — the four principles.
const PRINCIPLES = [
  { title: 'Innovation', body: 'Making room for new digital ideas and technological possibilities.', color: '#FFC83D' },
  { title: 'Accessibility', body: 'Building digital experiences that are easier to understand and use.', color: '#7d95ff' },
  { title: 'Connectivity', body: 'Connecting applications, people and digital services.', color: '#5CF2C0' },
  { title: 'Development', body: 'Continuously expanding the capabilities of the ecosystem.', color: '#FF4A3D' },
];

// Node download targets — served by the backend under /downloads/node/.
const API_BASE = config.apiBaseUrl.replace(/\/$/, '');
const NODE_DOWNLOADS = [
  { label: 'Download Node Setup (x86_64)', href: `${API_BASE}/downloads/node/amd64.zip` },
  { label: 'Download Node Setup (arm64)', href: `${API_BASE}/downloads/node/arm64.zip` },
];
const NODE_DOCS_INDEX = `${API_BASE}/downloads/node/`;

// The signed Android package ships with the site (public/downloads/app/ via
// scripts/stage-app-downloads.mjs). The version is stamped at build time from
// package.json, which appVersion.test.ts keeps equal to the native shells'.
const ANDROID_APK_URL = '/downloads/app/mallchain-android.apk';

// Auto-contrast glyph color for a chip background (WCAG relative luminance)
function iconFg(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const l = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return l > 0.5 ? '#06070F' : '#FFFFFF';
}

function CyclingIcon({ setName, reducedMotion }: { setName: string; reducedMotion: boolean }) {
  const ref = useRef<HTMLAnchorElement>(null);
  const idxRef = useRef(0);
  const setLabel = ICON_SETS.find((i) => i.set === setName)?.label;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const set = IC[setName];
    if (!set) return;

    const apply = (spec: IconSpec) => {
      el.style.setProperty('--chip', spec.c);
      el.style.color = iconFg(spec.c);
      const label = spec.label || setLabel;
      if (label) {
        el.setAttribute('aria-label', label);
        el.setAttribute('title', label);
      }
    };
    const make = (spec: IconSpec, cls: string) => {
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('class', cls);
      svg.innerHTML = spec.d;
      return svg;
    };

    apply(set[0]);
    el.appendChild(make(set[0], 'in'));

    if (reducedMotion) return;

    const baseDelay = 2300 + ICON_SETS.findIndex((i) => i.set === setName) * 430;
    const id = setInterval(() => {
      const current = el.querySelector('svg');
      if (current) current.setAttribute('class', 'out');
      setTimeout(() => {
        idxRef.current = (idxRef.current + 1) % set.length;
        const spec = set[idxRef.current];
        apply(spec);
        el.replaceChildren(make(spec, 'in'));
      }, 260);
    }, baseDelay);

    return () => {
      clearInterval(id);
    };
  }, [setName, reducedMotion, setLabel]);

  return <a ref={ref} className="ico" aria-label={setLabel} title={setLabel} />;
}

// Renders text as per-letter spans (word-wrapped) for the type-in effect; `from` continues the index into a following element
function Lettered({ text, from = 0 }: { text: string; from?: number }) {
  const words = text.split(' ');
  let n = from;
  return (
    <>
      {words.map((word, wi) => (
        <React.Fragment key={wi}>
          <span className="wd">
            {[...word].map((ch) => {
              const i = n++;
              return (
                <span key={i} className="ltr" style={{ '--i': i } as React.CSSProperties}>
                  {ch}
                </span>
              );
            })}
          </span>
          {wi < words.length - 1 ? ' ' : null}
        </React.Fragment>
      ))}
    </>
  );
}

// Types the hero tagline letter by letter with human-irregular pauses and a
// blinking caret that disappears once the final full stop is revealed.
function Typewriter({ text }: { text: string }) {
  const [n, setN] = useState(0);
  const done = n >= text.length;

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setN(text.length);
      return;
    }
    if (done) return;
    const prev = text[n - 1];
    let d = n === 0 ? 700 : 34 + Math.random() * 58;
    if (prev === ',') d += 190;
    if (Math.random() < 0.08) d += 260;
    const t = window.setTimeout(() => setN(n + 1), d);
    return () => clearTimeout(t);
  }, [n, text, done]);

  return (
    <span className="tw">
      <span className="vh">{text}</span>
      <span aria-hidden="true">{text.slice(0, n)}</span>
      {!done && <span className="tw-caret" aria-hidden="true" />}
    </span>
  );
}

// ── Live network status ──────────────────────────────────────────────────
// Every row below the fixed product-status ones comes from ONE public
// endpoint, GET /api/blockchain/overview, polled on the shared interval in
// services/networkStatus.ts. Nothing here is a hardcoded number.
//
// The wording is the contract: "rate-limited", "the API answered 5xx", "the
// API is unreachable" and "the node is not producing blocks" are four
// different facts, and an earlier version of this table collapsed the first
// three into "UNREACHABLE" — which reported a healthy mainnet as an outage
// simply because too many visitors were watching it. These helpers keep the
// distinctions on purpose.

type PillTone = 'live' | 'soon' | 'dev' | 'warn';

interface StatusLine {
  pill: string;
  tone: PillTone;
  detail: React.ReactNode;
}

const CHECKING: StatusLine = { pill: 'Checking', tone: 'soon', detail: 'First status check in progress…' };

/**
 * Why the status feed itself has no answer. Returned for every row when there
 * is no overview to show, so one transport problem is described the same way
 * across the whole table instead of each row guessing at a cause.
 */
export function feedProblem(status: NetworkStatusState): StatusLine | null {
  const o = status.outcome;
  if (!o) return status.loading ? CHECKING : null;
  switch (o.kind) {
    case 'rate_limited':
      return {
        pill: 'Rate-limited',
        tone: 'warn',
        detail: status.retryAfterSeconds
          ? <>The public API is throttling this address — the feed retries automatically in <b>{status.retryAfterSeconds}s</b>. That is the request budget, not the network.</>
          : 'The public API was throttling this address; retrying now.',
      };
    case 'unreachable':
      return { pill: 'Unreachable', tone: 'warn', detail: 'Could not reach /api/blockchain/overview from this device.' };
    case 'server_error':
      return {
        pill: 'API error',
        tone: 'warn',
        detail: `GET /api/blockchain/overview answered ${o.status}${o.code ? ` (${o.code})` : ''}.`,
      };
    default:
      return null;
  }
}

/**
 * Appended to any row that is still displaying values from an earlier
 * successful poll while the latest attempt failed. The values are real, so
 * hiding them would be its own lie — but they must not look current, so the
 * note names both the age and the reason the feed stopped.
 */
function freshnessNote(status: NetworkStatusState): React.ReactNode {
  const o = status.outcome;
  if (!o || o.kind === 'ok' || !status.overview) return null;
  const reason = o.kind === 'rate_limited'
    ? (status.retryAfterSeconds ? `status feed rate-limited, retrying in ${status.retryAfterSeconds}s` : 'status feed rate-limited')
    : o.kind === 'unreachable'
      ? 'status feed unreachable'
      : `status feed erroring (${o.status})`;
  return <> · {reason} · last good check {new Date(status.overview.generatedAt).toLocaleTimeString()}</>;
}

/** The chain row: reachable-but-stalled must not read as either Live or Down. */
export function chainLine(status: NetworkStatusState): StatusLine {
  const ov = status.overview;
  if (!ov) return feedProblem(status) ?? CHECKING;
  const staleNote = freshnessNote(status);
  if (!ov.sources.chain.ok) {
    return feedProblem(status) ?? {
      pill: 'Down',
      tone: 'warn',
      detail: <>The node's REST endpoint is not answering{ov.chain.error ? ` (${ov.chain.error})` : ''}.</>,
    };
  }
  if (!ov.chain.producing) {
    return {
      pill: 'Stalled',
      tone: 'warn',
      detail: <>Reachable, but the last block is {ov.chain.blockAgeMs != null ? `${Math.round(ov.chain.blockAgeMs / 1000)}s` : 'too old'} old (stale threshold {Math.round((ov.chain.staleThresholdMs ?? 60000) / 1000)}s).{staleNote}</>,
    };
  }
  return {
    pill: 'Live',
    tone: 'live',
    detail: ov.chain.height != null
      ? <>Block height <b>#{ov.chain.height.toLocaleString()}</b>{ov.chain.nodeVersion ? ` · node ${ov.chain.nodeVersion}` : ''}{staleNote}</>
      : <>Responding, height unavailable.{staleNote}</>,
  };
}

export function blockTimeLine(status: NetworkStatusState): StatusLine {
  const ov = status.overview;
  if (!ov) return feedProblem(status) ?? CHECKING;
  if (!ov.sources.chain.ok) return feedProblem(status) ?? { pill: 'Down', tone: 'warn', detail: 'Block time needs the node to answer.' };
  return ov.chain.averageBlockTime != null
    ? { pill: 'Live', tone: 'live', detail: <>≈ {ov.chain.averageBlockTime.toFixed(2)}s, measured on-chain{freshnessNote(status)}</> }
    : { pill: 'Measuring', tone: 'soon', detail: <>Not enough blocks sampled yet{freshnessNote(status)}</> };
}

export function totalTxsLine(status: NetworkStatusState): StatusLine {
  const ov = status.overview;
  if (!ov) return feedProblem(status) ?? CHECKING;
  if (!ov.sources.chain.ok) return feedProblem(status) ?? { pill: 'Down', tone: 'warn', detail: 'The transaction index needs the node to answer.' };
  return ov.chain.totalTxs != null
    // Named for what it actually is. This node's CometBFT index answers with
    // `total_count` for its own query, which on a chain whose blocks are
    // mostly empty is far below the number of transactions ever executed —
    // calling it "total transactions" would understate the network in one
    // direction and misrepresent the source in the other.
    ? { pill: 'Live', tone: 'live', detail: <>{ov.chain.totalTxs.toLocaleString()} transactions in this node&apos;s tx index{freshnessNote(status)}</> }
    : { pill: 'Unavailable', tone: 'soon', detail: <>The node exposes no transaction index, so no total is claimed.{freshnessNote(status)}</> };
}

export function explorerLine(status: NetworkStatusState): StatusLine {
  const ov = status.overview;
  if (!ov) return feedProblem(status) ?? CHECKING;
  if (ov.explorer.ok) {
    return { pill: 'Live', tone: 'live', detail: <>{ov.explorer.recentBlockCount} recent blocks read from the explorer feed{freshnessNote(status)}</> };
  }
  const problem = feedProblem(status);
  if (problem) return problem;
  return {
    pill: 'Not responding',
    tone: 'warn',
    detail: <>The explorer feed returned no blocks{ov.explorer.error ? ` (${ov.explorer.error})` : ''} — blocks remain verifiable on-chain.</>,
  };
}

/**
 * The price row distinguishes three things the old table merged: a price read
 * from the on-chain market, a configured fallback standing in for one, and no
 * answer at all. A fallback is never labelled "Live" and its number is not
 * shown, because displaying an unverified rate as the network price is the
 * same mistake as a hardcoded figure.
 */
export function priceLine(status: NetworkStatusState): StatusLine {
  const ov = status.overview;
  if (!ov) return feedProblem(status) ?? CHECKING;
  if (ov.price.ok && ov.price.midKes != null) {
    return {
      pill: 'Live',
      tone: 'live',
      detail: <><span className="rate">1 MLCNS ≈ KSh {ov.price.midKes.toFixed(2)}</span> — read from the on-chain market{freshnessNote(status)}</>,
    };
  }
  const problem = feedProblem(status);
  if (problem) return problem;
  if (ov.price.source === 'fallback') {
    return { pill: 'Unverified', tone: 'warn', detail: <>The on-chain market feed is not answering, so no price is displayed rather than a configured guess.{freshnessNote(status)}</> };
  }
  return { pill: 'Unavailable', tone: 'warn', detail: <>Market price feed is not responding.{freshnessNote(status)}</> };
}

/**
 * The one line above the table. Says which of the four situations the feed is
 * in, and when a previous good check exists it is shown as stale rather than
 * thrown away — a visitor who arrives during a cool-down still sees the last
 * real height, labelled with when it was read.
 */
export function statusHead(status: NetworkStatusState): React.ReactNode {
  const o = status.outcome;
  if (!o) return status.loading ? 'Checking the network…' : 'Preparing the status feed…';
  if (o.kind === 'rate_limited') {
    return status.retryAfterSeconds
      ? <>Status feed rate-limited — retrying in {status.retryAfterSeconds}s. This is the request budget, not the network.</>
      : 'Status feed rate-limited — retrying now.';
  }
  if (o.kind === 'unreachable') return 'API unreachable right now — retry below.';
  if (o.kind === 'server_error') return `Status API returned ${o.status}${o.code ? ` (${o.code})` : ''} — retry below.`;
  const chain = o.overview.chain;
  if (!chain.reachable) return 'The API is answering, but the blockchain node is not.';
  return <>Live from <b>{chain.chainId ?? 'mallchain'}</b>{chain.moniker && chain.moniker !== 'unknown' ? ` · node ${chain.moniker}` : ''}</>;
}

function Pill({ tone, children }: { tone: PillTone; children: React.ReactNode }) {
  return <span className={`pill ${tone}`}>{children}</span>;
}

function StatusRow({ label, line }: { label: string; line: StatusLine }) {
  return (
    <tr>
      <td className="svc">{label}</td>
      <td><Pill tone={line.tone}>{line.pill}</Pill></td>
      <td className="det">{line.detail}</td>
    </tr>
  );
}

export default function Landing({ navigate }: LandingProps) {
  useStoreVersion();

  const st = store.state;
  const price = useLivePrice();
  const status = useNetworkStatus();
  const pwa = usePwaState();
  const os = platform.os;

  const [doorOpen, setDoorOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  // The last good overview, whether or not the latest poll succeeded — rows
  // that can be labelled "as of <time>" beat blanking the table during a
  // cool-down, and the outcome field says which one it is.
  const live = status.outcome?.kind === 'ok' ? status.outcome.overview : status.overview;
  const chainLineView = chainLine(status);

  const ringRef = useRef<HTMLDivElement>(null);
  const pupilRef = useRef<SVGGElement>(null);
  const bandsRef = useRef<SVGCircleElement[]>([]);
  const scrollLayersRef = useRef<SVGGElement[]>([]);

  const reducedMotion = typeof window !== 'undefined'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;

  const goTo = useCallback((path: string) => {
    navigate(path);
  }, [navigate]);

  const goSignup = useCallback(() => {
    navigate('/auth?mode=register');
  }, [navigate]);

  const goLogin = useCallback(() => {
    navigate('/auth?mode=login');
  }, [navigate]);

  const scrollToSection = useCallback((id: string) => {
    setMenuOpen(false);
    document.getElementById(id)?.scrollIntoView({
      behavior: reducedMotion ? 'auto' : 'smooth',
      block: 'start',
    });
  }, [reducedMotion]);

  // Scroll reveal via IntersectionObserver
  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.1 },
    );
    // roles tiles have their own staged observers so they appear one after another
    document.querySelectorAll('.landing-page .rv').forEach((el) => {
      if (!el.closest('.roles')) io.observe(el);
    });
    return () => io.disconnect();
  }, []);

  // Roles tiles reveal sequentially: each tile triggers a step higher up the viewport
  useEffect(() => {
    const tiles = Array.from(document.querySelectorAll('.landing-page .roles .tile'));
    const observers = tiles.map((el, i) => {
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((e) => {
            if (e.isIntersecting) {
              e.target.classList.add('in');
              io.unobserve(e.target);
            }
          });
        },
        { threshold: 0.1, rootMargin: `0px 0px -${8 + i * 5}% 0px` },
      );
      io.observe(el);
      return io;
    });
    return () => observers.forEach((io) => io.disconnect());
  }, []);

  // Live network status is owned by services/networkStatus.ts (one shared
  // 30s poll for the whole tab). The refresh button re-runs that same poll.

  // Ring parallax + pupil pointer tracking (disabled on mobile to prevent Android compositor flicker)
  useEffect(() => {
    if (reducedMotion) return;
    if (window.matchMedia('(max-width: 768px)').matches) return;

    const ring = ringRef.current;
    const pupil = pupilRef.current;
    const scs = scrollLayersRef.current;
    if (!ring || !pupil || scs.length === 0) return;

    let cur = window.scrollY;
    let raf = 0;
    let px = 0;
    let py = 0;
    let vl = 0;
    let pop = 0;

    function updatePupil() {
      pupil!.style.transform = `translate(${px * 16}px, ${py * 16 + vl}px)`;
      pupil!.style.opacity = pop.toFixed(2);
    }

    function tick() {
      const y = window.scrollY;
      const h = Math.max(1, document.body.scrollHeight - window.innerHeight);
      cur += (y - cur) * 0.07;
      const pc = Math.min(1, cur / h);
      vl = Math.max(-26, Math.min(26, (y - cur) * 0.5));
      // pupil hides while the hero tagline overlaps the eye (scrollY < ~160)
      pop = Math.min(1, Math.max(0, (y - 60) / 100));

      scs.forEach((g) => {
        const k = parseFloat(g.dataset.k || '0');
        g.style.transform = `rotate(${(cur * k * 0.1).toFixed(2)}deg)`;
      });

      const size = ring!.offsetHeight;
      // 0.476 mirrors .landing-ring's CSS top (hero tagline center); center-anchored
      const rise = window.innerHeight * (0.5 - 0.476);
      ring!.style.transform = `translate(-50%, ${(-size / 2 + rise * pc).toFixed(1)}px) scale(${(1 + pc * 1.2).toFixed(3)})`;
      // Fade the hero art out as the reader moves into the content sections.
      ring!.style.opacity = Math.max(0, 0.24 - pc * 0.55).toFixed(2);
      updatePupil();

      raf = Math.abs(y - cur) > 0.2 ? requestAnimationFrame(tick) : 0;
    }

    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(tick);
    };

    const onPointer = (e: PointerEvent) => {
      px = (e.clientX / window.innerWidth - 0.5) * 2;
      py = (e.clientY / window.innerHeight - 0.5) * 2;
      updatePupil();
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pointermove', onPointer, { passive: true });
    updatePupil();

    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('pointermove', onPointer);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [reducedMotion]);

  const setScrollRef = (idx: number) => (el: SVGGElement | null) => {
    if (el) scrollLayersRef.current[idx] = el;
  };

  const setBandRef = (idx: number) => (el: SVGCircleElement | null) => {
    if (el) bandsRef.current[idx] = el;
  };

  return (
    <div className="landing-page">
      <div className="landing-ambient" aria-hidden="true">
        <div className="landing-blob a" />
        <div className="landing-blob b" />
      </div>

      {/* Animated ring */}
      <div className="landing-ring" ref={ringRef} aria-hidden="true">
        <svg viewBox="0 0 400 400">
          <defs>
            <path id="l-tp" d="M200,200 m0,-182 a182,182 0 1,1 0,364 a182,182 0 1,1 0,-364" />
          </defs>
          <g className="sc" data-k="0.5" ref={setScrollRef(0)}>
            <g className="s5">
              <text>
                <textPath href="#l-tp">BUY IT · SELL IT · BUILD IT · STUDY IT · BUY IT · SELL IT · BUILD IT · STUDY IT · BUY IT · SELL IT · BUILD IT · STUDY IT ·</textPath>
              </text>
            </g>
          </g>
          <g className="sc" data-k="1" ref={setScrollRef(1)}>
            <g className="s1">
              <circle ref={setBandRef(0)} className="bd" data-b="0" cx="200" cy="200" r="152" fill="none" stroke="#FFC83D" strokeWidth="22" strokeDasharray="64 10 16 10" />
            </g>
          </g>
          <g className="sc" data-k="-1.5" ref={setScrollRef(2)}>
            <g className="s2">
              <circle ref={setBandRef(1)} className="bd" data-b="1" cx="200" cy="200" r="126" fill="none" stroke="#FF4A3D" strokeWidth="17" strokeDasharray="34 14 9 14" />
            </g>
          </g>
          <g className="sc" data-k="2.2" ref={setScrollRef(3)}>
            <g className="s3">
              <circle ref={setBandRef(2)} className="bd" data-b="2" cx="200" cy="200" r="104" fill="none" stroke="#3D63FF" strokeWidth="15" strokeDasharray="22 8" />
            </g>
          </g>
          <g className="sc" data-k="-3" ref={setScrollRef(4)}>
            <g className="s4">
              <circle ref={setBandRef(3)} className="bd" data-b="3" cx="200" cy="200" r="84" fill="none" stroke="#5CF2C0" strokeWidth="10" strokeDasharray="10 7 3 7" />
            </g>
          </g>
          <circle cx="200" cy="200" r="66" fill="#f6f3ec" stroke="#a86204" strokeWidth="2" strokeOpacity="0.5" opacity="0.9" />
          <g ref={pupilRef as React.Ref<SVGGElement>}>
            <circle cx="200" cy="200" r="15" fill="#a86204" />
            <circle cx="222" cy="222" r="5" fill="#ffffff" />
          </g>
        </svg>
      </div>

      {/* Nav */}
      <nav className={menuOpen ? 'menu-open' : ''}>
        <div className="landing-nav-wrap">
          <div className="landing-nav-inner">
            <div className="landing-brand">
              <div className="landing-logo" onClick={() => goTo('/landing')}>
                <img src="/mallchain.svg" alt="Mallchain" className="landing-logo-mark" />
                Mallchain
              </div>
              <ThemeToggle />
            </div>
            <div className="landing-nav-links">
              {NAV_LINKS.map((l) => (
                <button key={l.id} className="lk" onClick={() => scrollToSection(l.id)}>
                  {l.label}
                </button>
              ))}
            </div>
            <div className="landing-nav-actions">
              {st.user.authed ? (
                <button className="bt" onClick={() => goTo('/')}>Open dashboard</button>
              ) : (
                <>
                  <button className="bt g" onClick={goLogin}>Launch App</button>
                  <button className="bt" onClick={goSignup}>Create account</button>
                </>
              )}
            </div>
            <button
              className="landing-nav-toggle"
              onClick={() => setMenuOpen((v) => !v)}
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={menuOpen}
            >
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                {menuOpen ? (
                  <path d="M6 6l12 12M18 6L6 18" />
                ) : (
                  <path d="M4 7h16M4 12h16M4 17h16" />
                )}
              </svg>
            </button>
          </div>
        </div>
        {menuOpen && (
          <div className="landing-mobile-menu">
            {NAV_LINKS.map((l) => (
              <button key={l.id} className="lk" onClick={() => scrollToSection(l.id)}>
                {l.label}
              </button>
            ))}
            <div className="landing-mobile-actions">
              {st.user.authed ? (
                <button className="bt" onClick={() => { setMenuOpen(false); goTo('/'); }}>Open dashboard</button>
              ) : (
                <>
                  <button className="bt" onClick={() => { setMenuOpen(false); goSignup(); }}>Create account</button>
                  <button className="bt g" onClick={() => { setMenuOpen(false); goLogin(); }}>Launch App</button>
                </>
              )}
            </div>
          </div>
        )}
      </nav>

      <main>
        {/* Hero */}
        <header className="hero">
          <p className="hero-eyebrow rv">Mallchain <span aria-hidden="true">·</span> Blockchain Ecosystem</p>
          <h1 className="hero-title rv">
            Build Beyond Limits. <em>Power the Future.</em>
          </h1>
          <p className="sub"><Typewriter text="One Network. Endless Possibilities." /></p>
          <div className="cta">
            <button className="bt" onClick={() => scrollToSection('ecosystem')}>
              Explore the Mallchain ecosystem <span aria-hidden="true">&rarr;</span>
            </button>
            {st.user.authed ? (
              <button className="bt g" onClick={() => goTo('/')}>Open dashboard</button>
            ) : (
              <button className="bt g" onClick={goSignup}>Create account</button>
            )}
            <button className="bt g" onClick={() => scrollToSection('apps')}>Get the app</button>
          </div>
          <div className="cue">
            <svg width="16" height="24" viewBox="0 0 16 24" fill="none" strokeLinecap="round" strokeLinejoin="round">
              <line x1="8" y1="0" x2="8" y2="20" stroke="rgba(180,180,180,0.4)" strokeWidth="1" />
              <path d="M3 16l5 5 5-5" stroke="rgba(180,180,180,0.4)" strokeWidth="1" fill="none" />
            </svg>
          </div>
        </header>

        {/* Intro */}
        <section id="about">
          <div className="w">
            <p className="eyebrow rv">Introducing Mallchain</p>
            <h2 className="rv">A blockchain built for more than transactions.</h2>
            <p className="lead rv">
              Mallchain is an independent blockchain ecosystem designed to power digital commerce,
              decentralized applications, payments and a new generation of digital opportunities.
            </p>
            <p className="lead rv">
              From blockchain-powered payments and digital assets to decentralized applications and
              digital commerce, Mallchain provides the foundation for building, connecting and
              exchanging value.
            </p>
            <div className="stmts rv">
              <span>Independent network</span>
              <span>Shared digital economy</span>
              <span>Documented node software</span>
            </div>
          </div>
        </section>

        {/* Ecosystem */}
        <section id="ecosystem">
          <div className="w">
            <p className="eyebrow rv">The Ecosystem</p>
            <h2 className="rv">One network. Multiple possibilities.</h2>
            <p className="lead rv">Discover the core components that make up the Mallchain digital ecosystem.</p>
            <div className="roles">
              {ECOSYSTEM.map((c, idx) => (
                <a
                  key={c.title}
                  className="tile rv"
                  style={{ '--c': c.color, '--rv-delay': `${idx * 0.05}s` } as React.CSSProperties}
                  onClick={(e) => {
                    e.preventDefault();
                    if (c.to.startsWith('/')) goTo(c.to);
                    else scrollToSection(c.to);
                  }}
                >
                  <em />
                  <h3>{c.title}</h3>
                  <p>{c.body}</p>
                  {c.title.startsWith('Mallcoin') && !price.loading && !price.error && price.midKes != null && (
                    <p className="tile-live">
                      On-chain algorithmic rate: <span className="rate">1 MLCNS ≈ KSh {price.midKes.toFixed(2)}</span>
                    </p>
                  )}
                  {c.title.startsWith('Mallpoints') && !price.loading && !price.error && price.pointPriceKes != null && (
                    <p className="tile-live">
                      Configured platform peg: <span className="rate">1 MLPTS ≈ KSh {price.pointPriceKes.toFixed(2)}</span> — not a live market quote
                    </p>
                  )}
                  <span className="go">{c.link} &rarr;</span>
                </a>
              ))}
            </div>
          </div>
        </section>

        {/* Buyer and merchant value */}
        <section id="commerce">
          <div className="w commerce-layout rv">
            <div className="commerce-intro">
              <p className="eyebrow">Everyday commerce</p>
              <h2>Browse freely. Trade with the details in view.</h2>
              <p className="lead">
                The catalog and public shops are readable without an account. Sign in only when you want
                to check out, manage an order, publish a listing or run a shop.
              </p>
              <button className="bt" onClick={() => goTo('/marketplace')}>
                Browse the marketplace <span aria-hidden="true">&rarr;</span>
              </button>
            </div>
            <div className="commerce-sides">
              <article>
                <h3>For shoppers</h3>
                <p>
                  Review product images, seller and shop details, delivery terms and the token total before
                  ordering. Checkout locks MALL in one on-chain escrow per seller; network gas is separate,
                  and release is manual rather than automatic after a timer.
                </p>
              </article>
              <article>
                <h3>For merchants</h3>
                <p>
                  Publish listings, manage shop information and track orders in one workspace. Blockchain
                  records provide transaction references, while the off-chain service handles catalog
                  discovery and order coordination. No automatic purchase rewards or merchant fee discount
                  is currently advertised.
                </p>
              </article>
              <article>
                <h3>Fiat on-ramps &amp; cash-out</h3>
                <p>
                  M-Pesa routes exist, but production MLCNS purchase crediting and MLPTS conversion are
                  blocked by a development-only helper in the source reviewed on 28 November 2026. A phone
                  prompt is not proof of settlement, and no direct MLPTS-to-KES redemption is advertised.
                </p>
                <a className="lk inline" href="#/tokenomics">Read the current payment limitations</a>
              </article>
            </div>
          </div>
        </section>

        {/* Opportunities */}
        <section id="opportunities">
          <div className="w">
            <p className="eyebrow rv">What you can do</p>
            <h2 className="rv">One ecosystem. Multiple opportunities.</h2>
            <p className="lead rv">Explore the capabilities and experiences Mallchain is designed to support.</p>
            <div className="three">
              {OPPORTUNITIES.map((o, idx) => (
                <div
                  key={o.title}
                  className="t rv"
                  style={{ '--c': o.color, '--rv-delay': `${idx * 0.08}s` } as React.CSSProperties}
                >
                  <em />
                  <h3><Lettered text={o.title} /></h3>
                  <p><Lettered text={o.body} from={o.title.length} /></p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Infrastructure */}
        <section id="network">
          <div className="w">
            <p className="eyebrow rv">The Technology</p>
            <h2 className="rv">Infrastructure designed for the digital economy.</h2>
            <p className="lead rv">
              Mallchain is being developed as an independent blockchain network intended to support
              digital transactions, programmable applications and an expanding developer ecosystem.
              The statements below reflect what runs today — anything still being built is marked as
              in development.
            </p>
            <div className="steps">
              {INFRA.map((f, idx) => (
                <div
                  key={f.title}
                  className="step rv"
                  style={{ '--rv-delay': `${idx * 0.09}s` } as React.CSSProperties}
                >
                  <b>{idx + 1}</b>
                  <h3><span className={`pill ${f.state === 'live' ? 'live' : 'dev'}`}>{f.state === 'live' ? 'Live' : 'In development'}</span> {f.title}</h3>
                  <p>{f.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Why Mallchain */}
        <section id="why">
          <div className="w">
            <p className="eyebrow rv">Our Foundation</p>
            <h2 className="rv">Why Mallchain?</h2>
            <p className="lead rv">More than a blockchain — a growing digital ecosystem built around innovation and connectivity.</p>
            <div className="three">
              {PRINCIPLES.map((p, idx) => (
                <div
                  key={p.title}
                  className="t rv"
                  style={
                    {
                      '--c': p.color,
                      '--rv-delay': `${idx * 0.12}s`,
                      '--rv-tx': idx === 0 ? '-48px' : idx === 3 ? '48px' : '0px',
                    } as React.CSSProperties
                  }
                >
                  <em />
                  <h3><Lettered text={p.title} /></h3>
                  <p><Lettered text={p.body} from={p.title.length} /></p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Developers */}
        <section id="developers">
          <div className="w">
            <div className="devbox rv">
              <p className="eyebrow">For developers &amp; builders</p>
              <h2>Your ideas. Your applications. <em>Your network.</em></h2>
              <p className="fin-lead">
                Run the node software, inspect custom-ABI WASM modules locally and read the chain-query
                documentation. Browser contract deployment and execution are unavailable, and no public SDK
                package or canonical source repository is currently advertised.
              </p>
              <div className="cta">
                <button className="bt" onClick={() => goTo('/devhub')}>
                  Open the Developer Hub <span aria-hidden="true">&rarr;</span>
                </button>
                <a className="bt g" href={NODE_DOCS_INDEX} target="_blank" rel="noreferrer">Node documentation</a>
              </div>
            </div>
          </div>
        </section>

        {/* Run a node */}
        <section id="run-node">
          <div className="w">
            <div className="landing-node rv">
              <p className="eyebrow">Independence you can verify</p>
              <h2>Run a node. Verify the chain yourself.</h2>
              <p className="lead">
                Mallchain is not a black box. Download a packaged node setup, run it and independently
                validate the chain — compare block heights and app hashes with any other node. The current
                reference node has no stable public peer address, so first-time peer onboarding is
                operator-assisted; a publicly reachable seed node is still needed for self-service joining.
              </p>
              <div className="cta">
                {NODE_DOWNLOADS.map((d) => (
                  <a key={d.href} className="bt" href={d.href} target="_blank" rel="noreferrer">
                    {d.label} <span aria-hidden="true">&darr;</span>
                  </a>
                ))}
                <a className="bt g" href={NODE_DOCS_INDEX} target="_blank" rel="noreferrer">Docs index</a>
              </div>
              <p className="note">
                Each bundle includes setup documentation and SHA256 checksums. The download index reports
                which artifacts are currently present; a missing bundle can return 404. Genesis is captured
                from the running chain when the builder can reach it, otherwise the committed copy is used.
                A step-by-step in-app guide lives under <button className="lk inline" onClick={() => goTo('/run-node')}>Run a Node</button>.
              </p>
            </div>
          </div>
        </section>

        {/* Get the app */}
        <section id="apps">
          <div className="w">
            <p className="eyebrow rv">Install it, don't bookmark it</p>
            <h2 className="rv">Mallchain on your device.</h2>
            <p className="lead rv">
              The same account, wallet, marketplace and Mines on every screen. Install once and the
              app opens full screen, keeps you signed in the way the website does, and picks up new
              builds from this domain — no store account needed.
            </p>
            <div className="apps rv">
              <article className={`app-card${os === 'android' ? ' mine' : ''}`}>
                <div className="app-head">
                  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="currentColor">
                    <path d="M17.6 9.5l1.9-3.3a.4.4 0 00-.7-.4l-1.9 3.4A11.6 11.6 0 0012 8.4c-1.8 0-3.5.3-4.9.8L5.2 5.8a.4.4 0 00-.7.4l1.9 3.3A8.4 8.4 0 002 16.3h20a8.4 8.4 0 00-4.4-6.8zM7.5 13.6a1 1 0 110-2 1 1 0 010 2zm9 0a1 1 0 110-2 1 1 0 010 2z" />
                  </svg>
                  <h3>Android</h3>
                  {os === 'android' && <span className="app-tag">This device</span>}
                </div>
                <p>
                  Download the signed app package. Android asks once to allow installs from your
                  browser; after that it installs and launches like any other app.
                </p>
                <ul className="app-facts">
                  <li>Version {APP_VERSION}</li>
                  <li>Android 6.0 or newer</li>
                  <li>Signed release build</li>
                </ul>
                <div className="app-actions">
                  <a className="bt" href={ANDROID_APK_URL} download>
                    Download the APK <span aria-hidden="true">&darr;</span>
                  </a>
                  {pwa.canInstall && (
                    <button className="bt g" onClick={() => { void promptInstall(); }}>
                      Install with Chrome
                    </button>
                  )}
                </div>
                <p className="app-note">
                  No file needed? Chrome can also install the web app from the address bar.
                </p>
              </article>

              <article className={`app-card${os === 'ios' ? ' mine' : ''}`}>
                <div className="app-head">
                  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="currentColor">
                    <path d="M16.4 12.9c0-2.2 1.8-3.3 1.9-3.4-1-1.5-2.6-1.7-3.2-1.7-1.4-.1-2.7.8-3.4.8-.7 0-1.8-.8-2.9-.8-1.5 0-2.9.9-3.7 2.2-1.6 2.7-.4 6.7 1.1 8.9.7 1.1 1.6 2.3 2.8 2.2 1.1 0 1.5-.7 2.9-.7 1.3 0 1.7.7 2.9.7 1.2 0 2-1.1 2.7-2.2.9-1.3 1.2-2.5 1.2-2.6-.1 0-2.3-.9-2.3-3.4zM14.3 6.3c.6-.7 1-1.7.9-2.7-.9 0-2 .6-2.6 1.3-.6.6-1 1.6-.9 2.6 1 .1 2-.5 2.6-1.2z" />
                  </svg>
                  <h3>iPhone &amp; iPad</h3>
                  {os === 'ios' && <span className="app-tag">This device</span>}
                </div>
                <p>Installs from Safari in three steps — the app then runs full screen with its own icon.</p>
                <ol className="app-steps">
                  <li>Open this site in Safari.</li>
                  <li>Tap Share, then <b>Add to Home Screen</b>.</li>
                  <li>Open Mallchain from your Home Screen.</li>
                </ol>
                <p className="app-note">
                  An App Store listing is not published yet; the Home Screen app is the same product.
                </p>
              </article>

              <article className={`app-card${os === 'windows' || os === 'macos' || os === 'linux' ? ' mine' : ''}`}>
                <div className="app-head">
                  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="currentColor">
                    <rect x="2" y="4" width="20" height="13" rx="2" />
                    <path d="M8 20h8v-1.5H8z" />
                  </svg>
                  <h3>Windows, macOS &amp; Linux</h3>
                  {(os === 'windows' || os === 'macos' || os === 'linux') && (
                    <span className="app-tag">This device</span>
                  )}
                </div>
                <p>
                  Install from Chrome or Edge: Mallchain opens in its own window and appears in your
                  app list beside your other desktop applications.
                </p>
                {pwa.installed ? (
                  <p className="app-note">This copy is already running as an installed app.</p>
                ) : pwa.canInstall ? (
                  <div className="app-actions">
                    <button className="bt" onClick={() => { void promptInstall(); }}>
                      Install on this computer
                    </button>
                  </div>
                ) : (
                  <p className="app-note">
                    Use the install icon in your browser's address bar — the app is installable here.
                  </p>
                )}
              </article>
            </div>
            <p className="note">
              The Android APK is the only direct file download today. iOS installs through Safari's
              Add to Home Screen, and the desktop app installs from the browser with no installer
              file. Every version runs the same live product at mallchain.network, with the same
              account, wallet and data.
            </p>
          </div>
        </section>

        {/* Live network status */}
        <section id="network-status">
          <div className="w">
            <p className="eyebrow rv">Transparency &amp; reliability</p>
            <h2 className="rv">Network &amp; ecosystem status.</h2>
            <p className="lead rv">
              Chain metrics below are fetched live from Mallchain's public API every 30 seconds, from
              one aggregated status endpoint. When a feed cannot answer, the row says which feed and
              why — a throttled request, an API error, a lost connection, or a stalled node —
              instead of showing a made-up number or treating a busy request budget as an outage.
            </p>
            <div className="status-wrap rv">
              <div className="status-head">
                <span>{statusHead(status)}</span>
              </div>
              <div className="status-scroll">
                <table className="status">
                  <thead>
                    <tr>
                      <th scope="col">Service</th>
                      <th scope="col">Status</th>
                      <th scope="col">Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    <StatusRow label="Mallchain Network" line={chainLineView} />
                    <StatusRow label="Block time" line={blockTimeLine(status)} />
                    <StatusRow label="Transaction index" line={totalTxsLine(status)} />
                    <StatusRow label="Blockchain Explorer" line={explorerLine(status)} />
                    <tr>
                      <td className="svc">Mallchain Wallet</td>
                      <td><Pill tone="live">App feature</Pill></td>
                      <td className="det">Sign in to create or import a wallet and submit supported transactions; node availability still applies</td>
                    </tr>
                    <tr>
                      <td className="svc">The Market Place</td>
                      <td><Pill tone="live">Public catalog</Pill></td>
                      <td className="det">Browse listings and shops without an account; checkout, orders and seller tools require sign-in</td>
                    </tr>
                    <StatusRow label="Mallcoin (MLCNS) price" line={priceLine(status)} />
                    <tr>
                      <td className="svc">Smart contracts / SDKs</td>
                      <td><Pill tone="dev">In development</Pill></td>
                      <td className="det">Local WASM inspection only; browser deployment and execution unavailable; no public SDK advertised</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div className="status-foot">
                <span>
                  {live
                    ? <>Last checked {new Date(live.generatedAt).toLocaleTimeString()} · single status request every 30s{live.fromCache ? ' · served from the shared status cache' : ''}</>
                    : 'First check in progress…'}
                  {status.retryAfterSeconds
                    ? <> · new status request automatically in {status.retryAfterSeconds}s</>
                    : null}
                </span>
                <button
                  className="status-refresh"
                  onClick={() => { void status.reload(); }}
                  disabled={status.loading && status.overview === null}
                >
                  {status.retryAfterSeconds ? `Retry in ${status.retryAfterSeconds}s` : 'Refresh now'}
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Quote + cycling icons */}
        <section>
          <div className="w">
            <p className="say rv">
              The network grows when people <b>use</b> it, <u>build</u> on it and <i>learn</i> from it.
            </p>
            <div className="ics rv" role="group" aria-label="Ways to take part">
              {ICON_SETS.map(({ set }) => (
                <CyclingIcon key={set} setName={set} reducedMotion={reducedMotion} />
              ))}
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className="fin" id="join">
          <p className="eyebrow rv">The future is connected</p>
          <h2 className="rv">The next generation of digital possibilities starts here.</h2>
          <p className="fin-lead rv">Discover the network. Explore the ecosystem. Become part of what we're building.</p>
          <div className="cta rv">
            <button className="bt" onClick={goSignup}>
              Join the Mallchain Ecosystem <span aria-hidden="true">&rarr;</span>
            </button>
            {st.user.authed && (
              <button className="bt g" onClick={() => goTo('/')}>Open dashboard</button>
            )}
          </div>
          <p className="fin-motto rv">Build. Connect. Participate. Innovate.</p>
        </section>

        {/* Footer */}
        <footer className="foot">
          <div className="foot-grid">
            <div className="foot-brand">
              <div className="landing-logo" onClick={() => goTo('/landing')}>
                <img src="/mallchain.svg" alt="Mallchain" className="landing-logo-mark" />
                Mallchain
              </div>
              <p>
                Mallchain is an independent blockchain ecosystem focused on digital commerce,
                blockchain infrastructure, programmable applications and connected digital
                experiences. One Network. Endless Possibilities.
              </p>
            </div>
            <div className="foot-col">
              <h4>Ecosystem</h4>
              <button className="lk" onClick={() => scrollToSection('ecosystem')}>Mallchain Network</button>
              <button className="lk" onClick={() => scrollToSection('ecosystem')}>Mallcoin (MLCNS)</button>
              <button className="lk" onClick={() => scrollToSection('ecosystem')}>Mallpoints (MLPTS)</button>
              <button className="lk" onClick={() => goTo('/marketplace')}>The Market Place</button>
            </div>
            <div className="foot-col">
              <h4>Resources</h4>
              <button className="lk" onClick={() => scrollToSection('developers')}>Developers</button>
              <a className="lk" href="#/docs">Documentation</a>
              <button className="lk" onClick={() => goTo('/run-node')}>Run a Node</button>
              <a className="lk" href={NODE_DOCS_INDEX} target="_blank" rel="noreferrer">Node downloads</a>
              <button className="lk" onClick={() => scrollToSection('apps')}>Get the app</button>
              <button className="lk" onClick={() => goTo('/explorer')}>Network Explorer</button>
              <button className="lk" onClick={() => scrollToSection('network-status')}>Network Status</button>
            </div>
            <div className="foot-col">
              <h4>Company &amp; trust</h4>
              <button className="lk" onClick={() => scrollToSection('about')}>About Mallchain</button>
              <button className="lk" onClick={() => goTo('/help')}>Help Center</button>
              <a className="lk" href="#/terms">Terms of Service</a>
              <a className="lk" href="#/privacy">Privacy Policy</a>
              <a className="lk" href="#/tokenomics">Tokenomics &amp; Value Flows</a>
              <a className="lk" href="#/security-audit">Security &amp; Disclosure</a>
              <button className="lk" onClick={() => goTo('/dmca')}>DMCA / Risk Disclosures</button>
              <button className="lk" onClick={goLogin}>Launch App</button>
            </div>
          </div>
          <p className="foot-risk">
            Digital assets carry risk and their value can go down as well as up. Nothing on this
            page is financial advice, and no outcome or return is guaranteed. Read the public Terms,
            Privacy, Tokenomics and Security &amp; Disclosure pages before using wallet, marketplace or
            payment features.
          </p>
          <div className="foot-bottom">
            <span>© {new Date().getFullYear()} Mallchain. All rights reserved.</span>
            <span>Build. Connect. Participate. Innovate.</span>
          </div>
        </footer>
      </main>

      {/* Interactive door */}
      <div
        className={`landing-door ${doorOpen ? 'open' : ''}`}
        onClick={() => setDoorOpen((v) => !v)}
        role="button"
        tabIndex={0}
        aria-label={doorOpen ? 'Close door' : 'Open door to enter'}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setDoorOpen((v) => !v); } }}
      >
        <div className="door-frame">
          <div className="door-panel">
            <div className="door-handle" />
          </div>
          <div className="door-interior">
            <button className="bt" onClick={(e) => { e.stopPropagation(); goSignup(); }}>Sign up</button>
            <button className="bt g" onClick={(e) => { e.stopPropagation(); goLogin(); }}>Login</button>
          </div>
        </div>
      </div>
    </div>
  );
}
