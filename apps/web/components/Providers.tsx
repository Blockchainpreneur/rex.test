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

const NETWORK = process.env.NEXT_PUBLIC_NETWORK ?? 'devnet';
const RPC =
  process.env.NEXT_PUBLIC_RPC_HTTP_URL ??
  clusterApiUrl(NETWORK === 'mainnet' ? 'mainnet-beta' : 'devnet');

export default function Providers({ children }: { children: ReactNode }) {
  const wallets = useMemo(() => {
    const list = [new PhantomWalletAdapter(), new SolflareWalletAdapter()];
    // Devnet only: burner wallet so Playwright can connect without an extension.
    if (NETWORK === 'devnet') list.push(new UnsafeBurnerWalletAdapter() as never);
    return list;
  }, []);

  return (
    <ConnectionProvider endpoint={RPC}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <SettingsProvider>{children}</SettingsProvider>
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
