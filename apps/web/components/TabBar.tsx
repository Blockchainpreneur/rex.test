'use client';

import { Icons } from './ui';

export type Tab = 'home' | 'strategies' | 'activity' | 'wallet';

const TABS: { id: Tab; label: string; icon: (s?: number) => React.ReactNode }[] = [
  { id: 'home', label: 'Home', icon: Icons.home },
  { id: 'strategies', label: 'Strategies', icon: Icons.strategies },
  { id: 'activity', label: 'Activity', icon: Icons.activity },
  { id: 'wallet', label: 'Wallet', icon: Icons.wallet },
];

export default function TabBar({ active, onChange }: { active: Tab; onChange: (t: Tab) => void }) {
  return (
    <nav className="tabbar" aria-label="Main">
      <div className="tabbar-inner">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className="tab"
            aria-current={active === t.id ? 'page' : undefined}
            onClick={() => onChange(t.id)}
          >
            {t.icon(22)}
            <span className="sr-only">{t.label}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}
