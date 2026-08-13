'use client';

import { useMemo, type ReactNode } from 'react';
import { ConnectionProvider, WalletProvider } from '@solana/wallet-adapter-react';
import { WalletModalProvider } from '@solana/wallet-adapter-react-ui';
import {
  PhantomWalletAdapter,
  SolflareWalletAdapter,
  UnsafeBurnerWalletAdapter,
} from '@solana/wallet-adapter-wallets';
import { clusterApiUrl } from '@solana/web3.js';
import { SettingsProvider } from '@/lib/store';
import { IS_MAINNET } from '@/lib/api';

// The custodial fund (FUND_MODE) is a MAINNET product. If the wallet connection
// were left on devnet while fund mode is on, `getBalance(userWallet)` would read
// the wallet's DEVNET balance (0) — the app would "not recognize" the user's
// real mainnet SOL, and every on-chain read would be wrong. So fund mode (via
// build env) FORCES mainnet regardless of NEXT_PUBLIC_NETWORK. The single
// `IS_MAINNET` predicate (env-only, so server + client render identically — no
// hydration mismatch) is shared with the store's SOL-price gate so the two can
// never diverge. The localStorage fund toggle drives UI surfacing, not the
// network — a mainnet test must build with NEXT_PUBLIC_FUND_MODE=1 or
// NEXT_PUBLIC_NETWORK=mainnet.
function resolveNetwork(): 'mainnet' | 'devnet' {
  return IS_MAINNET ? 'mainnet' : 'devnet';
}

export default function Providers({ children }: { children: ReactNode }) {
  const network = resolveNetwork();
  const rpc =
    process.env.NEXT_PUBLIC_RPC_HTTP_URL ??
    clusterApiUrl(network === 'mainnet' ? 'mainnet-beta' : 'devnet');
  const wallets = useMemo(() => {
    const list = [new PhantomWalletAdapter(), new SolflareWalletAdapter()];
    // Devnet only: burner wallet so Playwright can connect without an extension.
    if (network === 'devnet') list.push(new UnsafeBurnerWalletAdapter() as never);
    return list;
  }, [network]);

  return (
    <ConnectionProvider endpoint={rpc}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <SettingsProvider>{children}</SettingsProvider>
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
