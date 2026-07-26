'use client';

// Referrals — PRD §6.4. Link rex.fun/r/{code}, QR, copy, stats
// (invited, active, lifetime, claimable), claim, and the mandated tagline.

import { useEffect, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import QRCode from 'qrcode';
import type { ReferralsPublic } from '@rexfun/shared';
import { fmtSol } from '@/lib/format';
import { prepareSignSend } from '@/lib/tx';
import Sheet from './Sheet';
import { Icons, Skeleton } from './ui';

export default function ReferralsSheet({
  open,
  onClose,
  owner,
  data,
  onClaimed,
}: {
  open: boolean;
  onClose: () => void;
  owner: string;
  data: ReferralsPublic | undefined;
  onClaimed: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !data?.url) return;
    let alive = true;
    QRCode.toDataURL(data.url, { width: 220, margin: 1 })
      .then((u) => {
        if (alive) setQr(u);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [open, data?.url]);

  const copy = async () => {
    if (!data?.url) return;
    try {
      await navigator.clipboard.writeText(data.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable — link is visible to select manually
    }
  };

  const claim = async () => {
    if (busy || !data || data.claimableSol <= 0 || !wallet.signTransaction) return;
    setBusy(true);
    try {
      await prepareSignSend(connection, wallet as never, 'claim', owner);
      onClaimed();
    } catch {
      // wallet rejected or tx failed — claimable unchanged, retry any time
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onClose={onClose} title="Referrals">
      <div className="flex flex-col gap-4 pb-2">
        {!data && (
          <>
            <Skeleton className="mx-auto h-[220px] w-[220px] rounded-2xl" />
            <Skeleton className="h-12 w-full" />
          </>
        )}
        {data && (
          <>
            <div className="flex justify-center">
              {qr ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={qr}
                  width={220}
                  height={220}
                  alt={`QR code for ${data.url}`}
                  style={{ borderRadius: 'var(--r-tile)' }}
                />
              ) : (
                <Skeleton className="h-[220px] w-[220px] rounded-2xl" />
              )}
            </div>

            <button
              type="button"
              className="card flex items-center justify-between gap-2"
              onClick={() => void copy()}
              data-testid="referral-link"
            >
              <span className="t-metric truncate">{data.url.replace(/^https?:\/\//, '')}</span>
              <span className="t-label flex items-center gap-1">
                {copied ? 'Copied' : 'Copy'} {Icons.copy(14)}
              </span>
            </button>

            <div className="grid grid-cols-2 gap-3">
              <div className="card flex flex-col gap-0.5">
                <span className="t-label">Invited</span>
                <span className="t-metric">{data.invited}</span>
              </div>
              <div className="card flex flex-col gap-0.5">
                <span className="t-label">Active</span>
                <span className="t-metric">{data.active}</span>
              </div>
              <div className="card flex flex-col gap-0.5">
                <span className="t-label">Lifetime</span>
                <span className="t-metric">{fmtSol(data.lifetimeSol)}</span>
              </div>
              <div className="card flex flex-col gap-0.5">
                <span className="t-label">Claimable</span>
                <span className="t-metric">{fmtSol(data.claimableSol)}</span>
              </div>
            </div>

            {data.claimableSol > 0 && (
              <button
                type="button"
                className="btn"
                disabled={busy || !wallet.signTransaction}
                data-testid="referral-claim"
                onClick={() => void claim()}
              >
                Claim {fmtSol(data.claimableSol)}
              </button>
            )}

            {/* §6.4 mandated copy */}
            <p className="t-label text-center">
              Earn 5% of your invitees&apos; profits, forever, on-chain.
            </p>
          </>
        )}
      </div>
    </Sheet>
  );
}
