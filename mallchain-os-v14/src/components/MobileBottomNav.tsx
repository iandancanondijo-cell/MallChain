import { Home, Menu, Pickaxe, ShoppingBag, Wallet } from 'lucide-react';
import { triggerHaptic } from '../services/platform';

interface MobileBottomNavProps {
  path: string;
  moreOpen: boolean;
  onOpenMore: () => void;
}

const DESTINATIONS = [
  { label: 'Home', path: '/', icon: Home },
  { label: 'Wallet', path: '/wallet', icon: Wallet },
  { label: 'Market', path: '/marketplace', icon: ShoppingBag },
  { label: 'Mines', path: '/mines', icon: Pickaxe },
] as const;

/** Thumb-first primary navigation; the complete map remains in the drawer. */
export default function MobileBottomNav({ path, moreOpen, onOpenMore }: MobileBottomNavProps) {
  const cleanPath = path.split('?')[0];
  return (
    <nav className="mobile-bottom-nav" aria-label="Primary navigation">
      {DESTINATIONS.map(({ label, path: destination, icon: Icon }) => {
        const active = destination === '/' ? cleanPath === '/' : cleanPath.startsWith(destination);
        return (
          <a
            key={destination}
            href={'#' + destination}
            className={'mobile-bottom-nav__item' + (active ? ' active' : '')}
            aria-current={active ? 'page' : undefined}
            onClick={() => { void triggerHaptic('light'); }}
          >
            <Icon size={21} strokeWidth={active ? 2.4 : 1.9} aria-hidden="true" />
            <span>{label}</span>
          </a>
        );
      })}
      <button
        type="button"
        className={'mobile-bottom-nav__item' + (moreOpen ? ' active' : '')}
        aria-expanded={moreOpen}
        aria-controls="mobile-navigation-drawer"
        onClick={() => {
          void triggerHaptic('light');
          onOpenMore();
        }}
      >
        <Menu size={21} strokeWidth={moreOpen ? 2.4 : 1.9} aria-hidden="true" />
        <span>More</span>
      </button>
    </nav>
  );
}
