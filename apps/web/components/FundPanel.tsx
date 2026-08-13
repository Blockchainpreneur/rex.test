'use client';

// M6 mainnet fund panel (PRD-MAINNET §6.1) — custodial surface:
//   · TWO SEPARATE balances, "Trading" and "$REX", never a combined PnL
//     (non-negotiable: a token dip must never read as strategy failure)
//   · per-user deposit address (QR + copy; SOL or USDC, dynamic §5 cap)
//   · deposit pipeline timeline (two-leg FSM states, honest about pending)
//   · full withdraw → queued, transparent states (slow > seems-hung, §4.3)
// Styling rides the liquid-glass system (globals.css tokens) — no new
// design language, no fee percentages anywhere, split line verbatim.

import { useEffect, useState } from 'react';
import { useConnection } from '@solana/wallet-adapter-react';
import QRCode from 'qrcode';
import { REX_SPLIT_LINE } from '@rexfun/shared';
import {
  getFundAddress,
  getFundBalances,
  getFundDeposits,
  getFundWithdrawals,
  requestFundWithdraw,
} from '@/lib/api';
import { fmtUsd, fmtRex, MASK, shortAddr } from '@/lib/format';
import { useApi } from '@/lib/useApi';
import { Icons } from './ui';

const LEG_LABELS: Record<string, string> = {
  PENDING_SOL_CONFIRM: 'Confirming',
  SWAPPING_REX: 'Securing $REX',
  REX_SETTLED: '$REX secured',
  SWAPPING_USDC: 'Preparing funds',
  BRIDGING_CCTP: 'Bridging',
  ARB_RECEIVED: 'Bridged',
  HL_DEPOSIT_SENT: 'Funding strategies',
  HL_CREDITED: 'Credited',
  ACTIVE: 'Live',
  ALERT: 'Needs attention',
};

const WD_LABELS: Record<string, string> = {
  QUEUED: 'Queued',
  PLANNED: 'Preparing',
  REDUCING: 'Freeing funds',
  BRIDGED: 'Returning to Solana',
  CONVERTING: 'Converting to $REX',
  DONE: 'Paid in $REX',
  FAILED: 'Needs attention',
};

export default function FundPanel({ owner, privacy }: { owner: string; privacy: boolean }) {
  const { connection } = useConnection();
  // The custodial fund is mainnet. If the wallet connection is pointed at devnet
  // (NEXT_PUBLIC_NETWORK/FUND_MODE not set for the build), the app reads the
  // wallet's devnet balance (0) and every on-chain figure is wrong — surface it
  // loudly instead of showing a silently-wrong 0.
  const onWrongNetwork = /devnet|testnet/i.test(connection?.rpcEndpoint ?? '');
  const addr = useApi(owner ? `fund-addr:${owner}` : null, () => getFundAddress(owner), 60_000);
  const bal = useApi(owner ? `fund-bal:${owner}` : null, () => getFundBalances(owner), 10_000);
  const deps = useApi(owner ? `fund-dep:${owner}` : null, () => getFundDeposits(owner), 10_000);
  const wds = useApi(owner ? `fund-wd:${owner}` : null, () => getFundWithdrawals(owner), 10_000);
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [wdBusy, setWdBusy] = useState(false);
  const [wdError, setWdError] = useState<string | null>(null);

  const address = addr.data?.depositAddress;
  useEffect(() => {
    if (!address) return;
    QRCode.toDataURL(`solana:${address}`, { width: 180, margin: 1 })
      .then(setQr)
      .catch(() => setQr(null));
  }, [address]);

  const copy = async () => {
    if (!address) return;
    await navigator.clipboard.writeText(address).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const withdraw = async () => {
    setWdBusy(true);
    setWdError(null);
    try {
      await requestFundWithdraw(owner);
      wds.mutate();
    } catch (e) {
      setWdError(e instanceof Error ? e.message : 'withdraw failed');
    } finally {
      setWdBusy(false);
    }
  };

  const hasFunds =
    (bal.data?.tradingUsd ?? 0) > 0 ||
    (bal.data?.bufferedUsd ?? 0) > 0 ||
    BigInt(bal.data?.rexUnits ?? '0') > 0n;
  // Honest outage state: if BOTH the balance and address calls error with no
  // data, the fund API itself is unreachable (tunnel down, API not running, or
  // wrong NEXT_PUBLIC_API_URL). Say so with the concrete cause instead of
  // rendering a silently-wrong $0 — the user needs to know WHAT to fix.
  const apiDown = !!bal.error && !bal.data && !!addr.error && !addr.data;

  return (
    <section className="t-card" data-testid="fund-panel" style={{ display: 'grid', gap: 16 }}>
      {apiDown && (
        <div
          data-testid="fund-api-down"
          className="card"
          style={{ padding: 12, borderRadius: 14, fontSize: 12, color: 'var(--rose, #f43f5e)', border: '1px solid var(--rose, #f43f5e)' }}
        >
          Can’t reach the fund API. Your balance can’t be read right now — the API server or its
          tunnel is down, or NEXT_PUBLIC_API_URL is wrong. Nothing was lost; retrying automatically.
        </div>
      )}
      {onWrongNetwork && (
        <div
          data-testid="fund-wrong-network"
          className="card"
          style={{ padding: 12, borderRadius: 14, fontSize: 12, color: 'var(--rose, #f43f5e)', border: '1px solid var(--rose, #f43f5e)' }}
        >
          Wallet is connected to devnet — your real (mainnet) balance can’t be read.
          Rebuild with NEXT_PUBLIC_NETWORK=mainnet (or NEXT_PUBLIC_FUND_MODE=1) and a mainnet RPC.
        </div>
      )}
      {/* §6.1 — dual balances, structurally separate cards */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <div className="card" data-testid="fund-trading" style={{ padding: 14, borderRadius: 18 }}>
          <div className="t-label" style={{ fontSize: 12 }}>Trading</div>
          {/* live strategy value + buffered trade half — ALL the user's copy
              money; an invisible buffer read as a missing deposit (2026-08-12) */}
          <div style={{ fontSize: 22, fontWeight: 700 }}>
            {privacy ? MASK : fmtUsd((bal.data?.tradingUsd ?? 0) + (bal.data?.bufferedUsd ?? 0))}
          </div>
          {bal.data && bal.data.bufferedUsd > 0 ? (
            <div className="t-label" style={{ fontSize: 11 }} data-testid="fund-buffered">
              {privacy ? '' : `${fmtUsd(bal.data.bufferedUsd)} deploying to strategies`}
            </div>
          ) : null}
          {bal.data && bal.data.pendingDeposits > 0 ? (
            <div className="t-label" style={{ fontSize: 11 }} data-testid="fund-pending">
              {bal.data.pendingDeposits} deposit{bal.data.pendingDeposits > 1 ? 's' : ''} in flight
            </div>
          ) : null}
        </div>
        <div className="card" data-testid="fund-rex" style={{ padding: 14, borderRadius: 18 }}>
          <div className="t-label" style={{ fontSize: 12 }}>$REX</div>
          <div style={{ fontSize: 22, fontWeight: 700 }} data-testid="fund-rex-amount">
            {privacy ? MASK : `${fmtRex(bal.data?.rexAmount ?? 0)} REX`}
          </div>
          <div className="t-label" style={{ fontSize: 11 }}>
            {privacy ? '' : `≈ ${fmtUsd(bal.data?.rexUsd ?? 0)} · paid out on withdraw`}
          </div>
        </div>
      </div>

      {/* deposit address */}
      <div className="card" style={{ padding: 14, borderRadius: 18, display: 'flex', gap: 14, alignItems: 'center' }}>
        {qr ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={qr} alt="Deposit address QR" width={92} height={92} style={{ borderRadius: 12 }} />
        ) : (
          <div style={{ width: 92, height: 92, borderRadius: 12 }} className="skeleton" />
        )}
        <div style={{ display: 'grid', gap: 6, minWidth: 0 }}>
          <div className="t-label" style={{ fontSize: 12 }}>
            Your deposit address · {(addr.data?.accepts ?? ['SOL']).join(' or ')}
          </div>
          <button
            type="button"
            onClick={copy}
            data-testid="fund-address"
            style={{ fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 13, textAlign: 'left', background: 'none', border: 0, color: 'inherit', cursor: 'pointer' }}
          >
            {address ? shortAddr(address) : '···'} {copied ? '✓ copied' : Icons.copy?.(12) ?? '⧉'}
          </button>
          {addr.data ? (
            <div className="t-label" style={{ fontSize: 11 }} data-testid="fund-cap">
              {addr.data.depositCapUsd > 0
                ? `Up to ${fmtUsd(addr.data.depositCapUsd)} per deposit while the pool grows`
                : 'Send any amount of SOL to this address to fund'}
            </div>
          ) : null}
          <div className="t-label" style={{ fontSize: 11 }}>{REX_SPLIT_LINE}</div>
        </div>
      </div>

      {/* deposit pipeline */}
      {deps.data && deps.data.length > 0 ? (
        <div style={{ display: 'grid', gap: 8 }} data-testid="fund-deposits">
          {deps.data.slice(0, 4).map((d) => (
            <div key={d.sig} className="card" style={{ padding: 10, borderRadius: 14, display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
              <span style={{ fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>{shortAddr(d.sig)}</span>
              <span>
                {LEG_LABELS[d.rexLeg] ?? d.rexLeg} · {LEG_LABELS[d.tradeLeg] ?? d.tradeLeg}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {/* withdraw — paid in $REX, one queue, transparent states */}
      <div style={{ display: 'grid', gap: 8 }}>
        <button
          type="button"
          className="btn btn-deposit"
          data-testid="fund-withdraw"
          disabled={!hasFunds || wdBusy}
          onClick={withdraw}
        >
          {wdBusy ? 'Queueing…' : 'Withdraw all — paid in $REX'}
        </button>
        {wdError ? (
          <div className="t-label" style={{ color: 'var(--rose, #f43f5e)', fontSize: 12 }} data-testid="fund-wd-error">
            {wdError}
          </div>
        ) : null}
        {wds.data && wds.data.length > 0 ? (
          <div style={{ display: 'grid', gap: 6 }} data-testid="fund-withdrawals">
            {wds.data.slice(0, 3).map((w) => (
              <div key={w.id} className="card" style={{ padding: 10, borderRadius: 14, display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span style={{ fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>{w.id.slice(0, 10)}</span>
                <span>{WD_LABELS[w.state] ?? w.state}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
