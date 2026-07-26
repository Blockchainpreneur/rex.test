'use client';

// Sticky CLAIM bar above the tab bar when claimable > 0 (§6.1):  CLAIM ◆ X SOL

import { useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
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
  const [busy, setBusy] = useState(false);

  if (claimableSol <= 0) return null;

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
      aria-label={`Claim ${claimableSol} SOL of referral earnings`}
    >
      <span>CLAIM</span>
      {Icons.diamond(14)}
      <span>{claimableSol.toLocaleString('en-US', { maximumFractionDigits: 3 })} SOL</span>
    </button>
  );
}
