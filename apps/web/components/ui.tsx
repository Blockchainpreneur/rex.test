'use client';

// Hand-rolled primitives: Toggle, Sparkline, Skeleton, inline icons.
// No component libraries — full design control (§6.0).

import { useId, type ReactNode } from 'react';

/* ── Toggle (role=switch; green fill allowed here) ─────────────────────── */
export function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="toggle disabled:opacity-40"
      onClick={() => onChange(!checked)}
    >
      <span className="knob" />
    </button>
  );
}

/* ── Sparkline — inline SVG; green/red only because it renders PnL data ── */
export function Sparkline({
  data,
  userData,
  width = 120,
  height = 36,
  pnl = true,
}: {
  data: number[];
  userData?: number[];
  width?: number;
  height?: number;
  pnl?: boolean;
}) {
  const points = (series: number[]): string => {
    if (series.length === 0) return '';
    if (series.length === 1) return `0,${height / 2} ${width},${height / 2}`;
    const min = Math.min(...series);
    const max = Math.max(...series);
    const span = max - min || 1;
    return series
      .map((v, i) => {
        const x = (i / (series.length - 1)) * width;
        const y = height - 3 - ((v - min) / span) * (height - 6);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  };

  const trendUp = data.length < 2 || data[data.length - 1] >= data[0];
  const stroke = pnl ? (trendUp ? 'var(--positive)' : 'var(--negative)') : 'var(--text-2)';

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      className="overflow-visible"
    >
      <polyline points={points(data)} fill="none" stroke={stroke} strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" />
      {userData && userData.length > 0 && (
        <polyline points={points(userData)} fill="none" stroke="var(--text-2)" strokeWidth="1" strokeLinejoin="round" strokeLinecap="round" opacity="0.9" />
      )}
    </svg>
  );
}

/* ── AreaChart — the growth surface: smooth bezier line, gradient fill,
      glow, live endpoint. Green/red only because it renders PnL data. ───── */
function smoothPath(pts: { x: number; y: number }[]): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

export function AreaChart({
  data,
  userData,
  width = 358,
  height = 110,
  pnl = true,
  up,
  variant,
}: {
  data: number[];
  userData?: number[];
  width?: number;
  height?: number;
  pnl?: boolean;
  /** override trend color so it always matches the stated figure */
  up?: boolean;
  /** 'spectral' = multicolor gradient stroke (hero spark) · 'mono' = neutral white line (asset tiles) */
  variant?: 'spectral' | 'mono';
}) {
  const gid = useId();
  const pad = 4;
  const series = data.length >= 2 ? data : [0, ...(data.length ? data : [0])];

  const toPts = (xs: number[]): { x: number; y: number }[] => {
    const min = Math.min(...series, ...(userData ?? []));
    const max = Math.max(...series, ...(userData ?? []));
    const span = max - min || 1;
    return xs.map((v, i) => ({
      x: pad + (i / (xs.length - 1)) * (width - pad * 2),
      y: height - pad - ((v - min) / span) * (height - pad * 2 - 6),
    }));
  };

  const pts = toPts(series);
  const trendUp = up ?? series[series.length - 1] >= series[0];
  const solid =
    variant === 'mono' ? 'var(--text-1)' : pnl ? (trendUp ? 'var(--positive)' : 'var(--negative)') : 'var(--text-2)';
  const stroke = variant === 'spectral' ? `url(#${gid}-stroke)` : solid;
  const fillTop = variant === 'spectral' ? '#A855F7' : solid;
  const dot = variant === 'spectral' ? '#4F7DFF' : solid;
  const line = smoothPath(pts);
  const area = `${line} L ${pts[pts.length - 1].x.toFixed(2)} ${height} L ${pts[0].x.toFixed(2)} ${height} Z`;
  const last = pts[pts.length - 1];

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      style={{ width: '100%', height: 'auto', overflow: 'visible' }}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`${gid}-fill`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={fillTop} stopOpacity={variant === 'mono' ? 0.14 : 0.3} />
          <stop offset="100%" stopColor={fillTop} stopOpacity="0" />
        </linearGradient>
        {variant === 'spectral' && (
          <linearGradient id={`${gid}-stroke`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#FF8A3D" />
            <stop offset="34%" stopColor="#FF3D8A" />
            <stop offset="68%" stopColor="#A855F7" />
            <stop offset="100%" stopColor="#4F7DFF" />
          </linearGradient>
        )}
      </defs>
      <path d={area} fill={`url(#${gid}-fill)`} className="chart-fill" />
      <path
        d={line}
        fill="none"
        stroke={stroke}
        strokeWidth={variant === 'mono' ? 1.75 : 2.25}
        strokeLinecap="round"
        strokeLinejoin="round"
        pathLength={1}
        className="chart-draw"
        style={variant === 'spectral' ? { filter: 'drop-shadow(0 0 8px rgba(168, 85, 247, 0.5))' } : variant === 'mono' ? undefined : { filter: `drop-shadow(0 0 6px color-mix(in srgb, ${solid} 55%, transparent))` }}
      />
      {userData && userData.length > 0 && (
        <path
          d={smoothPath(toPts(userData))}
          fill="none"
          stroke="var(--text-2)"
          strokeWidth="1.25"
          strokeLinecap="round"
          opacity="0.9"
        />
      )}
      <circle cx={last.x} cy={last.y} r="7" fill={dot} opacity="0.22" />
      <circle cx={last.x} cy={last.y} r="3" fill={dot} />
    </svg>
  );
}

/* ── Ring — Apple-Card-style dial: gradient arc, big centered figure ───── */
export function Ring({
  value,
  size = 110,
  figure,
  label,
}: {
  value: number; // 0–100
  size?: number;
  figure: string;
  label: string;
}) {
  const gid = useId();
  const sw = 10;
  const r = (size - sw) / 2;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div style={{ position: 'relative', width: size, height: size }} aria-hidden="true">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: 'rotate(-90deg)' }}>
        <defs>
          <linearGradient id={`${gid}-arc`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="var(--positive)" stopOpacity="0.55" />
            <stop offset="100%" stopColor="var(--positive)" />
          </linearGradient>
        </defs>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--surface-2)" strokeWidth={sw} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={`url(#${gid}-arc)`}
          strokeWidth={sw}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - clamped / 100)}
          className="ring-draw"
          style={{ filter: 'drop-shadow(0 0 6px color-mix(in srgb, var(--positive) 45%, transparent))' }}
        />
      </svg>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 2,
        }}
      >
        <span className="stat-num" style={{ fontSize: 22 }}>{figure}</span>
        <span className="stat-label" style={{ fontSize: 9 }}>{label}</span>
      </div>
    </div>
  );
}

/* ── BarChart — Apple-Card weekly bars: rounded, signed green/red ──────── */
export function BarChart({
  values,
  labels,
  height = 84,
}: {
  values: number[];
  labels: string[];
  height?: number;
}) {
  const max = Math.max(...values.map((v) => Math.abs(v)), 1e-9);
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height }} aria-hidden="true">
      {values.map((v, i) => {
        const h = Math.max(4, (Math.abs(v) / max) * (height - 22));
        return (
          <div key={i} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
            <div
              className="bar-grow"
              style={{
                width: '100%',
                maxWidth: 22,
                height: h,
                borderRadius: 6,
                background:
                  v === 0
                    ? 'var(--surface-2)'
                    : v > 0
                      ? 'linear-gradient(180deg, var(--positive), color-mix(in srgb, var(--positive) 55%, transparent))'
                      : 'linear-gradient(180deg, var(--negative), color-mix(in srgb, var(--negative) 55%, transparent))',
              }}
            />
            <span className="stat-label" style={{ fontSize: 9 }}>{labels[i]}</span>
          </div>
        );
      })}
    </div>
  );
}

/* ── Skeletons, not spinners ───────────────────────────────────────────── */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={`skeleton ${className ?? ''}`} />;
}

export function CardSkeleton() {
  return (
    <div className="card flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-6 w-11 rounded-full" />
      </div>
      <Skeleton className="h-9 w-full" />
      <div className="flex gap-3">
        <Skeleton className="h-4 w-16" />
        <Skeleton className="h-4 w-16" />
        <Skeleton className="h-4 w-16" />
      </div>
    </div>
  );
}

/* ── Brand — official REX mark: faceted green blob · eye · mouth-bar ───── */
export function RexMark({ size = 26 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size * (32 / 34)}
      viewBox="0 0 34 32"
      fill="none"
      aria-hidden="true"
      style={{ filter: 'drop-shadow(0 0 6px rgba(78, 203, 106, 0.45))', overflow: 'visible' }}
    >
      <polygon
        points="15.5,1 23,2.6 28.8,8 30.5,15.5 28.4,23.8 22.6,29.2 15,31 7.7,29 2.6,23.2 0.6,15.7 2.8,8.3 8.2,2.8"
        fill="#4ecb6a"
      />
      <circle cx="14" cy="9.9" r="2.7" fill="#000" />
      <rect x="16" y="17.5" width="15.6" height="3.7" rx="1" fill="#000" />
    </svg>
  );
}

export function Brand({ size = 22 }: { size?: number }) {
  return (
    <span className="brand">
      <RexMark size={size} />
      <span className="brand-word" style={{ fontSize: size * 0.82 }}>
        REX
      </span>
    </span>
  );
}

/* ── Icons (16/20 px inline SVG) ───────────────────────────────────────── */
function I({ children, size = 20 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const Icons = {
  bell: (s?: number) => (
    <I size={s}><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.7 21a2 2 0 0 1-3.4 0" /></I>
  ),
  eye: (s?: number) => (
    <I size={s}><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></I>
  ),
  eyeOff: (s?: number) => (
    <I size={s}><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19" /><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3.5 8 10 8a9.74 9.74 0 0 0 5.39-1.61" /><path d="m2 2 20 20" /><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" /></I>
  ),
  deposit: (s?: number) => (
    <I size={s}><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M4 21h16" /></I>
  ),
  withdraw: (s?: number) => (
    <I size={s}><path d="M12 21V9" /><path d="m7 14 5-5 5 5" /><path d="M4 3h16" /></I>
  ),
  referrals: (s?: number) => (
    <I size={s}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M17 8h5" /><path d="M19.5 5.5v5" /></I>
  ),
  history: (s?: number) => (
    <I size={s}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></I>
  ),
  home: (s?: number) => (
    <I size={s}><path d="m3 10.5 9-7.5 9 7.5" /><path d="M5 9.5V21h14V9.5" /></I>
  ),
  strategies: (s?: number) => (
    <I size={s}><path d="M3 17l6-6 4 4 8-8" /><path d="M17 7h4v4" /></I>
  ),
  activity: (s?: number) => (
    <I size={s}><path d="M22 12h-4l-3 8-6-16-3 8H2" /></I>
  ),
  wallet: (s?: number) => (
    <I size={s}><path d="M20 7H5a2 2 0 0 1 0-4h13v4" /><path d="M3 5v14a2 2 0 0 0 2 2h16V7" /><path d="M16 14h2" /></I>
  ),
  zap: (s?: number) => (
    <I size={s}><path d="M13 2 3 14h7l-1 8 10-12h-7l1-8Z" /></I>
  ),
  lock: (s?: number) => (
    <I size={s}><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></I>
  ),
  copy: (s?: number) => (
    <I size={s}><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></I>
  ),
  external: (s?: number) => (
    <I size={s}><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M21 14v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h6" /></I>
  ),
  share: (s?: number) => (
    <I size={s}><path d="M12 3v13" /><path d="m7 7 5-4 5 4" /><path d="M5 12v8h14v-8" /></I>
  ),
  chevronRight: (s?: number) => (
    <I size={s}><path d="m9 5 7 7-7 7" /></I>
  ),
  close: (s?: number) => (
    <I size={s}><path d="M6 6l12 12" /><path d="M18 6 6 18" /></I>
  ),
  diamond: (s?: number) => (
    <I size={s}><path d="M12 2 22 12 12 22 2 12Z" /></I>
  ),
  waves: (s?: number) => (
    <I size={s}><path d="M2 6c.6.5 1.2 1 2.5 1C7 7 7 5 9.5 5c2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1" /><path d="M2 12c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1" /><path d="M2 18c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1" /></I>
  ),
  flame: (s?: number) => (
    <I size={s}><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3 1.072-2.143.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5Z" /></I>
  ),
  sun: (s?: number) => (
    <I size={s}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></I>
  ),
  moon: (s?: number) => (
    <I size={s}><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" /></I>
  ),
};
