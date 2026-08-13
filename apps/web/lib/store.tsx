'use client';

// App-wide settings: theme (system default + explicit toggle), privacy mask,
// USD↔SOL display currency, daily share card toggle — all persisted.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

import { IS_MAINNET } from '@/lib/api';

export type Theme = 'light' | 'dark';
export type Currency = 'usd' | 'sol';

const KEYS = {
  theme: 'rex_theme',
  privacy: 'rex_privacy',
  currency: 'rex_currency',
  share: 'rex_share_enabled',
  ref: 'rex_ref',
} as const;

interface Settings {
  theme: Theme;
  setTheme: (t: Theme) => void;
  privacy: boolean;
  togglePrivacy: () => void;
  currency: Currency;
  toggleCurrency: () => void;
  shareEnabled: boolean;
  setShareEnabled: (v: boolean) => void;
  solPrice: number; // USD per SOL, live-refreshed
}

const SettingsCtx = createContext<Settings | null>(null);

function systemTheme(): Theme {
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

/** /r/{code} sets a cookie; mirror it into localStorage so binding survives (§6.4). */
export function syncRefCookie(): string | null {
  try {
    const m = document.cookie.match(/(?:^|;\s*)rex_ref=([^;]+)/);
    if (m?.[1]) {
      write(KEYS.ref, decodeURIComponent(m[1]));
    }
    return read(KEYS.ref);
  } catch {
    return null;
  }
}

export function getStoredRef(): string | null {
  return read(KEYS.ref);
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>('light');
  const [privacy, setPrivacy] = useState(false);
  const [currency, setCurrency] = useState<Currency>('usd');
  const [shareEnabled, setShareEnabledState] = useState(true); // default ON (§6.5)
  const [solPrice, setSolPrice] = useState(150);

  // hydrate persisted settings (theme attr itself is set pre-paint in layout script)
  useEffect(() => {
    const t = read(KEYS.theme) as Theme | null;
    setThemeState(t ?? systemTheme());
    setPrivacy(read(KEYS.privacy) === '1');
    setCurrency((read(KEYS.currency) as Currency | null) ?? 'usd');
    setShareEnabledState(read(KEYS.share) !== '0');
    syncRefCookie();
  }, []);

  // live SOL price for USD display — never an input to fee math (PRD locked assumption 1)
  useEffect(() => {
    if (!IS_MAINNET) return; // devnet: fixed reference price. Must match the connection's
    // network predicate (a FUND_MODE mainnet build without NETWORK=mainnet would
    // otherwise freeze SOL at its $150 bootstrap and skew every USD conversion).
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch('https://lite-api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112');
        const j = await res.json();
        const p = j?.So11111111111111111111111111111111111111112?.usdPrice;
        if (alive && typeof p === 'number' && p > 0) setSolPrice(p);
      } catch {
        /* keep last price */
      }
    };
    void tick();
    const id = setInterval(tick, 10_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const setTheme = useCallback((t: Theme) => {
    setThemeState(t);
    write(KEYS.theme, t);
    document.documentElement.dataset.theme = t;
  }, []);

  const togglePrivacy = useCallback(() => {
    setPrivacy((p) => {
      write(KEYS.privacy, p ? '0' : '1');
      return !p;
    });
  }, []);

  const toggleCurrency = useCallback(() => {
    setCurrency((c) => {
      const next = c === 'usd' ? 'sol' : 'usd';
      write(KEYS.currency, next);
      return next;
    });
  }, []);

  const setShareEnabled = useCallback((v: boolean) => {
    setShareEnabledState(v);
    write(KEYS.share, v ? '1' : '0');
  }, []);

  const value = useMemo<Settings>(
    () => ({
      theme,
      setTheme,
      privacy,
      togglePrivacy,
      currency,
      toggleCurrency,
      shareEnabled,
      setShareEnabled,
      solPrice,
    }),
    [theme, setTheme, privacy, togglePrivacy, currency, toggleCurrency, shareEnabled, setShareEnabled, solPrice],
  );

  return <SettingsCtx.Provider value={value}>{children}</SettingsCtx.Provider>;
}

export function useSettings(): Settings {
  const ctx = useContext(SettingsCtx);
  if (!ctx) throw new Error('useSettings outside SettingsProvider');
  return ctx;
}
