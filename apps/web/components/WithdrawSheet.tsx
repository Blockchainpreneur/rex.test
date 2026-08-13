'use client';

// Withdraw sheet — PRD §2.4 + user directive 2026-08-04: withdrawals pay out
// in $REX to the owner's wallet. The client sends only the TOTAL value
// (lamports); the server sizes the legs (deliver converted REX, swap free SOL
// → REX for the rest) into ONE owner-signed transaction (kind `withdraw_rex`).

import { useEffect, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import type { VaultPublic } from '@rexfun/shared';
import { FEE_DISCLOSURE } from '@rexfun/shared';
import { fmtSol, fmtRex, fmtUsd, lamportsToSol } from '@/lib/format';
import { prepareSignSend } from '@/lib/tx';
import { FUND_MODE, getFundBalances, requestFundWithdraw, type FundBalances } from '@/lib/api';
import Sheet from './Sheet';

// Custodial (mainnet) withdraw: the server sizes and signs everything and pays
// the FULL balance out in $REX to the owner's wallet (PRD-MAINNET §4). There is
// no user signature and no partial amount — one button, honest queue states.
// This replaces the devnet `withdraw_rex` program flow, which does not exist on
// mainnet and would fail.
function CustodialWithdrawBody({ owner, onDone }: { owner: string; onDone: () => void }) {
  const [bal, setBal] = useState<FundBalances | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [queued, setQueued] = useState(false);

  useEffect(() => {
    let alive = true;
    if (!owner) return;
    getFundBalances(owner)
      .then((b) => alive && setBal(b))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [owner]);

  const rexAmount = bal?.rexAmount ?? 0;
  // Trading = live strategy value + buffered trade half — the whole copy side.
  const tradingUsd = (bal?.tradingUsd ?? 0) + (bal?.bufferedUsd ?? 0);
  const rexUsd = bal?.rexUsd ?? 0;
  const hasFunds = tradingUsd > 0 || (bal ? BigInt(bal.rexUnits) > 0n : false);

  const withdraw = async () => {
    if (busy || !hasFunds) return;
    setBusy(true);
    setError(null);
    try {
      await requestFundWithdraw(owner);
      setQueued(true);
      onDone();
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message.slice(0, 90) : '';
      setError(msg ? `Withdraw failed — ${msg}` : 'Withdraw failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 pb-2">
      <div className="card flex flex-col gap-2" style={{ padding: 16 }}>
        <div className="flex items-center justify-between">
          <span className="t-label">Trading balance</span>
          <span className="t-metric" data-testid="cwd-trading">{fmtUsd(tradingUsd)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="t-label">$REX balance</span>
          <span className="t-metric" data-testid="cwd-rex">
            {fmtRex(rexAmount)} REX <span className="text-2">≈ {fmtUsd(rexUsd)}</span>
          </span>
        </div>
      </div>
      <p className="t-label" data-testid="rex-note">
        Everything is converted and paid to your wallet in $REX — no signature needed.
      </p>
      {/* §1.4 verbatim (no percentages): the delivered $REX may sit just below
          the balance above when your $REX has appreciated — the performance fee
          is taken only on that profit, never on your principal. */}
      <p className="t-label" data-testid="cwd-fee">
        {FEE_DISCLOSURE}
      </p>
      {!hasFunds && bal && (
        <p className="t-label" data-testid="cwd-empty">
          Nothing to withdraw yet — fund your account first.
        </p>
      )}
      {queued && (
        <p className="t-label pnl-pos" data-testid="cwd-queued">
          Withdrawal queued — track its progress on the Wallet tab.
        </p>
      )}
      {error && <p className="t-label pnl-neg">{error}</p>}
      <button
        type="button"
        className="btn"
        disabled={busy || !hasFunds}
        data-testid="withdraw-submit"
        onClick={() => void withdraw()}
      >
        {busy ? 'Queueing…' : 'Withdraw all — paid in $REX'}
      </button>
    </div>
  );
}

function DevnetWithdrawBody({
  owner,
  vault,
  onDone,
}: {
  owner: string;
  vault: VaultPublic;
  onDone: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [raw, setRaw] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const maxSol = Math.max(0, lamportsToSol(vault.withdrawableLamports));
  const amount = Number.parseFloat(raw) || 0;
  // 0.005 SOL floor mirrors the API (sub-floor legs are ledger-invisible dust)
  const valid = amount >= 0.005 && amount <= maxSol + 1e-9;

  const withdraw = async () => {
    if (busy || !valid || !wallet.signTransaction) return;
    setBusy(true);
    setError(null);
    try {
      await prepareSignSend(connection, wallet as never, 'withdraw_rex', owner, {
        lamports: Math.round(amount * 1e9),
      });
      setRaw('');
      onDone();
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message.slice(0, 90) : '';
      setError(msg ? `Transaction failed — ${msg}` : 'Transaction failed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
      <div className="flex flex-col gap-4 pb-2">
        <label className="card flex flex-col gap-2">
          <span className="t-label">Amount (SOL value)</span>
          <div className="flex items-center gap-2">
            <input
              type="number"
              inputMode="decimal"
              min={0}
              step={0.05}
              value={raw}
              placeholder="0.00"
              className="t-balance w-full bg-transparent outline-none"
              style={{ fontSize: 28 }}
              data-testid="withdraw-amount"
              onChange={(e) => setRaw(e.target.value)}
            />
            <button
              type="button"
              className="chip"
              // floor to 3dp — toFixed ROUNDS and can exceed maxSol, bricking Max
              onClick={() => setRaw((Math.floor(maxSol * 1000) / 1000).toFixed(3))}
            >
              Max
            </button>
          </div>
        </label>

        <div className="flex items-center justify-between">
          <span className="t-label">Withdrawable</span>
          <span className="t-metric">{fmtSol(maxSol)}</span>
        </div>

        <p className="t-label" data-testid="rex-note">
          Paid to your wallet in $REX — one signature
        </p>
        {maxSol < 0.005 && vault.totalBalanceLamports > 0 && (
          <p className="t-label" data-testid="deployed-note">
            Your funds are deployed in strategies — stop copying to free them up
          </p>
        )}
        {amount > maxSol + 1e-9 && (
          <p className="t-label pnl-neg">Maximum withdrawal is {fmtSol(maxSol)}</p>
        )}
        {error && <p className="t-label pnl-neg">{error}</p>}

        <button
          type="button"
          className="btn"
          disabled={busy || !valid || !wallet.signTransaction}
          data-testid="withdraw-submit"
          onClick={() => void withdraw()}
        >
          Withdraw
        </button>
      </div>
  );
}

export default function WithdrawSheet({
  open,
  onClose,
  owner,
  vault,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  owner: string;
  vault: VaultPublic;
  onDone: () => void;
}) {
  return (
    <Sheet open={open} onClose={onClose} title="Withdraw">
      {/* Custodial mainnet fund pays out server-side in $REX; the devnet
          program `withdraw_rex` flow is only for the non-custodial product. */}
      {FUND_MODE ? (
        <CustodialWithdrawBody owner={owner} onDone={onDone} />
      ) : (
        <DevnetWithdrawBody owner={owner} vault={vault} onDone={onDone} />
      )}
    </Sheet>
  );
}
