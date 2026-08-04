'use client';

// Sticky CLAIM bar above the tab bar when claimable > 0 (§6.1):  CLAIM ◆ X SOL

import { useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { MASK } from '@/lib/format';
import { useSettings } from '@/lib/store';
import { prepareSignSend } from '@/lib/tx';
import { Icons } from './ui';

export default function ClaimBar({
  owner,
  claimableSol,
  onClaimed,
}: {
  owner: string;
  claimableSol: number;
  onClaimed: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const { privacy } = useSettings();
  const [busy, setBusy] = useState(false);

  if (claimableSol <= 0) return null;
  // the privacy eye masks every figure app-wide — the sticky bar included
  const shown = privacy
    ? MASK
    : `${claimableSol.toLocaleString('en-US', { maximumFractionDigits: 3 })} SOL`;

  const claim = async () => {
    if (busy || !wallet.signTransaction) return;
    setBusy(true);
    try {
      await prepareSignSend(connection, wallet as never, 'claim', owner);
      onClaimed();
    } catch {
      // wallet rejected or tx failed — bar stays; user can retry
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className="claim-bar"
      onClick={claim}
      disabled={busy}
      data-testid="claim-bar"
      aria-label={`Claim ${shown} of referral earnings`}
    >
      <span>CLAIM</span>
      {Icons.diamond(14)}
      <span>{shown}</span>
    </button>
  );
}
