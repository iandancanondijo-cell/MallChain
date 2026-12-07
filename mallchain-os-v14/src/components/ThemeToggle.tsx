import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import {
  currentThemeMode,
  nextThemeMode,
  onThemeModeChange,
  switchThemeMode,
  type SpreadOrigin,
  type ThemeMode,
} from '../services/themeMode';

const LABEL: Record<ThemeMode, string> = {
  light: 'Switch to dark theme',
  dark: 'Switch to light theme',
};

/**
 * One sweep at a time, across every mounted control. Two buttons claiming the
 * spread together would put the same `view-transition-name` on two elements,
 * which cancels a transition outright.
 */
let spreadRunning = false;

function nairobiClock(at: Date) {
  const time = new Intl.DateTimeFormat('en-KE', {
    timeZone: 'Africa/Nairobi',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(at);
  const date = new Intl.DateTimeFormat('en-KE', {
    timeZone: 'Africa/Nairobi',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(at);
  return { time, date };
}

/**
 * The icon is the palette you are about to get, not the one you are looking at:
 * a sun shows while the page is dark because pressing it brings light. The
 * label says the same thing in words so the inversion is never a guess.
 */
export function ThemeToggle({ className = '' }: { className?: string }) {
  const [mode, setMode] = useState<ThemeMode>(currentThemeMode);
  const [now, setNow] = useState(() => new Date());
  const [run, setRun] = useState<{ target: ThemeMode; origin: SpreadOrigin } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => onThemeModeChange(setMode), []);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // The switch runs from an effect rather than the click handler because both
  // animation classes have to be on the button before the browser captures the
  // outgoing snapshot, and only a render can put them there.
  useLayoutEffect(() => {
    if (!run) return;
    let live = true;
    void switchThemeMode(run.target, run.origin).finally(() => {
      if (!live) return;
      spreadRunning = false;
      setRun(null);
    });
    return () => {
      live = false;
      spreadRunning = false;
    };
  }, [run]);

  const onClick = () => {
    const button = buttonRef.current;
    if (!button || spreadRunning) return;
    spreadRunning = true;

    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    // Farthest corner, so the circle has covered everything by the time it ends.
    const radius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );

    setRun({ target: nextThemeMode(mode), origin: { x, y, radius } });
  };

  const clock = nairobiClock(now);

  return (
    <span className="theme-toggle-wrap">
      <button
        ref={buttonRef}
        type="button"
        className={[
          'theme-toggle',
          run ? 'theme-toggle--source is-spinning' : '',
          className,
        ].filter(Boolean).join(' ')}
        onClick={onClick}
        aria-label={LABEL[mode]}
        title={LABEL[mode]}
      >
        {mode === 'dark'
          ? <Sun key="sun" className="tt-icon" size={17} strokeWidth={2} aria-hidden="true" />
          : <Moon key="moon" className="tt-icon" size={17} strokeWidth={2} aria-hidden="true" />}
      </button>
      <output className="theme-toggle-clock" aria-label={`Nairobi time: ${clock.time}. ${clock.date}`}>
        <time dateTime={now.toISOString()}>{clock.time}</time>
        <span>{clock.date}</span>
        <small>Nairobi</small>
      </output>
    </span>
  );
}
