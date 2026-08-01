'use client';

// Wallet tab — address, balances, deposit/withdraw entry points, and settings:
// theme, currency, privacy, daily share card (default ON, §6.5), disconnect.

import { useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import type { VaultPublic } from '@rexfun/shared';
import { useSettings } from '@/lib/store';
import { fmtSol, fmtUsd, lamportsToSol, MASK, shortAddr } from '@/lib/format';
import type { SheetState } from './AppShell';
import { Icons, Toggle } from './ui';

export default function WalletTab({
  owner,
  vault,
  onOpenSheet,
}: {
  owner: string;
  vault: VaultPublic;
  onOpenSheet: (s: SheetState) => void;
}) {
  const { disconnect } = useWallet();
  const {
    theme,
    setTheme,
    privacy,
    togglePrivacy,
    currency,
    toggleCurrency,
    shareEnabled,
    setShareEnabled,
    solPrice,
  } = useSettings();
  const [copied, setCopied] = useState(false);

  const totalSol = lamportsToSol(vault.totalBalanceLamports);

  const copyAddr = async () => {
    try {
      await navigator.clipboard.writeText(owner);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="stagger flex flex-col pb-6" style={{ gap: 'var(--gap)' }}>
      <header className="flex items-center justify-between py-2">
        <h1 className="t-section">Wallet</h1>
      </header>

      <button type="button" className="card flex items-center justify-between" onClick={() => void copyAddr()}>
        <span className="t-metric">{shortAddr(owner)}</span>
        <span className="t-label flex items-center gap-1">
          {copied ? 'Copied' : 'Copy'} {Icons.copy(14)}
        </span>
      </button>

      <div className="card flex flex-col gap-1">
        <span className="t-label">Total Balance</span>
        <span className="t-balance" style={{ fontSize: 32 }}>
          {privacy ? MASK : currency === 'usd' ? fmtUsd(totalSol * solPrice) : fmtSol(totalSol)}
        </span>
        <div className="mt-1 flex items-center justify-between">
          <span className="t-label">Free SOL</span>
          <span className="t-metric">{privacy ? MASK : fmtSol(vault.freeSol)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="t-label">Realized PnL</span>
          <span className={`t-metric ${vault.realizedPnlSol >= 0 ? 'pnl-pos' : 'pnl-neg'}`}>
            {privacy ? MASK : fmtSol(vault.realizedPnlSol, { sign: true })}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <button type="button" className="btn" onClick={() => onOpenSheet({ kind: 'deposit' })}>
          Deposit
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => onOpenSheet({ kind: 'withdraw' })}>
          Withdraw
        </button>
      </div>

      <h2 className="t-section mt-2">Settings</h2>
      <div className="card flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <span className="t-metric">Theme</span>
          <button
            type="button"
            className="chip flex items-center gap-2"
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          >
            {theme === 'dark' ? Icons.moon(16) : Icons.sun(16)}
            <span className="t-pill">{theme === 'dark' ? 'Dark' : 'Light'}</span>
          </button>
        </div>
        <div className="flex items-center justify-between">
          <span className="t-metric">Display currency</span>
          <button type="button" className="chip" onClick={toggleCurrency}>
            {currency === 'usd' ? 'USD' : 'SOL'}
          </button>
        </div>
        <div className="flex items-center justify-between">
          <span className="t-metric">Privacy mask</span>
          <Toggle checked={privacy} onChange={togglePrivacy} label="Privacy mask" />
        </div>
        <div className="flex items-center justify-between">
          <span className="t-metric">Daily share card</span>
          <Toggle checked={shareEnabled} onChange={setShareEnabled} label="Daily share card" />
        </div>
      </div>

      <button type="button" className="btn btn-danger-text" onClick={() => void disconnect()}>
        Disconnect
      </button>
    </div>
  );
}
