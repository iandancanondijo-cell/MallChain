/**
 * Shared UI primitives: Modal, Toast system, StatusChip, ScoreRing,
 * Chart (bar/line), Stepper, EmptyState, Spinner button helper.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { BadgeCheck } from 'lucide-react';
import { store } from '../store/store';
import { handleTopOverlayEscape, registerOverlay } from '../services/overlayStack';

const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/* ---------------- Modal ---------------- */
export function Modal({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: ReactNode }) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    // Focus was somewhere in the page (whatever triggered this modal) —
    // restore it there on close instead of leaving focus on <body>/wherever
    // the modal's own last-focused element happened to be, which is what a
    // keyboard/screen-reader user would otherwise be silently dropped into.
    const trigger = document.activeElement as HTMLElement | null;
    const overlay = registerOverlay('modal', () => closeRef.current());

    // Don't auto-focus the close button - let the first input (PIN) get focus
    // Look for form inputs first (PIN input, text fields, etc)
    const firstInput = dialogRef.current?.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, [role="textbox"]');
    const firstFocusable = firstInput || dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    const focusTimer = firstFocusable ? window.setTimeout(() => firstFocusable.focus(), 0) : null;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); handleTopOverlayEscape(overlay.id); return; }
      if (e.key !== 'Tab' || !dialogRef.current) return;

      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusable.length === 0) return;
      const firstEl = focusable[0];
      const lastEl = focusable[focusable.length - 1];

      // Cycle focus within the dialog — without this a Tab/Shift+Tab
      // eventually lands back on the sidebar/topbar/background route while
      // the modal is still open and visually blocking it.
      if (e.shiftKey && document.activeElement === firstEl) {
        e.preventDefault();
        lastEl.focus();
      } else if (!e.shiftKey && document.activeElement === lastEl) {
        e.preventDefault();
        firstEl.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      if (focusTimer !== null) window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      overlay.remove();
      if (trigger?.isConnected) trigger.focus();
    };
  }, []);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className={'modal' + (wide ? ' wide' : '')}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose} tabIndex={0}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

/* ---------------- Toast system ---------------- */
export interface ToastAction { label: string; onClick: () => void }
export type ToastKind = 'success' | 'error' | 'info' | 'warning';
export interface ToastItem { id: number; text: string; ok?: boolean; kind?: ToastKind; action?: ToastAction; durationMs?: number }
export const toastBus = {
  listeners: new Set<(t: ToastItem) => void>(),
  emit(t: ToastItem) { this.listeners.forEach((fn) => fn(t)); },
};
let toastSeq = 1;

/** Plain success/error toast — kept boolean for the ~50 existing call sites. Use toastKind() for info/warning. */
export function toast(text: string, ok = true) {
  toastBus.emit({ id: toastSeq++, text, ok, kind: ok ? 'success' : 'error' });
}

/**
 * A toast for states that are neither success nor failure — "info" for
 * neutral/expected notices (e.g. a feature window opening), "warning" for
 * something the user should act on but that isn't itself an error (e.g. a
 * pending security migration). Previously every non-success toast (this
 * included) rendered as a red error toast, which is what "PIN migration
 * required" — a routine one-time prompt, not a failure — looked like.
 *
 * "success" is also accepted: it renders as `toast()` does, but with a
 * `durationMs`, for confirmations that carry a date the user has to read.
 */
export function toastKind(text: string, kind: 'info' | 'warning' | 'success', durationMs?: number) {
  toastBus.emit({ id: toastSeq++, text, ok: kind !== 'warning', kind, durationMs });
}

/** A toast with an action button (e.g. "Undo"), shown longer than a plain toast so there's time to act on it. */
export function toastAction(text: string, action: ToastAction, ok = true, durationMs = 6000) {
  toastBus.emit({ id: toastSeq++, text, ok, kind: ok ? 'success' : 'error', action, durationMs });
}

/**
 * Gmail-style undo: `doAction` is delayed by `windowMs` instead of running
 * immediately, with an "Undo" toast offering to cancel it before it fires.
 * For actions cheap/safe to reverse (badge grant, void issuance, KYC
 * decision) rather than truly irreversible ones (ban/delete), which use a
 * confirm modal instead.
 */
export function scheduleUndoable(doAction: () => void | Promise<void>, message: string, windowMs = 5000) {
  let cancelled = false;
  const timer = setTimeout(() => { if (!cancelled) doAction(); }, windowMs);
  toastAction(message, {
    label: 'Undo',
    onClick: () => {
      cancelled = true;
      clearTimeout(timer);
      toast('Undone', true);
    },
  }, true, windowMs + 1000);
}

export function ToastHost() {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => {
    const fn = (t: ToastItem) => {
      setItems((prev) => [...prev, t]);
      setTimeout(() => setItems((prev) => prev.filter((x) => x.id !== t.id)), t.durationMs ?? 4200);
    };
    toastBus.listeners.add(fn);
    return () => { toastBus.listeners.delete(fn); };
  }, []);
  const iconFor = (kind: ToastKind): string =>
    kind === 'error' ? '✕' : kind === 'warning' ? '⚠' : kind === 'info' ? 'ℹ' : '✓';

  return (
    <div className="toast-wrap" aria-live="polite" role="status">
      {items.map((t) => {
        const kind = t.kind ?? (t.ok ? 'success' : 'error');
        return (
        <div key={t.id} className={`toast ${kind}`}>
          <span aria-hidden="true">{iconFor(kind)}</span>
          <span>{t.text}</span>
          {t.action && (
            <button
              type="button"
              className="link-btn"
              style={{ marginLeft: 8, color: 'inherit', fontWeight: 700 }}
              onClick={() => { t.action!.onClick(); setItems((p) => p.filter((x) => x.id !== t.id)); }}
            >
              {t.action.label}
            </button>
          )}
          <button type="button" className="t-close" aria-label="Dismiss" onClick={() => setItems((p) => p.filter((x) => x.id !== t.id))}>✕</button>
        </div>
        );
      })}
    </div>
  );
}

/* ---------------- StatusChip ---------------- */
export function StatusChip({ status }: { status: string | null | undefined }) {
  const cls = (s: string) =>
    s === 'approved' || s === 'confirmed' || s === 'delivered' || s === 'passed' || s === 'success' || s === 'resolved' || s === 'completed' ? 'b-approved'
    : s === 'rejected' || s === 'failed' || s === 'defeated' || s === 'cancelled' ? 'b-rejected'
    : s === 'active' || s === 'voting' || s === 'pending' || s === 'transit' || s === 'pending_review' || s === 'payout_initiated' || s === 'detected' || s === 'compensating' || s === 'pending_manual' ? 'b-pending'
    : 'b-live';
  const icon = (s: string) => {
    switch (s) {
      case 'approved': case 'confirmed': case 'delivered': case 'passed': case 'success': case 'resolved': case 'completed': return '✓ ';
      case 'rejected': case 'failed': case 'defeated': case 'cancelled': return '✕ ';
      case 'active': case 'voting': case 'pending': case 'transit': case 'pending_review': case 'payout_initiated': case 'detected': case 'compensating': case 'pending_manual': return '⏳ ';
      default: return '• ';
    }
  };
  // Data from the backend isn't always guaranteed to have this field set
  // (e.g. a document written before a schema default existed) — a missing
  // status shouldn't crash the whole page over a single badge.
  const safeStatus = status || 'unknown';
  const label = safeStatus.charAt(0).toUpperCase() + safeStatus.slice(1).replace(/-/g, ' ');
  return <span className={'mc-badge ' + cls(safeStatus)} aria-label={label} role="status">{icon(safeStatus)}{label}</span>;
}

/* ---------------- BadgeCheckmark ---------------- */
/** Cyan checkmark shown next to a username — earned via the 7-day activity streak or bought for KSh 17. */
export function BadgeCheckmark({ size = 14 }: { size?: number }) {
  return (
    <span
      style={{ display: 'inline-block', verticalAlign: 'middle', marginLeft: 4, lineHeight: 0 }}
      title="Mallchain badge — earned via a 7-day activity streak or purchase"
    >
      <BadgeCheck size={size} color="var(--cyan)" />
    </span>
  );
}

/* ---------------- ScoreRing ---------------- */
/**
 * A progress doughnut that fills clockwise from twelve o'clock.
 *
 * The arc is rotated in SVG, not in CSS. Rotating the <svg> element as well
 * doubled the turn and ran the fill backwards from six o'clock, and the pivot
 * was a literal `50 50`, which only sat in the middle of a ring that happened
 * to be exactly 100px wide.
 */
export function ScoreRing({ pct, size = 72, label, display }: { pct: number; size?: number; label?: string; display?: string }) {
  const safe = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
  const r = size / 2 - 4;
  const c = 2 * Math.PI * r;
  const off = c * (1 - safe / 100);
  const text = display ?? `${Math.round(safe)}%`;
  return (
    <div className="score-ring" style={{ width: size, height: size }} title={label}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label ? `${label}: ${text}` : text}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line-2)" strokeWidth={5} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--gold)" strokeWidth={5} strokeDasharray={c} strokeDashoffset={off} strokeLinecap="round" transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      </svg>
      <div className="ring-txt">{text}</div>
    </div>
  );
}

/* ---------------- Chart axes ---------------- */
const trimNum = (n: number) => String(Math.round(n * 100) / 100);

/** Tick labels stay short enough for the gutter: 1200 renders as "1.2k". */
function fmtTick(v: number) {
  const a = Math.abs(v);
  if (a >= 1e9) return `${trimNum(v / 1e9)}B`;
  if (a >= 1e6) return `${trimNum(v / 1e6)}M`;
  if (a >= 1e3) return `${trimNum(v / 1e3)}k`;
  return trimNum(v);
}

/**
 * A y-scale that stops on round numbers just above the data, descending from
 * the top of the plot to 0.
 *
 * Scaling bars to the largest value in the series made every chart its own
 * ruler — a day of 7 filled the plot here and stood a third high there. With
 * one step size per chart, a gridline carries the same amount top to bottom.
 */
function axisTicks(max: number, steps = 4): number[] {
  const m = Math.max(max, 0);
  return Array.from({ length: steps + 1 }, (_, i) => Math.round((m * (steps - i)) / steps * 100) / 100);
}

function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / pow;
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return mult * pow;
}

/**
 * A scale that keeps zero inside the plot for signed data. Unsigned charts put
 * the baseline at the bottom; cumulative net can be negative, and dividing by
 * a zero-to-max scale put negative points below the SVG where overflow visible
 * let the stroke run over the next card. Ticks descend from hi to lo, zero
 * included, and an all-zero series still gets a usable ruler.
 */
function signedScale(values: number[], steps = 4): { lo: number; hi: number; ticks: number[]; zeroIndex: number } {
  const finite = values.filter(Number.isFinite);
  let lo = Math.min(0, ...finite);
  let hi = Math.max(0, ...finite);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
  if (hi === lo) { if (hi === 0) hi = 1; else if (hi > 0) lo = 0; else hi = 0; }
  const step = niceStep((hi - lo) / steps);
  const niceLo = Math.floor(lo / step) * step;
  const niceHi = Math.ceil(hi / step) * step;
  const count = Math.max(1, Math.round((niceHi - niceLo) / step));
  const ticks = Array.from({ length: count + 1 }, (_, i) => Number((niceHi - i * step).toFixed(10)));
  const zeroIndex = ticks.findIndex((t) => Math.abs(t) < step / 1e6);
  return { lo: niceLo, hi: niceHi, ticks, zeroIndex: zeroIndex >= 0 ? zeroIndex : count };
}

/**
 * Gridlines, their labels and the x-axis labels are positioned against one
 * box, so a bar drawn at 40% of the plot height sits exactly on the 40%
 * gridline. The x row is a grid child of the plot rather than of the plot
 * column, which keeps the labels under the bars instead of under the ruler.
 */
function AxisFrame({ ticks, labels, wide, baseIndex, children }: { ticks: number[]; labels?: string[]; wide?: boolean; baseIndex?: number; children: ReactNode }) {
  const last = ticks.length - 1;
  const base = baseIndex ?? last;
  const at = (i: number) => `${(1 - i / last) * 100}%`;
  return (
    <div className="chart-plot">
      <div className="chart-y" aria-hidden="true">
        <div className="chart-y-in">
          {ticks.map((t, i) => <span key={i} style={{ bottom: at(i) }}>{fmtTick(t)}</span>)}
        </div>
      </div>
      <div className="chart-body">
        <div className="chart-grid" aria-hidden="true">
          {ticks.map((_, i) => <i key={i} className={i === base ? 'base' : undefined} style={{ bottom: at(i) }} />)}
        </div>
        {children}
      </div>
      {labels && labels.length > 0 && (
        <div className={wide ? 'chart-x chart-x--wide' : 'chart-x'}>
          {labels.map((l, i) => <span key={i}>{l}</span>)}
        </div>
      )}
    </div>
  );
}

/* ---------------- BarChart ---------------- */
export function BarChart({ data, labels, height = 150, color, unit }: { data: number[]; labels?: string[]; height?: number; color?: string; unit?: string }) {
  // A day the server left out arrives as undefined, and NaN in an array here
  // would poison Math.max and print "NaN" on every axis tick. An unrecorded day
  // paid nothing, which is what the bar should show.
  const values = data.map((v) => (Number.isFinite(v) ? v : 0));
  const ticks = axisTicks(Math.max(...values, 0));
  const top = ticks[0];
  const bars = values.map((v, i) => (
    <div key={i} className="chart-bar" style={{ height: `${(v / top) * 100}%`, background: color ? `linear-gradient(180deg, ${color}, transparent)` : undefined }}>
      <span className="tip">{labels?.[i] ?? ''} — {v}{unit ?? ''}</span>
    </div>
  ));
  return (
    <div className="chart-wrap">
      <AxisFrame ticks={ticks} labels={labels}>
        <div className="chart-bars" style={{ height }} role="img"
          aria-label={`Bar chart: ${labels?.length ? values.map((v, i) => `${labels[i]} ${v}`).join(', ') : values.join(', ')}`}>
          {bars}
        </div>
      </AxisFrame>
    </div>
  );
}

/* ---------------- LineChart (SVG polyline) ---------------- */
export function LineChart({ data, height = 150, color = 'var(--gold)', labels, formatValue }: { data: number[]; height?: number; color?: string; labels?: string[]; formatValue?: (v: number) => string }) {
  const w = 300;
  const h = height;
  const values = data.map((v) => (Number.isFinite(v) ? v : 0));
  const { lo, hi, ticks, zeroIndex } = signedScale(values);
  const pad = 4;
  const plotH = Math.max(h - pad * 2, 1);
  const yFor = (v: number) => pad + ((hi - Math.min(hi, Math.max(lo, v))) / (hi - lo)) * plotH;
  const pts = values.map((v, i) => `${(i / Math.max(values.length - 1, 1)) * w},${yFor(v)}`).join(' ');
  const baseY = yFor(0);
  const showTip = (v: number, i: number) => `${labels?.[i] ?? ''} — ${(formatValue ?? String)(v)}`;
  return (
    <div className="chart-wrap">
      <AxisFrame ticks={ticks} labels={labels} baseIndex={zeroIndex}>
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height, display: 'block', overflow: 'hidden' }} preserveAspectRatio="none" role="img" aria-label={labels?.length ? `Line chart, ${data.length} points: ${data.map(showTip).join(', ')}` : 'Line chart'}>
          <polyline points={pts} fill="none" stroke={color} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          {values.length > 0 && <polygon points={`0,${baseY} ${pts} ${w},${baseY}`} fill={color} opacity={0.08} />}
        </svg>
        {/* Vertices and tooltips are HTML, not SVG: the viewBox is stretched to
            the container width, so in-SVG circles render as ellipses and an
            in-SVG hit area lands anywhere between a few and a few dozen real
            pixels depending on the panel. */}
        {labels && labels.length > 0 && (
          <div className="chart-hit-layer" style={{ ['--_lc' as string]: color }}>
            {values.map((v, i) => (
              <span key={i} className="chart-hit" style={{ left: `${(i / Math.max(values.length - 1, 1)) * 100}%`, top: `${(yFor(v) / h) * 100}%` }}>
                <span className="tip">{showTip(v, i)}</span>
              </span>
            ))}
          </div>
        )}
      </AxisFrame>
    </div>
  );
}

/* ---------------- Multi-series charts ---------------- */
export interface ChartSeries { name: string; color: string; data: number[] }

export function ChartLegend({ series }: { series: ChartSeries[] }) {
  return (
    <div className="chart-legend">
      {series.map((s) => (
        <span key={s.name}><i style={{ background: s.color }} />{s.name}</span>
      ))}
    </div>
  );
}

/**
 * Bars for two or more series, sharing one y-scale.
 *
 * The scale is the whole design: "tasks that appeared on your screen" and
 * "tasks you actually did" only mean something measured against each other,
 * and a chart that rescaled each series to its own maximum would make an idle
 * week look as busy as a productive one. Zero days are drawn as a sliver
 * rather than nothing, so an empty day is still a day you can hover and read.
 */
export function GroupedBarChart({ series, labels, height = 170, unit }: { series: ChartSeries[]; labels: string[]; height?: number; unit?: string }) {
  const ticks = axisTicks(Math.max(...series.flatMap((s) => s.data), 0));
  const top = ticks[0];
  return (
    <div className="chart-wrap">
      <ChartLegend series={series} />
      <AxisFrame ticks={ticks} labels={labels} wide>
        <div className="chart-groups" style={{ height }} role="img"
          aria-label={series.map((s) => `${s.name}: ${labels.map((l, i) => `${l} ${s.data[i] ?? 0}`).join(', ')}`).join(' | ')}>
          {labels.map((label, i) => (
            <div key={`${label}-${i}`} className="chart-group">
              {series.map((s) => (
                <div key={s.name} className="chart-bar"
                  style={{ height: `${((s.data[i] ?? 0) / top) * 100}%`, backgroundColor: s.color }}>
                  <span className="tip">{label} — {s.name}: {s.data[i] ?? 0}{unit ?? ''}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </AxisFrame>
    </div>
  );
}

/**
 * One column per day, split into coloured segments — the shape for "what made
 * up this day". Each column is scaled by its own total, so the column's height
 * is the day's total and its segments are the sources' shares of it; hovering
 * a day names every source rather than one sliver.
 */
export function StackedBarChart({ series, labels, height = 180, formatValue }: { series: ChartSeries[]; labels: string[]; height?: number; formatValue?: (v: number) => string }) {
  const show = formatValue ?? ((v: number) => String(v));
  const totals = labels.map((_, i) => series.reduce((sum, s) => sum + (s.data[i] ?? 0), 0));
  const ticks = axisTicks(Math.max(...totals, 0));
  const top = ticks[0];
  return (
    <div className="chart-wrap">
      <ChartLegend series={series} />
      <AxisFrame ticks={ticks} labels={labels}>
        <div className="chart-bars chart-bars--stack" style={{ height }} role="img"
          aria-label={labels.map((l, i) => `${l}: ${show(totals[i])} (${series.map((s) => `${s.name} ${show(s.data[i] ?? 0)}`).join(', ')})`).join(' | ')}>
          {labels.map((label, i) => (
            <div key={`${label}-${i}`} className="chart-stack" style={{ height: `${(totals[i] / top) * 100}%` }}>
              {series.map((s) => {
                const v = s.data[i] ?? 0;
                return v > 0 ? <span key={s.name} className="chart-seg" style={{ flexGrow: v, background: s.color }} /> : null;
              })}
              <span className="tip tip--multi">
                <b>{label} — {show(totals[i])}</b>
                {series.map((s) => <span key={s.name}><i style={{ background: s.color }} />{s.name}: {show(s.data[i] ?? 0)}</span>)}
              </span>
            </div>
          ))}
        </div>
      </AxisFrame>
    </div>
  );
}

/**
 * The same comparison as lines, for reading the trend rather than the day.
 * Vertices stay HTML for the reason LineChart documents: the viewBox is
 * stretched to the container, so in-SVG markers distort and their hit areas
 * land anywhere between a few and a few dozen real pixels.
 */
export function MultiLineChart({ series, labels, height = 170, formatValue }: { series: ChartSeries[]; labels: string[]; height?: number; formatValue?: (v: number) => string }) {
  const w = 300;
  const h = height;
  const values = series.flatMap((s) => s.data.map((v) => (Number.isFinite(v) ? v : 0)));
  const { lo, hi, ticks, zeroIndex } = signedScale(values);
  const pad = 4;
  const plotH = Math.max(h - pad * 2, 1);
  const yFor = (v: number) => pad + ((hi - Math.min(hi, Math.max(lo, v))) / (hi - lo)) * plotH;
  const show = formatValue ?? ((v: number) => String(v));
  return (
    <div className="chart-wrap">
      <ChartLegend series={series} />
      <AxisFrame ticks={ticks} labels={labels} baseIndex={zeroIndex}>
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height, display: 'block', overflow: 'hidden' }} preserveAspectRatio="none" role="img"
          aria-label={`Line chart, ${labels.length} days: ${series.map((s) => `${s.name} ${s.data.map(show).join(', ')}`).join('; ')}`}>
          {series.map((s) => (
            <polyline key={s.name}
              points={labels.map((_, i) => `${(i / Math.max(labels.length - 1, 1)) * w},${yFor(s.data[i] ?? 0)}`).join(' ')}
              fill="none" stroke={s.color} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        {series.map((s) => (
          <div key={s.name} className="chart-hit-layer" style={{ ['--_lc' as string]: s.color }}>
            {labels.map((label, i) => (
              <span key={`${label}-${i}`} className="chart-hit"
                style={{ left: `${(i / Math.max(labels.length - 1, 1)) * 100}%`, top: `${(yFor(s.data[i] ?? 0) / h) * 100}%` }}>
                <span className="tip">{label} — {s.name}: {show(s.data[i] ?? 0)}</span>
              </span>
            ))}
          </div>
        ))}
      </AxisFrame>
    </div>
  );
}

/* ---------------- Stepper ---------------- */
export function Stepper({ steps, current }: { steps: string[]; current: number }) {
  return (
    <div className="stepper">
      {steps.map((s, i) => (
        <span key={i} className={'step' + (i < current ? ' done' : i === current ? ' active' : '')}>
          <span className="dot">{i < current ? '✓' : i + 1}</span>
          {s}
        </span>
      ))}
    </div>
  );
}

/* ---------------- EmptyState ---------------- */
export function EmptyState({ icon = '🛰️', title, message, cta }: { icon?: string; title: string; message: string; cta?: ReactNode }) {
  return (
    <div className="empty-state">
      <div className="es-ico">{icon}</div>
      <div className="es-t">{title}</div>
      <div className="es-m">{message}</div>
      {cta}
    </div>
  );
}

/* ---------------- hooks ---------------- */
export function useStoreVersion() {
  const [, setV] = useState(0);
  useEffect(() => {
    return store.subscribe(() => setV((v) => v + 1));
  }, []);
}

export function fmtNum(n: number): string {
  if (n >= 1e6) return (n / 1e6).toFixed(2).replace(/\.00$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(n * 100) / 100);
}

/**
 * Grouped digits with no abbreviation, for figures a reader compares against
 * each other. `fmtNum` renders a 10,000,000,000 ceiling and a
 * 9,999,997,900 remainder as the same "10000M", which erases exactly the
 * difference the pair exists to show.
 */
export function fmtExact(n: number): string {
  const rounded = Math.round((Number(n) || 0) * 1000) / 1000;
  return rounded.toLocaleString('en-US', { maximumFractionDigits: 3 });
}

/**
 * Formats a real amount in any real ISO 4217 currency, using the browser's
 * own currency-formatting data instead of a hand-maintained symbol table.
 * Formats using the browser's OWN locale (not a hardcoded 'en-US') so a
 * Kenyan user sees "Ksh 1,234.50" rather than the bare "KES 1,234.50" code
 * — Intl only resolves the natural local symbol when the locale matches
 * the currency's home region.
 */
export function fmtMoney(n: number, currency = 'USD'): string {
  try {
    const locale = navigator.language || 'en-US';
    return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 2 }).format(n);
  } catch {
    // Intl doesn't recognize the code (shouldn't happen for a real ISO 4217 currency) — fall back to a plain code prefix rather than crashing.
    return `${currency} ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  }
}

/** Unit prices rather than balances. MLCNS trades at fractions of a Kenyan
 * shilling, so once FX-crossed into USD it is well under a cent — and
 * fmtMoney's fixed two decimals flattens every one of those rates to "$0.00".
 * Keeps two decimals from 1 upward and six below. */
export function fmtUnitPrice(n: number, currency = 'USD'): string {
  const digits = Math.abs(n) < 1 ? 6 : 2;
  try {
    const locale = navigator.language || 'en-US';
    return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: digits }).format(n);
  } catch {
    return `${currency} ${n.toLocaleString('en-US', { maximumFractionDigits: digits })}`;
  }
}
